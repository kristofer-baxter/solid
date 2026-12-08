import { OBSERVE, resetErrorHalt, type DiagnosticEvent } from "@solidjs/signals";
import {
  CHAOS_AT_GLOBAL,
  CHAOS_BRIDGE_GLOBAL,
  type ChaosBridgeBeginOptions,
  type ChaosBridgePayload,
  type ChaosBridgeStatus
} from "./protocol.js";
import type { ChaosFinding, Profile, ProfileConfig } from "./types.js";
import { decodeReplay, encodeReplay, Prng } from "./prng.js";
import { resolveProfile } from "./profiles.js";
import { ResourceLedger } from "./ledger.js";
import { ChaosScheduler, createNativeMacrotaskYield } from "./scheduler.js";
import { installEnvironmentPatches, type EnvPatchHandle } from "./env.js";
import { installEffectOwnerTracker, type EffectOwnerTracker } from "./effectOwner.js";
import {
  collectRunFindings,
  formatChaosReport,
  installWriteOracles,
  type OracleState,
  type WriteHookHandle
} from "./oracles.js";

const DEFAULT_BROWSER_SEED = 0x5011d200;
const DEFAULT_BASE_TIME = 1_700_000_000_000;

export interface ChaosBridge {
  begin(options?: ChaosBridgeBeginOptions): ChaosBridgeStatus;
  step(): Promise<{ released: string | null; status: ChaosBridgeStatus }>;
  settle(): Promise<ChaosBridgeStatus>;
  status(): ChaosBridgeStatus;
  active(): boolean;
  gate<T>(promise: PromiseLike<T>, label?: string): Promise<T>;
  end(): ChaosBridgePayload;
}

interface ActiveSession {
  profileName: Profile | "custom";
  config: ProfileConfig;
  seed: number;
  scheduler: ChaosScheduler;
  ledger: ResourceLedger;
  effectOwners: EffectOwnerTracker;
  env: EnvPatchHandle;
  writeOracles: WriteHookHandle;
  oracleState: OracleState;
  diagCapture: ReturnType<NonNullable<typeof OBSERVE>["diagnostics"]["capture"]> | undefined;
  overlayDispose?: () => void;
}

function toSerializable<T>(value: T): T {
  const ancestors: object[] = [];
  return JSON.parse(
    JSON.stringify(value, function (this: object, _key, entry) {
      if (typeof entry === "function" || typeof entry === "symbol") return undefined;
      if (typeof entry === "bigint") return String(entry);
      if (typeof entry === "object" && entry !== null) {
        while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
        if (ancestors.includes(entry)) return undefined;
        ancestors.push(entry);
      }
      return entry;
    })
  );
}

export interface OverlayTimers {
  setInterval: typeof globalThis.setInterval;
  clearInterval: typeof globalThis.clearInterval;
}

/**
 * Mount a compact Shadow-DOM HUD overlay in the browser for interactive
 * dogfooding (profile, replay token, pending flights, leaks, Step / Settle).
 */
