import { ExpoPushTicket, PushError } from "./types";

/**
 * Retry policy for the Expo push endpoint.
 *
 * Mirroring the documented Expo behaviour and the reference SDK:
 *   - 429 (rate limited) and 5xx (server error) are retried with exponential
 *     backoff, because they are transient and the docs say to retry on 429.
 *   - 400 / 401 are NOT retried: they indicate a bad request or bad credentials,
 *     and retrying will not change the answer.
 *   - At the ticket level, a `DeviceNotRegistered` error means the token is dead;
 *     the message should not be retried for that token (the token is pruned).
 *
 * This module does not itself send HTTP requests; the Expo client calls it to
 * decide whether a failed attempt should be retried, and with how long to wait.
 */

/** Maximum number of retries for a transient failure. */
const MAX_RETRIES = 3;

/** Base interval for the first retry, in milliseconds. */
const BASE_INTERVAL_MS = 1000;

/**
 * Decides whether an Expo send failure is worth retrying.
 *
 * `statusCode` is the HTTP status from Expo. `firstTicket` is the first ticket
 * in the response when the whole request succeeded at HTTP level but one or
 * more tickets errored — used to decide token-level retries rather than
 * request-level retries.
 */
export function shouldRetry(statusCode: number, firstTicket?: ExpoPushTicket | undefined): boolean {
  // HTTP-level transient errors: retry the request.
  if (statusCode === 429 || (statusCode >= 500 && statusCode < 600)) {
    return true;
  }

  // HTTP-level client errors: do not retry the request.
  if (statusCode === 400 || statusCode === 401) {
    return false;
  }

  // If we got a 2xx but a ticket says DeviceNotRegistered, that token is dead;
  // the request succeeded for the other tokens, so there is nothing to retry
  // at the request level. It is handled as token pruning at a higher layer.
  if (statusCode >= 200 && statusCode < 300 && firstTicket?.status === "error") {
    return false;
  }

  // Any other status: do not retry. Be conservative.
  return false;
}

/**
 * Compute the backoff delay for a given retry attempt (1-based).
 * Exponential: base * 2^(attempt-1), capped.
 */
export function backoffForAttempt(attempt: number): number {
  // attempt is 1-based: first retry waits BASE, second waits 2*BASE, etc.
  const raw = BASE_INTERVAL_MS * Math.pow(2, attempt - 1);
  const capped = Math.min(raw, 30_000);
  // Add small jitter so two parallel senders do not hammer in lockstep.
  const jitter = Math.random() * 200;
  return capped + jitter;
}

/**
 * return the maximum total time we are willing to spend retrying one batch,
 * including the first attempt. After this we give up and surface whatever
 * partial result we have.
 */
export function retryBudgetMs(): number {
  // 1 initial attempt + 3 retries, each up to 30s.
  return BASE_INTERVAL_MS + MAX_RETRIES * 30_000 + 5_000;
}

/**
 * Classify a ticket-level error for the caller.
 * Returns true when this specific token should be considered dead and the ticket
 * should not be retried for that token.
 */
export function isDeadTokenError(ticket: ExpoPushTicket): boolean {
  return ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered";
}

/**
 * Extract the dead-token errors from a set of tickets.
 * Returns the list of token hashes (or tokens) that Expo rejected as
 * DeviceNotRegistered at send time.
 */
export function deadTokensFromTickets<T>(
  tickets: ExpoPushTicket[],
  tokens: T[],
): T[] {
  const dead: T[] = [];
  for (let i = 0; i < tickets.length; i++) {
    if (tickets[i].status === "error" && tickets[i].details?.error === "DeviceNotRegistered") {
      dead.push(tokens[i]);
    }
  }
  return dead;
}
