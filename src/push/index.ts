import type { Network } from "../network";
import { currentNetwork } from "../network";
import { ExpoClient } from "./expoClient";
import { ExpoPushMessage, ExpoPushTicket } from "./types";
import { chunkMessages, expoRateLimiter } from "./rateLimiter";
import { deactivateToken, hashPushToken, storeTicket, tokensByHash } from "./store";

export interface SendResult {
  ok: boolean;
  /** The Expo ticket returned for this message. */
  ticket: ExpoPushTicket;
  /** Index of the message within the original send set. */
  index: number;
  /** When the send did not succeed: a short description. */
  error?: string;
}

/** The ticket-shaped result for a token that was deactivated before sending. */
function inactiveTokenTicket(): ExpoPushTicket {
  return { status: "error", details: { error: "DeviceNotRegistered" } };
}

/**
 * Send push messages through the Expo push endpoint, storing one PushTicket row
 * per message so receipts can be polled later.
 *
 * Steps, in order:
 *   1. Hash every recipient token and look up the registration rows for this
 *      network. Registered rows with `active: false` are skipped without ever
 *      contacting Expo.
 *   2. Chunk the remaining messages into <=100-message requests and wait on the
 *      shared 600/sec limiter before each one.
 *   3. After each chunk succeeds, persist its tickets immediately. A timeout or
 *      network failure on a later chunk therefore cannot lose tickets for
 *      messages Expo already accepted.
 *   4. On a `DeviceNotRegistered` ticket, deactivate the matching token row by
 *      its SHA-256 hash (the same value stored in both tables).
 *
 * Returns one SendResult per input message, in input order.
 */
export async function sendBatch(
  client: ExpoClient,
  messages: ExpoPushMessage[],
  network: Network = currentNetwork(),
): Promise<SendResult[]> {
  if (messages.length === 0) return [];

  const hashes = messages.map((message) => hashPushToken(message.to));
  const registrations = await tokensByHash(network, [...new Set(hashes)]);

  const results: SendResult[] = messages.map((_, index) => ({
    ok: false,
    ticket: inactiveTokenTicket(),
    index,
    error: "DeviceNotRegistered",
  }));

  const pending: Array<{ message: ExpoPushMessage; index: number }> = [];
  messages.forEach((message, index) => {
    const registration = registrations.get(hashes[index]);
    if (registration && registration.active === false) return;
    pending.push({ message, index });
  });

  const chunks = chunkMessages(pending.map((entry) => entry.message));
  let offset = 0;

  for (const chunk of chunks) {
    const entries = pending.slice(offset, offset + chunk.length);

    await expoRateLimiter.acquire(chunk.length);
    const tickets = await client.sendBatch(chunk);

    for (let i = 0; i < entries.length; i++) {
      const { message, index } = entries[i];
      const ticket = tickets[i];

      // Persist this chunk's tickets as soon as the chunk is accepted.
      const stored = await storeTicket(network, message, ticket);

      results[index] = {
        ok: ticket.status === "ok",
        ticket,
        index,
        error:
          ticket.status === "error" && ticket.details?.error
            ? ticket.details.error
            : undefined,
      };

      if (ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered") {
        await deactivateToken(network, stored.tokenHash);
      }
    }

    offset += chunk.length;
  }

  return results;
}
