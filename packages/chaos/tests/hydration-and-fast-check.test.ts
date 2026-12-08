import { withChaos } from "../src/index.js";
import { createChunkedStream, gateHydrationStream, hydrationOrderKey } from "../src/hydration.js";
import {
  chaosArbitrary,
  withChaosSchedule,
  type FastCheckArbitraryLike,
  type FastCheckLike
} from "../src/fast-check.js";
import "../src/vitest.js";

async function drainStream<T>(
  stream: ReadableStream<T>,
  onChunk: (chunk: T) => void
): Promise<void> {
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    onChunk(value);
  }
}

describe("Phase 2: hydration stream gating (A9) & fast-check adapter", () => {
  it("preserves per-stream FIFO causal order while interleaving independent streams", async () => {
    const streamAOrder: string[] = [];
    const streamBOrder: string[] = [];
    const combined: string[] = [];

    const report = await withChaos(
      {
        profile: "lifo-async",
        ordered: hydrationOrderKey,
        observe: () => ({ streamAOrder: [...streamAOrder], streamBOrder: [...streamBOrder] })
      },
      async chaos => {
        streamAOrder.length = 0;
        streamBOrder.length = 0;
        combined.length = 0;

        const sA = gateHydrationStream(createChunkedStream(["A1", "A2", "A3"]), chaos, {
          label: "header",
          streamKey: "header"
        });
        const sB = gateHydrationStream(createChunkedStream(["B1", "B2"]), chaos, {
          label: "feed",
          streamKey: "feed"
        });

        const pA = drainStream(sA, c => {
          streamAOrder.push(c);
          combined.push(c);
        });
        const pB = drainStream(sB, c => {
          streamBOrder.push(c);
          combined.push(c);
        });

        await chaos.settle();
        await Promise.all([pA, pB]);
      }
    );

    // Per-stream causal order is always preserved (FIFO).
    expect(report).toHaveNoChaosFindings();
    expect(streamAOrder).toEqual(["A1", "A2", "A3"]);
    expect(streamBOrder).toEqual(["B1", "B2"]);
    // Under LIFO, stream B's first chunk arrives before stream A's first chunk.
    expect(combined[0]).toBe("B1");
  });

  it("detects cross-stream hydration race when arrival order changes final state", async () => {
    let lastHydrated = "";

    const report = await withChaos(
      {
        profile: "lifo-async",
        ordered: hydrationOrderKey,
        observe: () => lastHydrated
      },
      async chaos => {
        lastHydrated = "";
        const sA = gateHydrationStream(createChunkedStream(["from-A"]), chaos, {
          streamKey: "a"
        });
        const sB = gateHydrationStream(createChunkedStream(["from-B"]), chaos, {
          streamKey: "b"
        });

        const pA = drainStream(sA, c => {
          lastHydrated = c;
        });
        const pB = drainStream(sB, c => {
          lastHydrated = c;
        });

        await chaos.settle();
        await Promise.all([pA, pB]);
      }
    );

    expect(report).toHaveChaosFinding("CHAOS_DIVERGENCE");
    expect(report.baselineObservation).toBe("from-B");
  });

  it("builds a fast-check compatible schedule arbitrary and drives withChaosSchedule", async () => {
    // Minimal structural FastCheckLike mock proving zero runtime coupling.
    const makeArb = <T>(val: T): FastCheckArbitraryLike<T> => ({
      map<U>(fn: (v: T) => U) {
        return makeArb(fn(val));
      }
    });
    const fakeFc: FastCheckLike = {
      integer: () => makeArb(42),
      array: () => makeArb([1, 0]) as FastCheckArbitraryLike<any>,
      record: (model: Record<string, any>) => {
        const out: Record<string, unknown> = {};
        for (const [k, arb] of Object.entries(model)) {
          let extracted: unknown;
          arb.map((v: unknown) => {
            extracted = v;
            return v;
          });
          out[k] = extracted;
        }
        return makeArb(out as any);
      }
    };

    let schedule!: { seed: number; choices: readonly number[]; replay: string };
    chaosArbitrary(fakeFc).map(s => {
      schedule = s;
      return s;
    });

    expect(schedule.replay).toBe("0000002a:1.0");

    let order = "";
    const report = await withChaosSchedule(schedule, { observe: () => order }, async chaos => {
      order = "";
      const p1 = chaos.gate(Promise.resolve("1"), "p1").then(v => {
        order += v;
      });
      const p2 = chaos.gate(Promise.resolve("2"), "p2").then(v => {
        order += v;
      });
      await chaos.settle();
      await Promise.all([p1, p2]);
    });

    expect(report).toHaveChaosFinding("CHAOS_DIVERGENCE");
    expect(report.replay).toBe("0000002a:1.0");
  });
});
