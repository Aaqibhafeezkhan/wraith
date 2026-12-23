import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createProgram } from '../src/program.js';

const ALICE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const BOB = 'GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H';
const CONTRACT_A = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const TX_HASH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function runCli(args, { env = {}, fetchImpl, WebSocketImpl, watchOptions } = {}) {
  const out = [];
  const err = [];
  const signals = new Map();
  let exitCode = null;

  const program = createProgram({
    env,
    fetchImpl,
    WebSocketImpl,
    watchOptions,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    exit: (code) => {
      exitCode = code;
    },
    registerSignal: (sig, handler) => {
      signals.set(sig, handler);
    },
  });

  return program.parseAsync(['node', 'wraith', ...args]).then(() => ({
    out,
    err,
    get exitCode() {
      return exitCode;
    },
    signals,
  }));
}

describe('CLI commands and argument handling', () => {
  it('exits with code 1 and makes no request when no URL is configured', async () => {
    let fetchCalled = false;
    const result = await runCli(['transfers', '--account', ALICE], {
      env: {},
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('should not be called');
      },
    });

    assert.equal(fetchCalled, false);
    assert.equal(result.exitCode, 1);
    assert.match(result.err.join('\n'), /WRAITH_URL/);
    assert.match(result.err.join('\n'), /http:\/\/localhost:3000/);
  });

  it('passes --network mainnet on transfers, summary, webhooks, and watch', async () => {
    const seenUrls = [];
    const seenHeaders = [];
    const mockFetch = async (url, init) => {
      seenUrls.push(url);
      seenHeaders.push(init.headers);
      if (url.includes('/summary/')) {
        return { ok: true, status: 200, json: async () => ({ tokens: [] }) };
      }
      if (url.includes('/webhooks')) {
        return { ok: true, status: 200, json: async () => ({ id: '1', url: 'https://example.com/hook' }) };
      }
      return { ok: true, status: 200, json: async () => ({ transfers: [], total: 0 }) };
    };

    const env = { WRAITH_URL: 'http://localhost:3000' };

    await runCli(['--network', 'mainnet', 'transfers', '--account', ALICE], { env, fetchImpl: mockFetch });
    await runCli(['--network', 'mainnet', 'summary', ALICE], { env, fetchImpl: mockFetch });
    await runCli(['--network', 'mainnet', 'webhooks', 'list'], { env, fetchImpl: mockFetch });
    await runCli(['--network', 'mainnet', 'webhooks', 'create', 'https://example.com/hook'], { env, fetchImpl: mockFetch });
    await runCli(['--network', 'mainnet', 'webhooks', 'delete', '1'], { env, fetchImpl: mockFetch });

    assert.equal(seenUrls.length, 5);
    for (let i = 0; i < seenUrls.length; i++) {
      assert.equal(new URL(seenUrls[i]).searchParams.get('network'), 'mainnet');
      assert.equal(seenHeaders[i]['X-Network'], 'mainnet');
    }

    // Watch command WebSocket URL
    const wsUrls = [];
    class MockWs extends EventEmitter {
      constructor(url) {
        super();
        wsUrls.push(url);
      }
      close() {}
    }

    const watchRes = await runCli(['--network', 'mainnet', 'watch', ALICE], {
      env,
      WebSocketImpl: MockWs,
    });
    assert.deepEqual(wsUrls, [`ws://localhost:3000/subscribe/${ALICE}?network=mainnet`]);
    // Trigger clean Ctrl-C shutdown
    watchRes.signals.get('SIGINT')();
    assert.equal(watchRes.exitCode, 0);
  });

  it('rejects invalid --network without making a request', async () => {
    let fetchCalled = false;
    const res = await runCli(['--network', 'futurenet', 'summary', ALICE], {
      env: { WRAITH_URL: 'http://localhost:3000' },
      fetchImpl: async () => {
        fetchCalled = true;
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });

    assert.equal(fetchCalled, false);
    assert.equal(res.exitCode, 1);
    assert.match(res.err.join('\n'), /Invalid network/);
  });

  it('prints HTTP status and server message (not connection failed) for 400, 404, 429', async () => {
    const env = { WRAITH_URL: 'http://localhost:3000' };

    for (const [status, serverMsg] of [
      [400, 'Invalid address format'],
      [404, 'Not found'],
      [429, 'Rate limit exceeded'],
    ]) {
      const res = await runCli(['summary', ALICE], {
        env,
        fetchImpl: async () => ({
          ok: false,
          status,
          statusText: 'Error',
          headers: new Headers(),
          json: async () => ({ error: serverMsg }),
        }),
      });

      assert.equal(res.exitCode, 1);
      const errText = res.err.join('\n');
      assert.match(errText, new RegExp(String(status)));
      assert.match(errText, new RegExp(serverMsg));
      assert.doesNotMatch(errText, /Connection to Wraith API failed/i);
      if (status === 429) {
        assert.match(errText, /wait/i);
      }
    }
  });

  it('never shortens addresses, contract IDs, or tx hashes in --json output', async () => {
    const env = { WRAITH_URL: 'http://localhost:3000' };

    const transferPayload = {
      total: 1,
      limit: 50,
      offset: 0,
      transfers: [
        {
          id: 1,
          contractId: CONTRACT_A,
          eventType: 'transfer',
          direction: 'incoming',
          fromAddress: BOB,
          toAddress: ALICE,
          amount: '10000000',
          displayAmount: '1.0000000',
          ledger: 2001,
          ledgerClosedAt: '2025-01-01T00:00:00.000Z',
          txHash: TX_HASH,
          eventId: 'evt-1',
        },
      ],
    };

    const transfersRes = await runCli(['transfers', '--account', ALICE, '--json'], {
      env,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => transferPayload }),
    });

    const parsedTransfers = JSON.parse(transfersRes.out.join('\n'));
    assert.equal(parsedTransfers.transfers[0].fromAddress, BOB);
    assert.equal(parsedTransfers.transfers[0].toAddress, ALICE);
    assert.equal(parsedTransfers.transfers[0].contractId, CONTRACT_A);
    assert.equal(parsedTransfers.transfers[0].txHash, TX_HASH);
    assert.doesNotMatch(transfersRes.out.join('\n'), /\.\.\./);

    // Table mode still truncates for display
    const tableRes = await runCli(['transfers', '--account', ALICE], {
      env,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => transferPayload }),
    });
    assert.match(tableRes.out.join('\n'), /\.\.\./);

    // Summary --json preserves full contract ID
    const summaryPayload = {
      address: ALICE,
      tokens: [
        {
          contractId: CONTRACT_A,
          totalReceived: '10000000',
          totalSent: '0',
          netFlow: '10000000',
          displayTotalReceived: '1.0000000',
          displayTotalSent: '0.0000000',
          displayNetFlow: '1.0000000',
          txCount: 1,
        },
      ],
    };
    const summaryRes = await runCli(['summary', ALICE, '--json'], {
      env,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => summaryPayload }),
    });
    const parsedSummary = JSON.parse(summaryRes.out.join('\n'));
    assert.equal(parsedSummary.address, ALICE);
    assert.equal(parsedSummary.tokens[0].contractId, CONTRACT_A);

    // Watch --json preserves full addresses, contract ID, and txHash
    let activeSocket;
    class MockWs extends EventEmitter {
      constructor() {
        super();
        activeSocket = this;
      }
      close() {}
    }

    const watchRes = await runCli(['watch', ALICE, '--json'], {
      env,
      WebSocketImpl: MockWs,
    });
    activeSocket.emit('message', Buffer.from(JSON.stringify(transferPayload.transfers[0])));
    watchRes.signals.get('SIGINT')();

    const parsedWatch = JSON.parse(watchRes.out.join('\n'));
    assert.equal(parsedWatch.fromAddress, BOB);
    assert.equal(parsedWatch.toAddress, ALICE);
    assert.equal(parsedWatch.contractId, CONTRACT_A);
    assert.equal(parsedWatch.txHash, TX_HASH);
  });

  it('sends the webhook secret in the body on create and as a header on list and delete', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 1,
          subscriptions: [
            { id: 1, url: 'https://example.com/hook', createdAt: '2025-01-01T00:00:00.000Z' },
          ],
        }),
      };
    };
    const env = { WRAITH_URL: 'http://localhost:3000', WRAITH_WEBHOOK_SECRET: 'from the environment' };

    const created = await runCli(
      ['webhooks', 'create', 'https://example.com/hook', '--secret', 'from-flag'],
      { env, fetchImpl }
    );
    const listed = await runCli(['webhooks', 'list'], { env, fetchImpl });
    await runCli(['webhooks', 'delete', '1', '--secret', 'cl\u00e9 \u5bc6'], { env, fetchImpl });

    assert.equal(calls.length, 3);
    assert.equal(JSON.parse(calls[0].init.body).secret, 'from-flag');
    assert.equal(calls[1].init.headers.Authorization, 'Bearer from the environment');
    // One character per byte of the UTF-8 text, which is what a header can hold.
    assert.equal(
      Buffer.from(calls[2].init.headers.Authorization, 'latin1').toString('utf8'),
      'Bearer cl\u00e9 \u5bc6'
    );
    for (const { url } of calls) assert.doesNotMatch(url, /secret|from|Bearer/i);

    assert.match(listed.out.join('\n'), /https:\/\/example\.com\/hook/);
    assert.doesNotMatch([...created.out, ...listed.out].join('\n'), /from-flag|from the environment/);
  });

  it('sends no Authorization header when no webhook secret is given', async () => {
    const seen = [];
    const result = await runCli(['webhooks', 'list'], {
      env: { WRAITH_URL: 'http://localhost:3000' },
      fetchImpl: async (_url, init) => {
        seen.push(init.headers);
        return {
          ok: false,
          status: 401,
          statusText: 'Unauthorized',
          headers: new Headers(),
          json: async () => ({
            error: 'The secret of the webhook subscription is required',
            code: 'unauthorized',
          }),
        };
      },
    });

    assert.deepEqual(seen, [{}]);
    assert.equal(result.exitCode, 1);
    assert.match(result.err.join('\n'), /secret of the webhook subscription is required/);
  });
});
