import {
  DEV,
  isDisposed,
  setWriteHook,
  signalName,
  type DiagnosticCode,
  type DiagnosticEvent
} from "@solidjs/signals";
import type { ChaosCode, ChaosFinding, Flight, ProfileConfig, Resource } from "./types.js";
import { captureSite } from "./stack.js";
import { encodeReplay } from "./prng.js";

export interface WriteRecord {
  readonly label: string;
  readonly site: string;
  readonly flight: Flight;
}

export interface OracleState {
  readonly staleWrites: WriteRecord[];
  readonly disposedWrites: WriteRecord[];
  livelock: { steps: number; maxSteps: number } | null;
}

export interface WriteHookHandle {
  notifyWrite(label?: string): void;
  restore(): void;
}

/**
 * Subscribe to Solid 2.0 signal writes (`setWriteHook`) and store writes
 * (`DEV.hooks.onStoreNodeUpdate`) to attribute every write made during a
 * flight release step to that exact flight.
 */
export function installWriteOracles(params: {
  getActiveFlight: () => Flight | null;
  config: ProfileConfig;
  state: OracleState;
}): WriteHookHandle {
  const { getActiveFlight, config, state } = params;

  const recordWrite = (label: string, skipFrames: number) => {
    const flight = getActiveFlight();
    if (!flight) return;

    const ownerDisposed = flight.owner !== null ? isDisposed(flight.owner) : flight.ownerDisposed;
    const superseded = flight.supersededBy !== null;
    if (!ownerDisposed && !superseded) return;

    const { site } = captureSite(skipFrames);
    const rec: WriteRecord = { label, site, flight };

    if (config.checkWriteAfterDispose && ownerDisposed) {
      state.disposedWrites.push(rec);
    }
    if (config.checkStaleWrites && superseded) {
      state.staleWrites.push(rec);
    }
  };

  setWriteHook((node?: object) => {
    const name = node ? signalName(node) : undefined;
    recordWrite(name ? `${name}()` : "signal write", 2);
  });

  const prevStoreHook = DEV?.hooks.onStoreNodeUpdate;
  if (DEV) {
    DEV.hooks.onStoreNodeUpdate = (stateObj, prop, value, prev) => {
      recordWrite(`store.${String(prop)}`, 2);
      prevStoreHook?.(stateObj, prop, value, prev);
    };
  }

  return {
    notifyWrite(label = "write") {
      recordWrite(label, 2);
    },
    restore() {
      setWriteHook(null);
      if (DEV) {
        DEV.hooks.onStoreNodeUpdate = prevStoreHook;
      }
    }
  };
}

