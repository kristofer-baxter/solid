import type { DiagnosticCode, DiagnosticEvent, Owner } from "@solidjs/signals";

export type Profile = "gentle" | "lifo-async" | "cleanup-stress" | "full-fuzz";

export type SchedulePolicy = "fifo" | "lifo" | "random" | "pct" | "starve" | "barrier";

export type FlightKind = "fetch" | "timer" | "interval" | "raf" | "promise";

export type ResourceKind = "timer" | "interval" | "raf" | "listener" | "fetch";

export type ChaosCode =
  | "CHAOS_STALE_WRITE"
  | "CHAOS_WRITE_AFTER_DISPOSE"
  | "CHAOS_DIVERGENCE"
  | "CHAOS_LEAK"
  | "CHAOS_LIVELOCK"
  | "CHAOS_UNSETTLED_FLIGHTS";

export interface ProfileConfig {
  /** Primary scheduling policy for releasing gated flights. */
  policy: SchedulePolicy;
  /** Number of priority change points when policy is "pct". */
  pctDepth: number;
  /** Minimum flights held before releasing in "barrier" policy. */
  barrierSize: number;
  /** Call-site substring to starve when policy is "starve". */
  starveSite?: string;
  /** Enable stale-write oracle (A1). */
  checkStaleWrites: boolean;
  /** Enable write-after-dispose oracle (A2). */
  checkWriteAfterDispose: boolean;
  /** Enable convergence check against FIFO baseline (A1/A3/A6/A7). */
  checkConvergence: boolean;
  /** Enable resource leak ledger at teardown/dispose (A5). */
  checkLeaks: boolean;
  /** Enable diagnostics differential against FIFO baseline. */
  checkDiagnostics: boolean;
  /** Inject synthetic rejections/aborts into flights (probability 0..1). */
  faultProbability: number;
  /** Maximum steps per run before reporting CHAOS_LIVELOCK. */
  maxSteps: number;
  /** Deterministically seed Math.random and Date.now during each run. */
  deterministicGlobals: boolean;
}

export interface Flight {
  readonly id: number;
  readonly kind: FlightKind;
  readonly label: string;
  readonly site: string;
  readonly owner: Owner | null;
  readonly ownerPath: string;
  readonly delayMs: number;
  readonly orderKey: string | undefined;
  readonly createdAtStep: number;
  readonly aborted: boolean;
  readonly ownerDisposed: boolean;
  readonly supersededBy: Flight | null;
}

export interface Resource {
  readonly id: number;
  readonly kind: ResourceKind;
  readonly label: string;
  readonly site: string;
  readonly owner: Owner | null;
  readonly ownerPath: string;
  readonly stack: string;
}

export interface ChaosFinding {
  readonly code: ChaosCode | DiagnosticCode;
  readonly message: string;
  readonly seed: number;
  readonly steps: readonly number[];
  readonly shrunkFrom?: number;
  readonly replay: string;
  readonly details?: Record<string, unknown>;
}

export interface ChaosReport {
  readonly ok: boolean;
  readonly profile: Profile | "custom";
  readonly seed: number;
  readonly runsExecuted: number;
  readonly findings: readonly ChaosFinding[];
  readonly baselineObservation?: unknown;
  readonly replay?: string;
  /** Human-readable diagnostic summary of all findings. */
  readonly summary: string;
}

export interface ChaosOptions {
  /** Base 32-bit seed (defaults to deterministic fixed seed for CI stability). */
  seed?: number;
  /** Number of perturbed schedules to execute (default: 1 for lifo-async/gentle, 8 for full-fuzz). */
  runs?: number;
  /** Exact replay token formatted as `<hex-seed>:<step.step.step>`. */
  replay?: string;
  /** Built-in profile name or partial override over lifo-async. */
  profile?: Profile | Partial<ProfileConfig>;
  /**
   * Observation projection for convergence comparison against the FIFO baseline.
   * Return any JSON-serializable value (e.g. `container.innerHTML` or state snapshot).
   */
  observe?: () => unknown;
  /**
   * Return a non-empty key to preserve FIFO ordering among flights sharing that key
   * (e.g., per-channel streams or intentionally arrival-ordered feeds).
   */
  ordered?: (flight: Flight) => string | undefined;
  /** Return true to pass a flight through ungated. */
  ignore?: (flight: Flight) => boolean;
  /** Allowlist of resource registration sites or labels exempted from CHAOS_LEAK. */
  allowLeak?: (resource: Resource) => boolean;
  /** Restrict failure reporting to specific ChaosCode / DiagnosticCode values. */
  failOn?: ReadonlyArray<ChaosCode | DiagnosticCode>;
  /** Diagnostic codes allowed even if they appear under perturbation. */
  allowDiagnostics?: ReadonlyArray<DiagnosticCode>;
  /** Whether to shrink a failing schedule toward FIFO (default: true). */
  shrink?: boolean;
  /** Base timestamp (ms) when deterministicGlobals is enabled. */
  baseTime?: number;
}

export interface Chaos {
  /** Release all currently gated flights to quiescence under the active policy. */
  settle(): Promise<void>;
  /** Release a single flight chosen by the active policy and flush to quiescence. */
  step(): Promise<Flight | undefined>;
  /** Wrap any external promise or async operation as a gated flight. */
  gate<T>(promise: PromiseLike<T>, label?: string): Promise<T>;
  /** Manually record a reactive write (fallback for Solid 1.x or custom stores). */
  notifyWrite(label?: string): void;
  /** Trigger cleanup-stress check on the current resource ledger. */
  checkLeaks(): readonly Resource[];
  /** Currently gated flights waiting to be released. */
  readonly pending: readonly Flight[];
  /** Live resources currently tracked in the ledger. */
  readonly ledger: readonly Resource[];
  /** Diagnostics captured so far in this run. */
  readonly diagnostics: readonly DiagnosticEvent[];
  /** The flight currently being released, if inside a step. */
  readonly activeFlight: Flight | null;
}

export interface ReplaySpec {
  readonly seed: number;
  readonly choices: readonly number[];
}
