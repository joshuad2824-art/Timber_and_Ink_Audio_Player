import { test } from "node:test";
import assert from "node:assert/strict";

import { byteWindow } from "./byteWindow.ts";

/** A source that hands out `bytes` in pieces of `size`, and records being cancelled. */
function source(bytes: Uint8Array, size: number) {
  let at = 0;
  const state = { cancelled: false, read: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.length) return c.close();
      const piece = bytes.subarray(at, at + size);
      at += piece.length;
      state.read = at;
      c.enqueue(piece);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

async function collect(s: ReadableStream<Uint8Array>): Promise<number[]> {
  const out: number[] = [];
  for await (const chunk of s as unknown as AsyncIterable<Uint8Array>) out.push(...chunk);
  return out;
}

const data = Uint8Array.from({ length: 100 }, (_, i) => i);

test("a window in the middle, across piece boundaries", async () => {
  const { stream } = source(data, 7);
  assert.deepEqual(await collect(byteWindow(stream, 10, 29)), [...data.subarray(10, 30)]);
});

test("the whole file, and the first two bytes a player probes with", async () => {
  assert.deepEqual(await collect(byteWindow(source(data, 16).stream, 0, 99)), [...data]);
  assert.deepEqual(await collect(byteWindow(source(data, 16).stream, 0, 1)), [0, 1]);
});

test("the source is let go once the window is full, not read to the end", async () => {
  const { stream, state } = source(data, 10);
  await collect(byteWindow(stream, 0, 14));
  assert.equal(state.cancelled, true);
  assert.ok(state.read < 100, "stopped reading early");
});

test("a window that ends at the last byte", async () => {
  assert.deepEqual(await collect(byteWindow(source(data, 9).stream, 95, 99)), [95, 96, 97, 98, 99]);
});
