import {
  createEffect,
  createRoot,
  createSignal,
  createStore,
  flush,
  onCleanup
} from "@solidjs/signals";
import { withChaos } from "../src/index.js";
import "../src/vitest.js";

describe("A2: write after owner disposed", () => {
  it("catches a signal write from a flight completing after createRoot dispose", async () => {
    const report = await withChaos(
      {
        profile: "cleanup-stress"
      },
      async chaos => {
        const [data, setData] = createSignal("init", { name: "data" });
        let dispose!: () => void;

        createRoot(d => {
          dispose = d;
          createEffect(
            () => undefined,
            () => {
              // Flight launched inside an owned effect, no cancellation on cleanup.
              chaos.gate(Promise.resolve("late-value"), "load-profile").then(val => {
                setData(val);
              });
            }
          );
          flush();
        });

        // Dispose while the flight is still gated.
        dispose();
        await chaos.settle();
        // Keep data read to avoid unused variable warnings.
        expect(data()).toBe("late-value");
      }
    );

    expect(report).toHaveChaosFinding("CHAOS_WRITE_AFTER_DISPOSE");
  });

  it("catches a store write from a flight completing after dispose", async () => {
    const report = await withChaos(
      {
        profile: "cleanup-stress"
      },
      async chaos => {
        const [, setStore] = createStore({ status: "idle" });
        let dispose!: () => void;

        createRoot(d => {
          dispose = d;
          createEffect(
            () => undefined,
            () => {
              chaos.gate(Promise.resolve("done"), "save-form").then(val => {
                setStore(s => {
                  s.status = val;
                });
              });
            }
          );
          flush();
        });

        dispose();
        await chaos.settle();
      }
    );

    expect(report).toHaveChaosFinding("CHAOS_WRITE_AFTER_DISPOSE");
  });

  it("passes when onCleanup guards against writing after dispose", async () => {
    const report = await withChaos(
      {
        profile: "cleanup-stress"
      },
      async chaos => {
        const [data, setData] = createSignal("init", { name: "data" });
        let dispose!: () => void;

        createRoot(d => {
          dispose = d;
          createEffect(
            () => undefined,
            () => {
              let alive = true;
              onCleanup(() => {
                alive = false;
              });
              chaos.gate(Promise.resolve("late-value"), "load-profile").then(val => {
                if (alive) setData(val);
              });
            }
          );
          flush();
        });

        dispose();
        await chaos.settle();
        expect(data()).toBe("init");
      }
    );

    expect(report).toHaveNoChaosFindings();
  });

  it("catches write-after-dispose when flush() runs outside createRoot (getOwner() === null in effect callback)", async () => {
    const report = await withChaos(
      {
        profile: "cleanup-stress"
      },
      async chaos => {
        const [data, setData] = createSignal("init", { name: "data" });
        let dispose!: () => void;

        createRoot(d => {
          dispose = d;
          createEffect(
            () => undefined,
            () => {
              // Runs outside createRoot where Solid 2.0 sets getOwner() === null.
              void (async () => {
                const val = await chaos.gate(Promise.resolve("late-value"), "effect-callback-load");
                setData(val);
              })();
            }
          );
        });

        // Flush outside createRoot, matching real Solid 2.0 microtask auto-flush.
        flush();
        dispose();
        await chaos.settle();
        expect(data()).toBe("late-value");
      }
    );

    expect(report).toHaveChaosFinding("CHAOS_WRITE_AFTER_DISPOSE");
  });
});
