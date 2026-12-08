/**
 * Node-side driver for the in-page `@solidjs/chaos/browser` bridge.
 *
 * Playwright is typed structurally (`EvaluatingPage`) so it never becomes a
 * runtime dependency. Mirrors `@solidjs/diagnostics/playwright`.
 *
 * NOTE: only type-level imports from `@solidjs/signals` are allowed here.
 */
import type { ChaosBridgeBeginOptions, ChaosBridgePayload, ChaosBridgeStatus } from "./protocol.js";
import type { ChaosReport } from "./types.js";

/** Structural subset of Playwright's `Page` that the adapter needs. */
export interface EvaluatingPage {
  evaluate<R, Arg>(pageFunction: (arg: Arg) => R, arg: Arg): Promise<R>;
  evaluate<R>(pageFunction: () => R): Promise<R>;
}

export interface ChaosPageControls {
  step(): Promise<{ released: string | null; status: ChaosBridgeStatus }>;
  settle(): Promise<ChaosBridgeStatus>;
  status(): Promise<ChaosBridgeStatus>;
}

export interface ChaosBrowserResult<T> {
  result: T;
  report: ChaosReport;
}

/**
 * Run a scripted browser interaction under `@solidjs/chaos` via the in-page
 * `__SOLID_CHAOS__` bridge, automatically settling and tearing down the
 * session and returning a standard `ChaosReport` with its replay token.
 */
export async function captureChaosBrowser<T>(
  page: EvaluatingPage,
  interact: (page: EvaluatingPage, controls: ChaosPageControls) => T | Promise<T>,
  options: ChaosBridgeBeginOptions = {}
): Promise<ChaosBrowserResult<T>> {
  await page.evaluate(beginOptions => {
    const bridge = (globalThis as Record<string, any>)["__SOLID_CHAOS__"];
    if (!bridge) {
      throw new Error(
        '@solidjs/chaos bridge not found in the page. Import "@solidjs/chaos/browser" ' +
          "from your dev entry and call installChaosBridge(), or enable solidChaosPlugin()."
      );
    }
    bridge.begin(beginOptions);
  }, options);

  const controls: ChaosPageControls = {
    step: () =>
      page.evaluate(() => {
        const bridge = (globalThis as Record<string, any>)["__SOLID_CHAOS__"];
        return bridge.step();
      }),
    settle: () =>
      page.evaluate(() => {
        const bridge = (globalThis as Record<string, any>)["__SOLID_CHAOS__"];
        return bridge.settle();
      }),
    status: () =>
      page.evaluate(() => {
        const bridge = (globalThis as Record<string, any>)["__SOLID_CHAOS__"];
        return bridge.status();
      })
  };

  let result: T;
  try {
    result = await interact(page, controls);
    await controls.settle();
  } catch (error) {
    await page
      .evaluate(() => {
        const bridge = (globalThis as Record<string, any>)["__SOLID_CHAOS__"];
        if (bridge?.active()) bridge.end();
      })
      .catch(() => {});
    throw error;
  }

  const payload = await page.evaluate(() => {
    const bridge = (globalThis as Record<string, any>)["__SOLID_CHAOS__"];
    return bridge.end() as ChaosBridgePayload;
  });

  const report: ChaosReport = {
    ok: payload.ok,
    profile: payload.profile,
    seed: payload.seed,
    runsExecuted: 1,
    findings: payload.findings,
    replay: payload.replay,
    summary: payload.summary
  };

  return { result, report };
}
