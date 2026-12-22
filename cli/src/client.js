export const VALID_NETWORKS = ['testnet', 'mainnet'];
export const DEFAULT_TIMEOUT_MS = 15_000;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export class ApiError extends Error {
  constructor(status, serverMessage, { code, retryAfterSeconds } = {}) {
    super(serverMessage);
    this.name = 'ApiError';
    this.status = status;
    this.serverMessage = serverMessage;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class NetworkError extends Error {
  constructor(baseUrl, cause) {
    super(`Connection to Wraith API failed at ${baseUrl}.`);
    this.name = 'NetworkError';
    this.baseUrl = baseUrl;
    this.cause = cause;
  }
}

export class TimeoutError extends Error {
  constructor(baseUrl, timeoutMs) {
    super(`Request to Wraith API timed out after ${timeoutMs}ms (${baseUrl}).`);
    this.name = 'TimeoutError';
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Resolve and validate CLI configuration from flags and environment variables.
 *
 * Flags take precedence over environment variables:
 *   --url > WRAITH_URL (required; no built-in host default)
 *   --network > WRAITH_NETWORK (optional; must be "testnet" or "mainnet" when set)
 *   --timeout (optional; positive integer ms, defaults to 15000)
 */
export function resolveConfig(opts = {}, env = process.env) {
  const rawUrl = (opts.url ?? env.WRAITH_URL ?? '').trim();
  if (!rawUrl) {
    throw new ConfigError(
      'Wraith API URL is not configured.\n' +
      'Set WRAITH_URL or pass --url <url> (for local development: http://localhost:3000).'
    );
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new ConfigError(
      `Invalid Wraith API URL: "${rawUrl}". Expected an http:// or https:// URL (e.g. http://localhost:3000).`
    );
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new ConfigError(
      `Unsupported URL protocol "${parsedUrl.protocol}". Use http:// or https://.`
    );
  }

  const baseUrl = rawUrl.replace(/\/+$/, '');

  const rawNetwork = opts.network ?? env.WRAITH_NETWORK;
  let network;
  if (rawNetwork !== undefined && rawNetwork !== null && String(rawNetwork).trim() !== '') {
    const normalized = String(rawNetwork).trim().toLowerCase();
    if (!VALID_NETWORKS.includes(normalized)) {
      throw new ConfigError(
        `Invalid network "${rawNetwork}". Valid values: ${VALID_NETWORKS.join(', ')}.`
      );
    }
    network = normalized;
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (opts.timeout !== undefined && opts.timeout !== null && String(opts.timeout).trim() !== '') {
    const parsed = Number(opts.timeout);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new ConfigError(
        `Invalid timeout "${opts.timeout}". Expected a positive number of milliseconds.`
      );
    }
    timeoutMs = Math.floor(parsed);
  }

  return { baseUrl, network, timeoutMs };
}

/**
 * Build a full HTTP API URL with query parameters and optional network selector.
 */
export function buildApiUrl(baseUrl, endpoint, queryParams = {}, network) {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const normalizedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const urlObj = new URL(`${normalizedBase}${normalizedEndpoint}`);

  Object.entries(queryParams).forEach(([key, val]) => {
    if (val !== undefined && val !== null && val !== '') {
      urlObj.searchParams.append(key, String(val));
    }
  });

  if (network) {
    urlObj.searchParams.set('network', network);
  }

  return urlObj.toString();
}

/**
 * Build a WebSocket subscription URL for an address, including `?network=` when set.
 */
export function buildWsUrl(baseUrl, address, network) {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const wsBase = normalizedBase.replace(/^http/, 'ws');
  const urlObj = new URL(`${wsBase}/subscribe/${address}`);

  if (network) {
    urlObj.searchParams.set('network', network);
  }

  return urlObj.toString();
}

/**
 * Parse Retry-After header or JSON retryAfterSeconds into a positive integer seconds value.
 */
function parseRetryAfter(response, errJson) {
  if (errJson && typeof errJson.retryAfterSeconds === 'number' && errJson.retryAfterSeconds > 0) {
    return Math.ceil(errJson.retryAfterSeconds);
  }
  const header = response.headers?.get?.('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.ceil(seconds);
    }
  }
  return undefined;
}

/**
 * Format any CLI/API/network/timeout error into a clear user-facing message.
 */
export function formatError(err) {
  if (err instanceof ConfigError) {
    return err.message;
  }

  if (err instanceof ApiError) {
    const base = `API Error (${err.status}): ${err.serverMessage}`;
    if (err.status === 429) {
      const waitHint = err.retryAfterSeconds
        ? `Please wait ${err.retryAfterSeconds}s before trying again.`
        : 'Please wait a moment before trying again.';
      return `${base}\nRate limit exceeded. ${waitHint}`;
    }
    return base;
  }

  if (err instanceof TimeoutError) {
    return err.message;
  }

  if (err instanceof NetworkError) {
    const details = err.cause?.message || String(err.cause || 'Unknown error');
    return `Connection to Wraith API failed at ${err.baseUrl}.\nDetails: ${details}`;
  }

  return err?.message || String(err);
}

/**
 * Execute an HTTP request against the Wraith API with network selection,
 * timeout enforcement, and separation between HTTP errors and network failures.
 */
export async function apiRequest(
  config,
  endpoint,
  queryParams = {},
  options = {},
  fetchImpl = globalThis.fetch
) {
  const { baseUrl, network, timeoutMs = DEFAULT_TIMEOUT_MS } = config;
  const url = buildApiUrl(baseUrl, endpoint, queryParams, network);

  const headers = { ...(options.headers || {}) };
  if (network) {
    headers['X-Network'] = network;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let response;
    try {
      response = await fetchImpl(url, {
        ...options,
        headers,
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError') {
        throw new TimeoutError(baseUrl, timeoutMs);
      }
      throw new NetworkError(baseUrl, err);
    }

    if (!response.ok) {
      let errText = response.statusText || `HTTP ${response.status}`;
      let errJson = null;
      try {
        errJson = await response.json();
        if (errJson && typeof errJson.error === 'string' && errJson.error.trim() !== '') {
          errText = errJson.error;
        } else if (errJson && typeof errJson.message === 'string' && errJson.message.trim() !== '') {
          errText = errJson.message;
        }
      } catch {
        // Non-JSON error body; keep statusText fallback.
      }

      throw new ApiError(response.status, errText, {
        code: errJson?.code,
        retryAfterSeconds: parseRetryAfter(response, errJson),
      });
    }

    try {
      return await response.json();
    } catch (err) {
      if (controller.signal.aborted) throw new TimeoutError(baseUrl, timeoutMs);
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
}

export function truncate(str, startLength = 6, endLength = 6) {
  if (!str) return 'null';
  if (str.length <= startLength + endLength + 3) return str;
  return `${str.substring(0, startLength)}...${str.substring(str.length - endLength)}`;
}

export function formatDate(dateStr) {
  try {
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toISOString().replace('T', ' ').substring(0, 19);
  } catch {
    return dateStr;
  }
}
