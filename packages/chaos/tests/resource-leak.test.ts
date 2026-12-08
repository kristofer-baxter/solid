import { createEffect, createRoot, flush, onCleanup } from "@solidjs/signals";
import { withChaos } from "../src/index.js";
import "../src/vitest.js";

describe("A5: resource leak ledger", () => {
  it("catches leaked setInterval when onCleanup is missing", async () => {
    const report = await withChaos(
      {
        profile: "gentle"
      },
      async chaos => {
        let dispose!: () => void;
        createRoot(d => {
          dispose = d;
          createEffect(
            () => undefined,
            () => {
              // Leaked interval: never cleared in onCleanup
              setInterval(() => {}, 1000);
            }
          );
          flush();
        });

        await chaos.settle();
        dispose();
      }
    );

    expect(report).toHaveChaosFinding("CHAOS_LEAK");
    expect(report.summary).toContain("interval");
  });

  it("passes when setInterval is cleared in onCleanup", async () => {
    const report = await withChaos(
      {
        profile: "gentle"
      },
      async chaos => {
        let dispose!: () => void;
        createRoot(d => {
          dispose = d;
          createEffect(
            () => undefined,
            () => {
              const id = setInterval(() => {}, 1000);
              onCleanup(() => clearInterval(id));
            }
          );
          flush();
        });

        await chaos.settle();
        dispose();
      }
    );

    expect(report).toHaveNoChaosFindings();
  });

  it("catches leaked EventTarget listener and passes when removed in onCleanup", async () => {
    const target = new EventTarget();

    const leaky = await withChaos(
      {
        profile: "gentle"
      },
      async chaos => {
        let dispose!: () => void;
        createRoot(d => {
          dispose = d;
          createEffect(
            () => undefined,
            () => {
              const handler = () => {};
              target.addEventListener("ping", handler);
            }
          );
          flush();
        });
        await chaos.settle();
        dispose();
      }
    );

    expect(leaky).toHaveChaosFinding("CHAOS_LEAK");
    expect(leaky.summary).toContain('addEventListener("ping")');

    const clean = await withChaos(
      {
        profile: "gentle"
      },
      async chaos => {
        let dispose!: () => void;
        createRoot(d => {
          dispose = d;
          createEffect(
            () => undefined,
            () => {
              const handler = () => {};
              target.addEventListener("ping", handler);
              onCleanup(() => target.removeEventListener("ping", handler));
            }
          );
          flush();
        });
        await chaos.settle();
        dispose();
      }
    );

    expect(clean).toHaveNoChaosFindings();
  });

  it("supports allowLeak for deliberate app-lifetime resources", async () => {
    const target = new EventTarget();
    const handler = () => {};

    const report = await withChaos(
      {
        profile: "gentle",
        allowLeak: res => res.label === 'addEventListener("global-bus")'
      },
      async chaos => {
        let dispose!: () => void;
        createRoot(d => {
          dispose = d;
          target.addEventListener("global-bus", handler);
        });
        await chaos.settle();
        dispose();
      }
    );

    expect(report).toHaveNoChaosFindings();
    target.removeEventListener("global-bus", handler);
  });

  it("catches leaked EventTarget listener registered in createEffect callback flushed outside createRoot", async () => {
    const target = new EventTarget();
    let leakedHandler: (() => void) | undefined;

    const report = await withChaos(
      {
        profile: "gentle"
      },
      async chaos => {
        let dispose!: () => void;
        createRoot(d => {
          dispose = d;
          createEffect(
            () => undefined,
            () => {
              leakedHandler = () => {};
              target.addEventListener("effect-ping", leakedHandler);
            }
          );
        });
        // Flush outside createRoot where getOwner() === null.
        flush();
        await chaos.settle();
        dispose();
      }
    );

    expect(report).toHaveChaosFinding("CHAOS_LEAK");
    expect(report.summary).toContain('addEventListener("effect-ping")');
    if (leakedHandler) target.removeEventListener("effect-ping", leakedHandler);
  });
});