/** Structural equality for JSON-serializable observations. */
export function observationsEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function collectRunFindings(params: {
  seed: number;
  choices: readonly number[];
  config: ProfileConfig;
  oracleState: OracleState;
  leaks: readonly Resource[];
  unsettledFlights: readonly Flight[];
  diagnostics: readonly DiagnosticEvent[];
  baselineDiagnostics: readonly DiagnosticEvent[] | null;
  observation: unknown;
  hasObservation: boolean;
  baselineObservation: unknown;
  hasBaselineObservation: boolean;
  injectedFaultCount: number;
  allowDiagnostics?: ReadonlyArray<DiagnosticCode>;
  failOn?: ReadonlyArray<ChaosCode | DiagnosticCode>;
}): ChaosFinding[] {
  const {
    seed,
    choices,
    config,
    oracleState,
    leaks,
    unsettledFlights,
    diagnostics,
    baselineDiagnostics,
    observation,
    hasObservation,
    baselineObservation,
    hasBaselineObservation,
    injectedFaultCount,
    allowDiagnostics,
    failOn
  } = params;

  const replay = encodeReplay(seed, choices);
  const findings: ChaosFinding[] = [];
  const allowedDiagSet = new Set<DiagnosticCode>(allowDiagnostics ?? []);

  // 1. Stale writes (A1)
  if (config.checkStaleWrites && oracleState.staleWrites.length > 0) {
    const first = oracleState.staleWrites[0]!;
    const sup = first.flight.supersededBy!;
    findings.push({
      code: "CHAOS_STALE_WRITE",
      seed,
      steps: [...choices],
      replay,
      message: [
        `Stale write "${first.label}" at ${first.site}`,
        `  flight: ${first.flight.label} (#${first.flight.id}, owner: ${first.flight.ownerPath}, site: ${first.flight.site})`,
        `  superseded by: ${sup.label} (#${sup.id})`
      ].join("\n"),
      details: {
        writeLabel: first.label,
        writeSite: first.site,
        flightId: first.flight.id,
        supersededById: sup.id,
        count: oracleState.staleWrites.length
      }
    });
  }

  // 2. Write after dispose (A2)
  if (config.checkWriteAfterDispose && oracleState.disposedWrites.length > 0) {
    const first = oracleState.disposedWrites[0]!;
    findings.push({
      code: "CHAOS_WRITE_AFTER_DISPOSE",
      seed,
      steps: [...choices],
      replay,
      message: [
        `Write after owner disposed: "${first.label}" at ${first.site}`,
        `  flight: ${first.flight.label} (#${first.flight.id}, owner: ${first.flight.ownerPath}, site: ${first.flight.site})`
      ].join("\n"),
      details: {
        writeLabel: first.label,
        writeSite: first.site,
        flightId: first.flight.id,
        ownerPath: first.flight.ownerPath,
        count: oracleState.disposedWrites.length
      }
    });
  }

  // 3. Convergence against FIFO baseline (A1 / A3 / A6 / A7)
  if (
    config.checkConvergence &&
    hasObservation &&
    hasBaselineObservation &&
    !observationsEqual(observation, baselineObservation)
  ) {
    findings.push({
      code: "CHAOS_DIVERGENCE",
      seed,
      steps: [...choices],
      replay,
      message: [
        `Settled observation diverged from FIFO baseline`,
        `  expected (FIFO): ${safeStringify(baselineObservation)}`,
        `  actual:          ${safeStringify(observation)}`
      ].join("\n"),
      details: {
        expected: baselineObservation,
        actual: observation
      }
    });
  }

  // 4. Resource leaks (A5)
  if (config.checkLeaks && leaks.length > 0) {
    const lines = leaks.map(
      r => `  - ${r.kind}: ${r.label} (owner: ${r.ownerPath}, site: ${r.site})`
    );
    findings.push({
      code: "CHAOS_LEAK",
      seed,
      steps: [...choices],
      replay,
      message: `${leaks.length} resource leak(s) still active at teardown:\n${lines.join("\n")}`,
      details: {
        leaks: leaks.map(r => ({
          kind: r.kind,
          label: r.label,
          ownerPath: r.ownerPath,
          site: r.site
        }))
      }
    });
  }

  // 5. Livelock (A4)
  if (oracleState.livelock) {
    findings.push({
      code: "CHAOS_LIVELOCK",
      seed,
      steps: [...choices],
      replay,
      message: `Schedule exceeded maxSteps budget (${oracleState.livelock.steps}/${oracleState.livelock.maxSteps}).`,
      details: oracleState.livelock
    });
  }

  // 6. Unsettled gated flights left dangling at teardown
  if (unsettledFlights.length > 0 && !oracleState.livelock) {
    const lines = unsettledFlights.map(
      f => `  - ${f.label} (#${f.id}, owner: ${f.ownerPath}, site: ${f.site})`
    );
    findings.push({
      code: "CHAOS_UNSETTLED_FLIGHTS",
      seed,
      steps: [...choices],
      replay,
      message: `${unsettledFlights.length} gated flight(s) remained unsettled at teardown:\n${lines.join("\n")}`,
      details: {
        flightIds: unsettledFlights.map(f => f.id)
      }
    });
  }

  // 7. Solid 2.0 diagnostics differential
  if (config.checkDiagnostics) {
    const baselineCounts = new Map<DiagnosticCode, number>();
    if (baselineDiagnostics) {
      for (const ev of baselineDiagnostics) {
        if (ev.severity === "info") continue;
        baselineCounts.set(ev.code, (baselineCounts.get(ev.code) ?? 0) + 1);
      }
    }

    const currentCounts = new Map<DiagnosticCode, number>();
    const firstEventByCode = new Map<DiagnosticCode, DiagnosticEvent>();
    for (const ev of diagnostics) {
      if (ev.severity === "info") continue;
      if (allowedDiagSet.has(ev.code)) continue;
      // On synthetic fault injection, OPTIMISTIC_REVERTED is expected behavior (F-11).
      if (ev.code === "OPTIMISTIC_REVERTED" && injectedFaultCount > 0) continue;
      currentCounts.set(ev.code, (currentCounts.get(ev.code) ?? 0) + 1);
      if (!firstEventByCode.has(ev.code)) firstEventByCode.set(ev.code, ev);
    }

    for (const [code, count] of currentCounts) {
      const baseCount = baselineCounts.get(code) ?? 0;
      if (count > baseCount) {
        const ev = firstEventByCode.get(code)!;
        findings.push({
          code,
          seed,
          steps: [...choices],
          replay,
          message: `Solid diagnostic ${code} (${ev.severity}): ${ev.message}`,
          details: {
            diagnostic: ev,
            baselineCount: baseCount,
            count
          }
        });
      }
    }
  }

  if (failOn && failOn.length > 0) {
    const filter = new Set<ChaosCode | DiagnosticCode>(failOn);
    return findings.filter(f => filter.has(f.code));
  }

  return findings;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function formatChaosReport(findings: readonly ChaosFinding[]): string {
  if (findings.length === 0) return "No @solidjs/chaos findings.";
  return findings
    .map(f => {
      const hex = (f.seed >>> 0).toString(16).padStart(8, "0");
      const shrunk =
        f.shrunkFrom !== undefined && f.shrunkFrom > f.steps.length
          ? ` (shrunk from ${f.shrunkFrom})`
          : "";
      return [
        `${f.code}  seed=0x${hex}  steps=[${f.steps.join(",")}]${shrunk}`,
        f.message,
        `  replay: withChaos({ replay: "${f.replay}" }, ...)`
      ].join("\n");
    })
    .join("\n\n");
}