export function mountChaosOverlay(bridge: ChaosBridge, timers?: OverlayTimers): () => void {
  if (typeof document === "undefined" || !document.body) {
    return () => {};
  }

  const nativeSetInterval = timers?.setInterval ?? globalThis.setInterval.bind(globalThis);
  const nativeClearInterval = timers?.clearInterval ?? globalThis.clearInterval.bind(globalThis);

  const host = document.createElement("div");
  host.setAttribute("data-solid-chaos-overlay", "");
  host.style.cssText =
    "position:fixed;bottom:12px;right:12px;z-index:2147483647;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;";
  const shadow = host.attachShadow({ mode: "open" });

  const box = document.createElement("div");
  box.style.cssText =
    "background:#111827;color:#f9fafb;border:1px solid #374151;border-radius:8px;padding:10px 12px;font-size:12px;box-shadow:0 8px 24px rgba(0,0,0,0.35);min-width:240px;";

  const header = document.createElement("div");
  header.style.cssText =
    "font-weight:700;margin-bottom:6px;display:flex;justify-content:space-between;";
  header.textContent = "Solid Chaos";

  const stats = document.createElement("div");
  stats.style.cssText = "line-height:1.5;color:#d1d5db;margin-bottom:8px;white-space:pre;";

  const actions = document.createElement("div");
  actions.style.cssText = "display:flex;gap:6px;";

  const mkBtn = (label: string, onClick: () => void) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.style.cssText =
      "background:#1f2937;color:#f9fafb;border:1px solid #4b5563;border-radius:4px;padding:3px 8px;cursor:pointer;font:inherit;";
    btn.addEventListener("click", onClick);
    return btn;
  };

  const refresh = () => {
    const s = bridge.status();
    stats.textContent =
      `profile: ${s.profile ?? "idle"}\n` +
      `replay:  ${s.replay}\n` +
      `pending: ${s.pendingCount} | leaks: ${s.leakCount} | findings: ${s.findingCount}`;
  };

  actions.append(
    mkBtn("Step", () => {
      void bridge.step().then(refresh);
    }),
    mkBtn("Settle", () => {
      void bridge.settle().then(refresh);
    }),
    mkBtn("Copy Replay", () => {
      const token = bridge.status().replay;
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        void navigator.clipboard.writeText(token);
      }
    })
  );

  box.append(header, stats, actions);
  shadow.append(box);
  document.body.appendChild(host);
  refresh();

  // Refresh periodically using the native timer captured before patching so the
  // overlay never registers itself into the chaos scheduler or leak ledger.
  const poll = () => {
    if (!host.isConnected) return;
    refresh();
  };
  const intervalId = nativeSetInterval(poll, 500);

  return () => {
    nativeClearInterval(intervalId);
    host.remove();
  };
}

/**
 * Install the in-page `@solidjs/chaos` bridge on `globalThis.__SOLID_CHAOS__`
 * and register `globalThis.__SOLID_CHAOS_AT__` for the optional Vite await-point
 * transform.
 */
