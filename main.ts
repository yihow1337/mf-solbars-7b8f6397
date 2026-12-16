// Entrypoint: speaks agent-fun/bars-replay/v1 on stdin/stdout and hands every message to the strategy
// in strategy.ts. One JSON line in (hello, then a batch per bar, then done), exactly one reply line out
// per batch, echoing its seq, before the next line is read. Nothing else is written to stdout;
// diagnostics go to stderr. No clock, no environment, no randomness: two runs on the same bars write
// the same replies byte for byte.

import { createInterface } from 'node:readline';
import { createStrategy, type Batch, type Hello, type Order } from './strategy.ts';

const PROTOCOL = 'agent-fun/bars-replay/v1';
const MAX_REPLY_BYTES = 65_536;

const strategy = createStrategy();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let greeted = false;
let finished = false;
let lastSeq = -1;
let orderCount = 0;

function write(text: string): Promise<void> {
  return new Promise((resolve) => {
    if (process.stdout.write(text)) resolve();
    else process.stdout.once('drain', () => resolve());
  });
}

try {
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      const hello = msg as Hello;
      if (hello.protocol !== PROTOCOL) throw new Error(`unexpected protocol ${String(hello.protocol)}`);
      strategy.onHello(hello);
      greeted = true;
    } else if (msg.type === 'batch') {
      if (!greeted) throw new Error('batch before hello');
      const batch = msg as Batch;
      let orders: Order[] = strategy.onBatch(batch);
      let reply = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
      if (Buffer.byteLength(reply, 'utf8') > MAX_REPLY_BYTES) {
        orders = [];
        reply = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
      }
      lastSeq = batch.seq;
      orderCount += orders.length;
      await write(`${reply}\n`);
    } else if (msg.type === 'done') {
      finished = true;
      break;
    } else {
      throw new Error(`unknown message type ${String(msg.type)}`);
    }
  }
} finally {
  lines.close();
  process.stdin.destroy();
}

if (!finished) throw new Error(`input ended before done (after batch ${lastSeq})`);
console.error(`done after batch ${lastSeq}: ${orderCount} orders sent, regime ${strategy.regime}`);
