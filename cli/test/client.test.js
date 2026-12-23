import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiError,
  ConfigError,
  DEFAULT_TIMEOUT_MS,
  NetworkError,
  TimeoutError,
  apiRequest,
  buildApiUrl,
  buildWsUrl,
  formatError,
  resolveConfig,
  truncate,
} from '../src/client.js';

// Made-up addresses validated via Stellar StrKey CRC16-XMODEM checksum.
const ALICE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const CONTRACT_A = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';

function isValidStrKey(str, expectedPrefix) {
  if (typeof str !== 'string' || str.length !== 56 || !str.startsWith(expectedPrefix)) {
    return false;
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of str) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) return false;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bytes.length !== 35) return false;
  const payload = bytes.slice(0, 33);
  const expectedCrc = bytes[33] | (bytes[34] << 8);
  let crc = 0x0000;
  for (const byte of payload) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc === expectedCrc;
}

describe('test address fixtures', () => {
  it('uses valid StrKey addresses', () => {
    assert.equal(isValidStrKey(ALICE, 'G'), true);
    assert.equal(isValidStrKey(CONTRACT_A, 'C'), true);
  });
});

describe('resolveConfig', () => {
  it('throws ConfigError when neither --url nor WRAITH_URL is set', () => {
    assert.throws(
      () => resolveConfig({}, {}),
      (err) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /WRAITH_URL/);
        assert.match(err.message, /--url/);
        assert.match(err.message, /http:\/\/localhost:3000/);
        return true;
      }
    );
  });

  it('uses WRAITH_URL from env and strips trailing slashes', () => {
    const cfg = resolveConfig({}, { WRAITH_URL: 'http://localhost:3000///' });
    assert.equal(cfg.baseUrl, 'http://localhost:3000');
    assert.equal(cfg.network, undefined);
    assert.equal(cfg.timeoutMs, DEFAULT_TIMEOUT_MS);
  });

  it('prefers --url over WRAITH_URL', () => {
    const cfg = resolveConfig(
      { url: 'https://wraith.example.com/' },
      { WRAITH_URL: 'http://localhost:3000' }
    );
    assert.equal(cfg.baseUrl, 'https://wraith.example.com');
  });

  it('rejects invalid URLs and unsupported protocols', () => {
    assert.throws(() => resolveConfig({ url: 'not-a-url' }, {}), ConfigError);
    assert.throws(() => resolveConfig({ url: 'ftp://example.com' }, {}), ConfigError);
  });

  it('accepts testnet and mainnet via --network or WRAITH_NETWORK', () => {
    const fromEnv = resolveConfig(
      { url: 'http://localhost:3000' },
      { WRAITH_NETWORK: 'TESTNET' }
    );
    assert.equal(fromEnv.network, 'testnet');

    const fromFlag = resolveConfig(
      { url: 'http://localhost:3000', network: 'mainnet' },
      { WRAITH_NETWORK: 'testnet' }
    );
    assert.equal(fromFlag.network, 'mainnet');
  });

  it('rejects unsupported network values', () => {
    assert.throws(
      () => resolveConfig({ url: 'http://localhost:3000', network: 'futurenet' }, {}),
      (err) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /Invalid network/);
        return true;
      }
    );
  });

  it('parses and validates --timeout', () => {
    const cfg = resolveConfig({ url: 'http://localhost:3000', timeout: '5000' }, {});
    assert.equal(cfg.timeoutMs, 5000);

    assert.throws(() => resolveConfig({ url: 'http://localhost:3000', timeout: '0' }, {}), ConfigError);
    assert.throws(() => resolveConfig({ url: 'http://localhost:3000', timeout: '-5' }, {}), ConfigError);
    assert.throws(() => resolveConfig({ url: 'http://localhost:3000', timeout: 'abc' }, {}), ConfigError);
  });
});

