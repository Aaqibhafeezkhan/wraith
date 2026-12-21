import { ExpoPushMessage, ExpoPushTicket } from "./types";
import { shouldRetry, backoffForAttempt, retryBudgetMs } from "./retry";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";

/** Expo rejects a message whose JSON payload exceeds 4 KiB. */
export const EXPO_MAX_MESSAGE_BYTES = 4 * 1024;

/** Default per-request timeout; overridable with EXPO_REQUEST_TIMEOUT_MS. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/** How many times a ticket-level `MessageRateExceeded` batch is retried. */
const MAX_RATE_LIMIT_RETRIES = 3;

export interface ExpoClientOptions {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  /** Overrides EXPO_ACCESS_TOKEN (mainly for tests). */
  accessToken?: string | null;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
}

type ExpoErrorPayload = {
  error?: string;
  message?: string;
  code?: string;
  details?: { error?: string; message?: string };
};

type ExpoSendResponse = {
  data?: ExpoPushTicket[] | ExpoPushTicket;
  errors?: ExpoErrorPayload[];
};

function configuredTimeoutMs(): number {
  const raw = Number(process.env.EXPO_REQUEST_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_REQUEST_TIMEOUT_MS;
}

/**
 * Minimal Expo push HTTP client.
 *
 * Sends batches (up to 100 messages per request), always as a JSON array — Expo
 * accepts a bare object only accidentally, and the array form is the documented
 * contract. Retries 429/5xx with exponential backoff, retries ticket-level
 * `MessageRateExceeded`, and aborts every request after a bounded timeout.
 *
 * Also exposes getReceipts for polling receipts later (used by the scheduler).
 */
export class ExpoClient {
  private readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  private readonly timeoutMs: number;
  private readonly retryBudgetMs: number;
  private readonly accessToken: string | null;

  constructor(options: ExpoClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? configuredTimeoutMs();
    this.retryBudgetMs = retryBudgetMs();
    this.accessToken =
      options.accessToken ?? (process.env.EXPO_ACCESS_TOKEN?.trim() || null);
  }

  /** Send one message (scalar convenience wrapper around sendBatch). */
  async sendOne(message: ExpoPushMessage): Promise<ExpoPushTicket> {
    const batch = await this.sendBatch([message]);
    return batch[0];
  }

  /**
   * Send up to 100 messages in one HTTP request, retrying on 429/5xx and on a
   * ticket-level `MessageRateExceeded`.
   *
   * Returns one ticket per message, in request order. Expo sometimes returns
   * `data` as a single ticket object instead of a one-element array when the
   * request contained one message; both shapes are normalised here.
   */
  async sendBatch(messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]> {
    if (messages.length === 0) return [];

    for (const message of messages) {
      this.assertPayloadSize(message);
    }

    // Tickets come back in message order. When Expo rate-limits some of them,
    // only those are sent again. Resending the whole batch would deliver a
    // second copy to every device whose ticket was already "ok".
    const tickets: ExpoPushTicket[] = new Array(messages.length);
    let pending = messages.map((_, index) => index);
    let attempt = 0;
    while (true) {
      attempt++;
      const got = await this._sendOnce(pending.map((index) => messages[index]));
      const limited: number[] = [];
      got.forEach((ticket, position) => {
        const index = pending[position];
        tickets[index] = ticket;
        if (ticket.status === "error" && ticket.details?.error === "MessageRateExceeded") {
          limited.push(index);
        }
      });
      if (limited.length === 0 || attempt > MAX_RATE_LIMIT_RETRIES) return tickets;
      await this._sleep(backoffForAttempt(attempt));
      pending = limited;
    }
  }

  /** One request to Expo for these messages, returning one ticket per message. */
  private async _sendOnce(messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]> {
    const response = await this._postWithRetry(messages);
    const json = (await response.json().catch(() => null)) as ExpoSendResponse | null;

    if (!response.ok) {
      throw new ExpoSendError(
        response.status,
        describeExpoError(json) ?? response.statusText ?? "expo request failed",
      );
    }

    const tickets = normalizeData(json?.data);
    if (!tickets) {
      throw new ExpoSendError(response.status, "expected data array or ticket object");
    }
    if (tickets.length !== messages.length) {
      throw new ExpoSendError(
        response.status,
        `expected ${messages.length} tickets, got ${tickets.length}`,
      );
    }
    return tickets;
  }

  /**
   * Fetch push receipts for a set of ticket ids.
   *
   * Expo's receipts endpoint accepts { ids: [...] } and returns
   * { data: { [ticketId]: { status, details } } }.
   */
  async getReceipts(
    ticketIds: string[],
  ): Promise<{
    data: Record<string, { status: string; details?: { error?: string; expoPushToken?: string } }>;
  }> {
    let response: Response;
    try {
      response = await this._fetch(EXPO_RECEIPTS_URL, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ ids: ticketIds }),
      });
    } catch (err) {
      throw this.requestError(err, "expo receipts request");
    }

    if (!response.ok) {
      throw new ExpoSendError(response.status, "expo receipts request failed");
    }

    const json = (await response.json().catch(() => null)) as {
      data?: Record<string, unknown>;
    } | null;
    return {
      data: (json?.data ?? {}) as Record<
        string,
        { status: string; details?: { error?: string; expoPushToken?: string } }
      >,
    };
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }
    return headers;
  }

  private assertPayloadSize(message: ExpoPushMessage): void {
    const bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
    if (bytes > EXPO_MAX_MESSAGE_BYTES) {
      throw new ExpoSendError(
        413,
        `push message is ${bytes} bytes, exceeds Expo's ${EXPO_MAX_MESSAGE_BYTES}-byte limit`,
      );
    }
  }

  /**
   * One HTTP request with an explicit abort timeout. The timer is always
   * cleared so a slow request cannot leak a handle.
   */
  private async _fetch(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private requestError(err: unknown, what: string): unknown {
    if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
      return new ExpoSendError(408, `${what} timed out after ${this.timeoutMs}ms`);
    }
    return err;
  }

  private async _postWithRetry(messages: ExpoPushMessage[]): Promise<Response> {
    const deadline = Date.now() + this.retryBudgetMs;
    let attempt = 0;

    while (true) {
      attempt++;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new ExpoSendError(408, "expo send timed out after retries");
      }

      try {
        const response = await this._fetch(EXPO_PUSH_URL, {
          method: "POST",
          headers: this.headers(),
          // Always an array, even for a single message.
          body: JSON.stringify(messages),
        });

        if (response.ok) {
          return response;
        }

        const statusCode = response.status;
        if (!shouldRetry(statusCode)) {
          return response;
        }

        const wait = Math.min(backoffForAttempt(attempt), deadline - Date.now());
        if (wait <= 0) {
          throw new ExpoSendError(statusCode, "expo send timed out before retry could start");
        }
        await this._sleep(wait);
      } catch (err) {
        if (err instanceof ExpoSendError) {
          throw err;
        }
        // A request that hit its own abort timeout has already spent the time
        // we were willing to give it; retrying would multiply the wait.
        const timedOut = this.requestError(err, "expo send");
        if (timedOut !== err) {
          throw timedOut;
        }
        if (!shouldRetryNetworkError(err)) {
          throw err;
        }
        const wait = Math.min(backoffForAttempt(attempt), deadline - Date.now());
        if (wait <= 0) {
          throw new ExpoSendError(408, "expo send timed out after retries");
        }
        await this._sleep(wait);
      }
    }
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/** Expo's `data` may be a ticket array or, for one message, a single ticket. */
function normalizeData(data: ExpoPushTicket[] | ExpoPushTicket | undefined): ExpoPushTicket[] | null {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") return [data];
  return null;
}

function describeExpoError(json: ExpoSendResponse | null): string | undefined {
  const first = json?.errors?.[0];
  if (!first) return undefined;
  return first.message ?? first.error ?? first.code;
}

/** Network errors that are worth retrying (transient). */
function shouldRetryNetworkError(err: unknown): boolean {
  if (err instanceof Error) {
    const name = err.name;
    if (
      name === "AbortError" ||
      name === "TimeoutError" ||
      name === "FetchError" ||
      (name === "TypeError" && /fetch/i.test(err.message))
    ) {
      return true;
    }
  }
  return false;
}

/** Thrown when the Expo request itself fails (non-2xx) and we chose not to retry. */
export class ExpoSendError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
    this.name = "ExpoSendError";
  }
}
