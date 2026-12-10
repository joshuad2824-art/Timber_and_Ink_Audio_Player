/**
 * Pass through only bytes `start`..`end` (inclusive) of a stream, then let go
 * of the source.
 *
 * Blobs has no ranged read, so a piece from the middle of a track is reached by
 * reading past what comes before it. Cancelling the source once the window is
 * full is the part that matters: without it the function would go on pulling
 * the rest of a 35 MB file out of Blobs for a response that has already ended.
 *
 * Its own file, away from `storage.ts`, because that one is server-only and
 * this needs a test.
 */
export function byteWindow(
  source: ReadableStream<Uint8Array>,
  start: number,
  end: number,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let at = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        const from = at;
        at += value.byteLength;
        if (at <= start) continue;

        const lo = Math.max(0, start - from);
        const hi = Math.min(value.byteLength, end + 1 - from);
        if (hi > lo) controller.enqueue(value.subarray(lo, hi));
        if (at > end) {
          controller.close();
          await reader.cancel().catch(() => {});
        }
        return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