describe('URL builders', () => {
  it('buildApiUrl appends query params and network', () => {
    const url = buildApiUrl(
      'http://localhost:3000/',
      `/transfers/address/${ALICE}`,
      { contractId: CONTRACT_A, limit: '10', empty: '', missing: undefined },
      'mainnet'
    );
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'http://localhost:3000');
    assert.equal(parsed.pathname, `/transfers/address/${ALICE}`);
    assert.equal(parsed.searchParams.get('contractId'), CONTRACT_A);
    assert.equal(parsed.searchParams.get('limit'), '10');
    assert.equal(parsed.searchParams.get('network'), 'mainnet');
    assert.equal(parsed.searchParams.has('empty'), false);
    assert.equal(parsed.searchParams.has('missing'), false);
  });

  it('buildWsUrl converts http/https to ws/wss and appends network', () => {
    assert.equal(
      buildWsUrl('http://localhost:3000/', ALICE, 'mainnet'),
      `ws://localhost:3000/subscribe/${ALICE}?network=mainnet`
    );
    assert.equal(
      buildWsUrl('https://wraith.example.com', ALICE),
      `wss://wraith.example.com/subscribe/${ALICE}`
    );
  });
});

describe('apiRequest and error mapping', () => {
  const baseConfig = {
    baseUrl: 'http://localhost:3000',
    network: 'mainnet',
    timeoutMs: 5000,
  };

  it('sends network as both query param and X-Network header', async () => {
    let seenUrl;
    let seenInit;
    const mockFetch = async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return {
        ok: true,
        status: 200,
        json: async () => ({ transfers: [] }),
      };
    };

    const data = await apiRequest(baseConfig, `/transfers/address/${ALICE}`, { limit: 5 }, {}, mockFetch);
    assert.deepEqual(data, { transfers: [] });
    assert.equal(seenUrl, `http://localhost:3000/transfers/address/${ALICE}?limit=5&network=mainnet`);
    assert.equal(seenInit.headers['X-Network'], 'mainnet');
    assert.ok(seenInit.signal instanceof AbortSignal);
  });

  it('throws ApiError (not NetworkError) for 400, 404, and 429', async () => {
    for (const [status, body] of [
      [400, { error: 'Invalid Stellar address' }],
      [404, { error: 'Route not found' }],
      [429, { error: 'Too many requests', retryAfterSeconds: 12 }],
    ]) {
      const mockFetch = async () => ({
        ok: false,
        status,
        statusText: 'Error',
        headers: new Headers(),
        json: async () => body,
      });

      await assert.rejects(
        () => apiRequest(baseConfig, '/transfers/address/bad', {}, {}, mockFetch),
        (err) => {
          assert.ok(err instanceof ApiError);
          assert.equal(err.status, status);
          assert.equal(err.serverMessage, body.error);
          const formatted = formatError(err);
          assert.match(formatted, new RegExp(String(status)));
          assert.match(formatted, new RegExp(body.error));
          assert.doesNotMatch(formatted, /Connection to Wraith API failed/i);
          if (status === 429) {
            assert.match(formatted, /wait 12s/i);
          }
          return true;
        }
      );
    }
  });

  it('maps 429 without retryAfterSeconds to a generic wait message', () => {
    const msg = formatError(new ApiError(429, 'Rate limit exceeded'));
    assert.match(msg, /429/);
    assert.match(msg, /Rate limit exceeded/);
    assert.match(msg, /wait/i);
    assert.doesNotMatch(msg, /Connection to Wraith API failed/i);
  });

  it('throws NetworkError when fetch rejects with a connection failure', async () => {
    const mockFetch = async () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    };

    await assert.rejects(
      () => apiRequest(baseConfig, '/webhooks', {}, {}, mockFetch),
      (err) => {
        assert.ok(err instanceof NetworkError);
        const formatted = formatError(err);
        assert.match(formatted, /Connection to Wraith API failed at http:\/\/localhost:3000/);
        assert.match(formatted, /ECONNREFUSED/);
        return true;
      }
    );
  });

  it('aborts and throws TimeoutError when request never answers', async () => {
    const mockFetch = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const abortErr = new Error('The operation was aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      });

    const start = Date.now();
    await assert.rejects(
      () =>
        apiRequest(
          { baseUrl: 'http://localhost:3000', timeoutMs: 40 },
          '/webhooks',
          {},
          {},
          mockFetch
        ),
      (err) => {
        assert.ok(err instanceof TimeoutError);
        assert.match(formatError(err), /timed out after 40ms/i);
        return true;
      }
    );
    assert.ok(Date.now() - start < 1000);
  });
});

describe('truncate', () => {
  it('shortens long strings for table display', () => {
    assert.equal(truncate(ALICE), 'GAAAAA...AAAWHF');
    assert.equal(truncate('short'), 'short');
    assert.equal(truncate(null), 'null');
  });
});
