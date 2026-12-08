import type { Chaos, Flight } from "./types.js";

let nextStreamId = 1;

export interface HydrationStreamOptions {
  /** Human-readable stream label (used in flight labels and failure reports). */
  label?: string;
  /** Explicit FIFO ordering key for this stream (defaults to a unique per-stream key). */
  streamKey?: string;
}

/**
 * Ordering helper for `withChaos({ ordered: hydrationOrderKey })`.
 * Preserves strict causal FIFO order for chunks belonging to the same stream
 * while allowing chunks from different streams, fetches, and user events to
 * interleave arbitrarily (A9).
 */
export function hydrationOrderKey(flight: Flight): string | undefined {
  const match = /^stream\[([^\]]+)\]#/.exec(flight.label);
  return match ? `stream:${match[1]}` : undefined;
}

/**
 * Wrap a `ReadableStream<T>` so every chunk arrival is gated as a chaos flight.
 * Chunks within the same stream are always delivered in causal FIFO order
 * (paired with `hydrationOrderKey`), while independent streams and hydration /
 * user-interaction steps can interleave adversarially.
 */
export function gateHydrationStream<T>(
  source: ReadableStream<T>,
  chaos: Chaos,
  options: HydrationStreamOptions = {}
): ReadableStream<T> {
  const streamId = options.streamKey ?? `s${nextStreamId++}`;
  const labelPrefix = options.label ? `${streamId}:${options.label}` : streamId;
  const reader = source.getReader();
  let chunkIndex = 0;

  return new ReadableStream<T>({
    async pull(controller) {
      const readPromise = reader.read();
      const idx = chunkIndex++;
      const result = await chaos.gate(readPromise, `stream[${labelPrefix}]#${idx}`);
      if (result.done) {
        controller.close();
        return;
      }
      controller.enqueue(result.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
}

/**
 * Helper to build a `ReadableStream<T>` from an array of chunks for SSR /
 * streaming hydration tests.
 */
export function createChunkedStream<T>(chunks: readonly T[]): ReadableStream<T> {
  let index = 0;
  return new ReadableStream<T>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]!);
      } else {
        controller.close();
      }
    }
  });
}
