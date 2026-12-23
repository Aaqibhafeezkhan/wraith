import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createWatchSession } from '../src/watch.js';

const ALICE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const BOB = 'GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H';
const CONTRACT_A = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const CONTRACT_B = 'CAFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUTSM';

class FakeWebSocket extends EventEmitter {
  static instances = [];

  constructor(url) {
    super();
    this.url = url;
    this.closed = false;
    FakeWebSocket.instances.push(this);
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, Buffer.from(reason));
  }
}

describe('createWatchSession', () => {
  it('reconnects with growing exponential delay and resets delay after open', () => {
    FakeWebSocket.instances = [];
    const scheduled = [];
    const reconnectEvents = [];
    let nextTimerId = 1;

    const session = createWatchSession({
      baseUrl: 'http://localhost:3000',
      address: ALICE,
      network: 'mainnet',
      initialDelayMs: 100,
      maxDelayMs: 350,
      WebSocketImpl: FakeWebSocket,
      schedule: (fn, delay) => {
        const id = nextTimerId++;
        scheduled.push({ id, fn, delay, cancelled: false });
        return id;
      },
      cancelSchedule: (id) => {
        const entry = scheduled.find((s) => s.id === id);
        if (entry) entry.cancelled = true;
      },
      onReconnectScheduled: (evt) => reconnectEvents.push(evt),
    });

    assert.equal(FakeWebSocket.instances.length, 1);
    assert.equal(
      FakeWebSocket.instances[0].url,
      `ws://localhost:3000/subscribe/${ALICE}?network=mainnet`
    );

    // Drop #1 -> delay 100ms
    FakeWebSocket.instances[0].emit('close', 1006, Buffer.from('dropped'));
    assert.deepEqual(reconnectEvents.map((e) => e.delayMs), [100]);
    scheduled[0].fn();
    assert.equal(FakeWebSocket.instances.length, 2);

    // Drop #2 (without opening) -> delay 200ms
    FakeWebSocket.instances[1].emit('close', 1006, Buffer.from('dropped'));
    assert.deepEqual(reconnectEvents.map((e) => e.delayMs), [100, 200]);
    scheduled[1].fn();
    assert.equal(FakeWebSocket.instances.length, 3);

    // Drop #3 (without opening) -> capped at maxDelayMs (350ms)
    FakeWebSocket.instances[2].emit('close', 1006, Buffer.from('dropped'));
    assert.deepEqual(reconnectEvents.map((e) => e.delayMs), [100, 200, 350]);
    scheduled[2].fn();
    assert.equal(FakeWebSocket.instances.length, 4);

    // Connection #4 opens -> backoff resets to 100ms on next drop
    FakeWebSocket.instances[3].emit('open');
    FakeWebSocket.instances[3].emit('close', 1006, Buffer.from('dropped again'));
    assert.deepEqual(reconnectEvents.map((e) => e.delayMs), [100, 200, 350, 100]);

    // Clean stop cancels pending reconnect timer and does not open new sockets
    session.stop();
    assert.equal(scheduled[3].cancelled, true);
    assert.equal(session.isStopped(), true);
  });

  it('filters transfers by contract and preserves full addresses/hashes', () => {
    FakeWebSocket.instances = [];
    const received = [];

    const session = createWatchSession({
      baseUrl: 'http://localhost:3000',
      address: ALICE,
      contract: CONTRACT_A,
      WebSocketImpl: FakeWebSocket,
      onTransfer: (t) => received.push(t),
    });

    const ws = FakeWebSocket.instances[0];
    const fullTxHash = 'a'.repeat(64);
    ws.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          contractId: CONTRACT_B,
          fromAddress: BOB,
          toAddress: ALICE,
          txHash: 'b'.repeat(64),
        })
      )
    );
    ws.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          contractId: CONTRACT_A,
          fromAddress: BOB,
          toAddress: ALICE,
          txHash: fullTxHash,
        })
      )
    );

    assert.equal(received.length, 1);
    assert.equal(received[0].contractId, CONTRACT_A);
    assert.equal(received[0].fromAddress, BOB);
    assert.equal(received[0].toAddress, ALICE);
    assert.equal(received[0].txHash, fullTxHash);

    session.stop();
    assert.equal(ws.closed, true);
  });
});