export function installChaosBridge(
  target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>
): ChaosBridge {
  let session: ActiveSession | null = null;

  const getStatus = (): ChaosBridgeStatus => {
    if (!session) {
      return {
        active: false,
        profile: null,
        seed: 0,
        replay: "",
        steps: 0,
        pendingCount: 0,
        leakCount: 0,
        findingCount: 0,
        pendingLabels: []
      };
    }
    const pending = session.scheduler.pending;
    const leaks = session.ledger.snapshot();
    const findingCount =
      session.oracleState.staleWrites.length +
      session.oracleState.disposedWrites.length +
      (session.oracleState.livelock ? 1 : 0);
    return {
      active: true,
      profile: session.profileName,
      seed: session.seed,
      replay: encodeReplay(session.seed, session.scheduler.choices),
      steps: session.scheduler.steps,
      pendingCount: pending.length,
      leakCount: leaks.length,
      findingCount,
      pendingLabels: pending.map(f => f.label)
    };
  };

  const bridge: ChaosBridge = {
    begin(options = {}) {
      if (session) {
        throw new Error("@solidjs/chaos bridge session already active; call end() first.");
      }

      const { name: profileName, config } = resolveProfile(options.profile);
      const replaySpec = options.replay ? decodeReplay(options.replay) : undefined;
      const seed = (replaySpec?.seed ?? options.seed ?? DEFAULT_BROWSER_SEED) >>> 0;
      const prng = new Prng(seed);
      const yieldMacrotask = createNativeMacrotaskYield();
      const ledger = new ResourceLedger();
      const oracleState: OracleState = {
        staleWrites: [],
        disposedWrites: [],
        livelock: null
      };

      const scheduler = new ChaosScheduler(
        config,
        prng,
        yieldMacrotask,
        undefined,
        replaySpec?.choices,
        {
          onLivelock(steps, maxSteps) {
            oracleState.livelock = { steps, maxSteps };
          }
        }
      );

      const nativeTimers: OverlayTimers = {
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis)
      };

      const effectOwners = installEffectOwnerTracker();

      const env = installEnvironmentPatches({
        scheduler,
        ledger,
        prng,
        config,
        baseTime: options.baseTime ?? DEFAULT_BASE_TIME,
        getEffectiveOwner: effectOwners.getEffectiveOwner
      });

      const writeOracles = installWriteOracles({
        getActiveFlight: () => scheduler.activeFlight,
        config,
        state: oracleState
      });

      const diagCapture = OBSERVE?.diagnostics.capture();

      session = {
        profileName,
        config,
        seed,
        scheduler,
        ledger,
        effectOwners,
        env,
        writeOracles,
        oracleState,
        diagCapture
      };

      if (options.overlay) {
        session.overlayDispose = mountChaosOverlay(bridge, nativeTimers);
      }

      return getStatus();
    },

    async step() {
      if (!session) return { released: null, status: getStatus() };
      const flight = await session.scheduler.step();
      return { released: flight ? flight.label : null, status: getStatus() };
    },

    async settle() {
      if (!session) return getStatus();
      await session.scheduler.settle();
      return getStatus();
    },

    status: getStatus,

    active() {
      return session !== null;
    },

    gate<T>(promise: PromiseLike<T>, label?: string): Promise<T> {
      if (!session) return Promise.resolve(promise);
      return session.env.gate(promise, label);
    },

    end(): ChaosBridgePayload {
      if (!session) {
        throw new Error("@solidjs/chaos bridge has no active session; call begin() first.");
      }
      const s = session;
      session = null;

      let diagnostics: DiagnosticEvent[] = [];
      try {
        diagnostics = s.diagCapture ? s.diagCapture.stop() : [];
      } finally {
        s.overlayDispose?.();
        s.writeOracles.restore();
        s.env.restore();
        s.effectOwners.restore();
        if (diagnostics.some(d => d.code === "REACTIVITY_HALTED")) {
          resetErrorHalt();
        }
      }

      const leaks = s.ledger.snapshot();
      const unsettled = s.scheduler.pending;
      const findings: ChaosFinding[] = collectRunFindings({
        seed: s.seed,
        choices: s.scheduler.choices,
        config: s.config,
        oracleState: s.oracleState,
        leaks,
        unsettledFlights: unsettled,
        diagnostics,
        baselineDiagnostics: null,
        observation: undefined,
        hasObservation: false,
        baselineObservation: undefined,
        hasBaselineObservation: false,
        injectedFaultCount: s.scheduler.injectedFaultCount
      });

      return toSerializable<ChaosBridgePayload>({
        ok: findings.length === 0,
        profile: s.profileName,
        seed: s.seed,
        replay: encodeReplay(s.seed, s.scheduler.choices),
        steps: s.scheduler.steps,
        findings,
        summary: formatChaosReport(findings)
      });
    }
  };

  target[CHAOS_BRIDGE_GLOBAL] = bridge;
  target[CHAOS_AT_GLOBAL] = <T>(value: T, location?: string): T | Promise<Awaited<T>> => {
    if (!session) return value;
    if (
      value !== null &&
      (typeof value === "object" || typeof value === "function") &&
      typeof (value as { then?: unknown }).then === "function"
    ) {
      return session.env.gate(
        value as unknown as PromiseLike<Awaited<T>>,
        `await ${location ?? "expr"}`
      );
    }
    return value;
  };

  return bridge;
}

/**
 * Auto-boot the browser chaos bridge from `?chaos=<profile|replay>` in the URL.
 * Returns the bridge if installed, or `null` when `?chaos` is absent.
 */
export function bootChaosFromUrl(
  search: string = typeof location !== "undefined" ? location.search : "",
  target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>
): ChaosBridge | null {
  const params = new URLSearchParams(search);
  const raw = params.get("chaos");
  if (!raw) return null;

  const bridge = installChaosBridge(target);
  const overlay = params.get("chaosOverlay") !== "0";

  if (raw.includes(":")) {
    bridge.begin({ replay: raw, overlay });
  } else if (
    raw === "gentle" ||
    raw === "lifo-async" ||
    raw === "cleanup-stress" ||
    raw === "full-fuzz"
  ) {
    bridge.begin({ profile: raw, overlay });
  } else {
    bridge.begin({ profile: "lifo-async", overlay });
  }

  return bridge;
}
