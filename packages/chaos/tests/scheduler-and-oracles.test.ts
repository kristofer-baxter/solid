import { createEffect, createRoot, flush, onCleanup } from "@solidjs/signals";
import { decodeReplay, encodeReplay, Prng, withChaos } from "../src/index.js";
import "../src/vitest.js";

describe("scheduler, shrinking, replay, and hygiene", () => {
  it("encodes and decodes replay tokens losslessly", () => {
    const token = encodeReplay(0x9e3779b9, [2, 0, 1, 3]);
    expect(token).toBe("9e3779b9:2.0.1.3");
    expect(decodeReplay(token)).toEqual({
      seed: 0x9e3779b9,
      choices: [2, 0, 1, 3]
    });
  });

  it("produces deterministic PRNG sequences for the same seed", () => {
    const a = new Prng(42);
    const b = new Prng(42);
    expect([a.next(), a.next(), a.int(100)]).toEqual([b.next(), b.next(), b.int(100)]);
  });

  it("preserves strictly-different timer delay ordering (legal perturbation invariant)", async () => {
    const order: string[] = [];

    const report = await withChaos(
      {
        profile: "lifo-async",
        observe: () => [...order]
      },
      async chaos => {
        order.length = 0;
        setTimeout(() => order.push("slow-100"), 100);
        setTimeout(() => order.push("fast-10"), 10);
        await chaos.settle();
      }
    );

    expect(report).toHaveNoChaosFindings();
    expect(report.baselineObservation).toEqual(["fast-10", "slow-100"]);
  });

  it("shrinks a failing random/pct schedule toward FIFO and replays identically", async () => {
    let finalState = "";

    const body = async (chaos: Parameters<Parameters<typeof withChaos>[1]>[0]) => {
      finalState = "";
      // 4 flights: only inverting #2 and #3 causes divergence from FIFO ("a->b->c->d").
      const f1 = chaos.gate(Promise.resolve("a"), "step-a").then(v => {
        finalState += v;
      });
      const f2 = chaos.gate(Promise.resolve("b"), "step-b").then(v => {
        finalState += v;
      });
      const f3 = chaos.gate(Promise.resolve("c"), "step-c").then(v => {
        finalState += v;
      });
      const f4 = chaos.gate(Promise.resolve("d"), "step-d").then(v => {
        finalState += v;
      });
      await chaos.settle();
      await Promise.all([f1, f2, f3, f4]);
    };

    const report = await withChaos(
      {
        profile: "full-fuzz",
        seed: 12345,
        runs: 5,
        observe: () => finalState
      },
      body
    );

    expect(report).toHaveChaosFinding("CHAOS_DIVERGENCE");
    expect(report.baselineObservation).toBe("abcd");
    expect(report.replay).toBeDefined();

    // Shrunk replay should have at most 1 non-zero choice since any single inversion diverges.
    const spec = decodeReplay(report.replay!);
    const nonZero = spec.choices.filter(c => c !== 0).length;
    expect(nonZero).toBe(1);

    const replayed = await withChaos(
      {
        profile: "full-fuzz",
        replay: report.replay,
        observe: () => finalState
      },
      body
    );
    expect(replayed).toHaveChaosFinding("CHAOS_DIVERGENCE");
  });

  it("seeds Math.random and Date.now deterministically and restores all globals afterwards", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origFetch = globalThis.fetch;
    const origRandom = Math.random;
    const origDateNow = Date.now;

    const report = await withChaos(
      {
        profile: "full-fuzz",
        runs: 4,
        seed: 777,
        baseTime: 1_700_000_000_000,
        observe: () => ({ r: Math.random(), t: Date.now() })
      },
      async chaos => {
        await chaos.settle();
      }
    );

    expect(report).toHaveNoChaosFindings();
    expect(globalThis.setTimeout).toBe(origSetTimeout);
    expect(globalThis.fetch).toBe(origFetch);
    expect(Math.random).toBe(origRandom);
    expect(Date.now).toBe(origDateNow);
  });

  it("reports CHAOS_LIVELOCK when maxSteps is exceeded", async () => {
    const report = await withChaos(
      {
        profile: { policy: "fifo", maxSteps: 5, checkConvergence: false }
      },
      async chaos => {
        const spawn = () => {
          chaos.gate(Promise.resolve(), "infinite").then(() => spawn());
        };
        spawn();
        await chaos.settle();
      }
    );

    expect(report).toHaveChaosFinding("CHAOS_LIVELOCK");
  });

  it("flags Solid 2.0 diagnostics that appear only under perturbation via diagnostics differential", async () => {
    let firstDone = false;

    const report = await withChaos(
      {
        profile: "lifo-async"
      },
      async chaos => {
        firstDone = false;
        let dispose!: () => void;
        createRoot(d => {
          dispose = d;
          createEffect(
            () => undefined,
            () => {
              chaos.gate(Promise.resolve(), "first").then(() => {
                firstDone = true;
              });
              chaos.gate(Promise.resolve(), "second").then(() => {
                // Only triggers NO_OWNER_CLEANUP when "second" lands before "first" (LIFO).
                if (!firstDone) {
                  onCleanup(() => {});
                }
              });
            }
          );
        });
        flush();
        await chaos.settle();
        dispose();
      }
    );

    expect(report).toHaveChaosFinding("NO_OWNER_CLEANUP");
  });

  it("keeps replay cursor aligned when a single-flight step precedes multi-flight steps", async () => {
    let result = "";

    const body = async (chaos: Parameters<Parameters<typeof withChaos>[1]>[0]) => {
      result = "";
      // Step 0: single flight alone, which spawns two racing flights when it lands.
      const init = chaos.gate(Promise.resolve("init"), "init").then(() => {
        chaos.gate(Promise.resolve("A"), "race-a").then(v => {
          result += v;
        });
        chaos.gate(Promise.resolve("B"), "race-b").then(v => {
          result += v;
        });
      });
      await chaos.settle();
      await init;
    };

    const report = await withChaos(
      {
        profile: "lifo-async",
        observe: () => result
      },
      body
    );

    expect(report).toHaveChaosFinding("CHAOS_DIVERGENCE");
    expect(report.replay).toBeDefined();

    // Exact replay must reproduce the same divergence, not silently pass.
    const replayed = await withChaos(
      {
        profile: "lifo-async",
        replay: report.replay,
        observe: () => result
      },
      body
    );
    expect(replayed.ok).toBe(false);
    expect(replayed).toHaveChaosFinding("CHAOS_DIVERGENCE");
  });

  it("does not falsely supersede flights from distinct sibling Owner instances at the same call site", async () => {
    const { createSignal } = await import("@solidjs/signals");
    const { createRoot: mkRoot } = await import("@solidjs/signals");

    const launchInNewRoot = (
      chaos: Parameters<Parameters<typeof withChaos>[1]>[0],
      label: string
    ) => {
      let dispose!: () => void;
      mkRoot(d => {
        dispose = d;
        const [, setVal] = createSignal<string | undefined>(undefined);
        chaos.gate(Promise.resolve(label), label).then(v => setVal(v));
      });
      return dispose;
    };

    const report = await withChaos(
      {
        profile: "lifo-async"
      },
      async chaos => {
        const d1 = launchInNewRoot(chaos, "row-1");
        const d2 = launchInNewRoot(chaos, "row-2");
        await chaos.settle();
        d1();
        d2();
      }
    );

    expect(report).toHaveNoChaosFindings();
  });

  it("holds a faster later flight in an ordered channel while an earlier flight is still pending", async () => {
    const order: string[] = [];

    const report = await withChaos(
      {
        profile: "lifo-async",
        ordered: f => (f.label.startsWith("ch:") ? "ch" : undefined),
        observe: () => [...order]
      },
      async chaos => {
        order.length = 0;
        let resolveFirst!: (v: string) => void;
        const firstRaw = new Promise<string>(r => {
          resolveFirst = r;
        });
        const p1 = chaos.gate(firstRaw, "ch:1").then(v => order.push(v));
        const p2 = chaos.gate(Promise.resolve("second"), "ch:2").then(v => order.push(v));

        // Attempt a step while ch:1 is still unready and ch:2 is ready: ch:2 MUST NOT overtake ch:1.
        const released = await chaos.step();
        expect(released).toBeUndefined();
        expect(order).toEqual([]);

        resolveFirst("first");
        await chaos.settle();
        await Promise.all([p1, p2]);
      }
    );

    expect(report).toHaveNoChaosFindings();
    expect(report.baselineObservation).toEqual(["first", "second"]);
  });
});
