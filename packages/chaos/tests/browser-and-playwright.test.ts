import { createEffect, createRoot, createSignal, flush } from "@solidjs/signals";
import { bootChaosFromUrl, installChaosBridge } from "../src/browser.js";
import { captureChaosBrowser, type EvaluatingPage } from "../src/playwright.js";
import { CHAOS_AT_GLOBAL, CHAOS_BRIDGE_GLOBAL } from "../src/protocol.js";
import "../src/vitest.js";

/** In-process EvaluatingPage harness mirroring Playwright's page.evaluate. */
function createLocalPage(): EvaluatingPage {
  return {
    async evaluate(fn: any, arg?: any) {
      return await fn(arg);
    }
  };
}

describe("Phase 2: browser bridge & Playwright driver", () => {
  afterEach(() => {
    const g = globalThis as Record<string, any>;
    if (g[CHAOS_BRIDGE_GLOBAL]?.active()) {
      g[CHAOS_BRIDGE_GLOBAL].end();
    }
    delete g[CHAOS_BRIDGE_GLOBAL];
    delete g[CHAOS_AT_GLOBAL];
  });

  it("drives a browser session via captureChaosBrowser and reports findings + replay", async () => {
    installChaosBridge();
    const page = createLocalPage();

    const { report } = await captureChaosBrowser(
      page,
      async (_p, controls) => {
        let dispose!: () => void;
        let setId!: (v: number) => void;
        createRoot(d => {
          dispose = d;
          const [id, _setId] = createSignal(1);
          setId = _setId;
          const [, setData] = createSignal<string | undefined>(undefined, { name: "data" });

          createEffect(
            () => id(),
            val => {
              const bridge = (globalThis as Record<string, any>)[CHAOS_BRIDGE_GLOBAL];
              bridge.gate(Promise.resolve(`item-${val}`), `load-${val}`).then((v: string) => {
                setData(v);
              });
            }
          );
        });
        flush();
        setId(2);
        flush();

        const status = await controls.status();
        expect(status.active).toBe(true);
        expect(status.pendingCount).toBe(2);

        await controls.settle();
        dispose();
      },
      { profile: "lifo-async", overlay: false }
    );

    expect(report).toHaveChaosFinding("CHAOS_STALE_WRITE");
    expect(report.replay).toMatch(/^[0-9a-f]{8}:/);
  });

  it("tears down the browser session if the Playwright interaction throws", async () => {
    const bridge = installChaosBridge();
    const page = createLocalPage();

    await expect(
      captureChaosBrowser(
        page,
        async () => {
          throw new Error("boom");
        },
        { profile: "gentle", overlay: false }
      )
    ).rejects.toThrow("boom");

    expect(bridge.active()).toBe(false);
  });

  it("auto-boots from ?chaos=<profile> and ?chaos=<replay> URL params", () => {
    const target: Record<string, unknown> = {};
    expect(bootChaosFromUrl("", target)).toBeNull();

    const b1 = bootChaosFromUrl("?chaos=lifo-async&chaosOverlay=0", target);
    expect(b1).not.toBeNull();
    expect(b1!.status().profile).toBe("lifo-async");
    b1!.end();

    const b2 = bootChaosFromUrl("?chaos=1234abcd:1.0&chaosOverlay=0", target);
    expect(b2).not.toBeNull();
    expect(b2!.status().seed).toBe(0x1234abcd);
    b2!.end();
  });

  it("gates promises through __SOLID_CHAOS_AT__ when a session is active", async () => {
    const bridge = installChaosBridge();
    bridge.begin({ profile: "lifo-async", overlay: false });

    const at = (globalThis as Record<string, any>)[CHAOS_AT_GLOBAL];
    const order: string[] = [];

    const p1 = Promise.resolve(at(Promise.resolve("first"), "App.tsx:10")).then(v => order.push(v));
    const p2 = Promise.resolve(at(Promise.resolve("second"), "App.tsx:11")).then(v =>
      order.push(v)
    );

    await bridge.settle();
    await Promise.all([p1, p2]);
    bridge.end();

    expect(order).toEqual(["second", "first"]);
  });

  it("mounts overlay using native timers without polluting pending flights or leak counts", () => {
    const origDoc = globalThis.document;
    const fakeEl = () => ({
      isConnected: true,
      style: { cssText: "" },
      textContent: "",
      type: "",
      setAttribute() {},
      attachShadow() {
        return fakeEl();
      },
      append() {},
      appendChild() {},
      addEventListener() {},
      remove() {}
    });
    (globalThis as Record<string, unknown>).document = {
      body: fakeEl(),
      createElement: () => fakeEl()
    };

    try {
      const bridge = installChaosBridge();
      const status = bridge.begin({ profile: "lifo-async", overlay: true });
      expect(status.pendingCount).toBe(0);
      expect(status.leakCount).toBe(0);
      const payload = bridge.end();
      expect(payload.ok).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).document = origDoc;
    }
  });
});
