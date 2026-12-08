import { OBSERVE, resetErrorHalt, type DiagnosticEvent } from "@solidjs/signals";
import type { Chaos, ChaosFinding, ChaosOptions, ChaosReport, ProfileConfig } from "./types.js";
import { decodeReplay, encodeReplay, Prng } from "./prng.js";
import { resolveProfile } from "./profiles.js";
import { ResourceLedger } from "./ledger.js";
import { ChaosScheduler, createNativeMacrotaskYield } from "./scheduler.js";
import { installEnvironmentPatches } from "./env.js";
import { installEffectOwnerTracker } from "./effectOwner.js";
import {
  collectRunFindings,
  formatChaosReport,
  installWriteOracles,
  type OracleState
} from "./oracles.js";

const DEFAULT_SEED = 0x5011d200;
const DEFAULT_BASE_TIME = 1_700_000_000_000;
const MAX_SHRINK_ATTEMPTS = 20;

interface SingleRunResult {
  readonly seed: number;
  readonly choices: readonly number[];
  readonly findings: readonly ChaosFinding[];
  readonly observation: unknown;
  readonly hasObservation: boolean;
  readonly diagnostics: readonly DiagnosticEvent[];
}

async function executeRun(params: {
  seed: number;
  randomSeed: number;
  config: ProfileConfig;
  options: ChaosOptions;
  body: (chaos: Chaos) => void | Promise<void>;
  baselineObservation: unknown;
  hasBaselineObservation: boolean;
  baselineDiagnostics: readonly DiagnosticEvent[] | null;
  replayChoices?: readonly number[];
  isBaseline?: boolean;
}): Promise<SingleRunResult> {
  const {
    seed,
    randomSeed,
    config,
    options,
    body,
    baselineObservation,
    hasBaselineObservation,
    baselineDiagnostics,
    replayChoices,
    isBaseline
  } = params;

  const schedulerPrng = new Prng(seed);
  // Dedicated PRNG for Math.random() seeded identically across baseline and
  // perturbed runs so scheduler PRNG draws never cause false CHAOS_DIVERGENCE.
  const envPrng = new Prng(randomSeed);
  const yieldMacrotask = createNativeMacrotaskYield();
  const ledger = new ResourceLedger();
  const oracleState: OracleState = {
    staleWrites: [],
    disposedWrites: [],
    livelock: null
  };

  const scheduler = new ChaosScheduler(
    config,
    schedulerPrng,
    yieldMacrotask,
    options.ordered,
    replayChoices,
    {
      onLivelock(steps, maxSteps) {
        oracleState.livelock = { steps, maxSteps };
      }
    }
  );

  const effectOwners = installEffectOwnerTracker();

  const env = installEnvironmentPatches({
    scheduler,
    ledger,
    prng: envPrng,
    config,
    ignore: options.ignore,
    baseTime: options.baseTime ?? DEFAULT_BASE_TIME,
    getEffectiveOwner: effectOwners.getEffectiveOwner
  });

  const writeOracles = installWriteOracles({
    getActiveFlight: () => scheduler.activeFlight,
    config,
    state: oracleState
  });

  const diagCapture = OBSERVE?.diagnostics.capture();
  let diagnostics: DiagnosticEvent[] = [];
  let observation: unknown = undefined;
  let hasObservation = false;

  const chaos: Chaos = {
    settle: () => scheduler.settle(),
    step: () => scheduler.step(),
    gate: <T>(p: PromiseLike<T>, label?: string) => env.gate(p, label),
    notifyWrite: (label?: string) => writeOracles.notifyWrite(label),
    checkLeaks: () => ledger.snapshot(options.allowLeak),
    get pending() {
      return scheduler.pending;
    },
    get ledger() {
      return ledger.snapshot(options.allowLeak);
    },
    get diagnostics() {
      return diagCapture ? [...diagCapture.events] : [];
    },
    get activeFlight() {
      return scheduler.activeFlight;
    }
  };

  try {
    await body(chaos);
    await scheduler.settle();
    if (options.observe) {
      observation = options.observe();
      hasObservation = true;
    }
  } finally {
    diagnostics = diagCapture ? diagCapture.stop() : [];
    writeOracles.restore();
    env.restore();
    effectOwners.restore();
    if (diagnostics.some(d => d.code === "REACTIVITY_HALTED")) {
      resetErrorHalt();
    }
  }

  const leaks = ledger.snapshot(options.allowLeak);
  const unsettledFlights = scheduler.pending;

  const findings = isBaseline
    ? []
    : collectRunFindings({
        seed,
        choices: scheduler.choices,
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
        injectedFaultCount: scheduler.injectedFaultCount,
        allowDiagnostics: options.allowDiagnostics,
        failOn: options.failOn
      });

  return {
    seed,
    choices: [...scheduler.choices],
    findings,
    observation,
    hasObservation,
    diagnostics
  };
}

/**
 * Delta-debug a failing schedule toward FIFO (`0` choices) so failure reports
 * present the smallest, simplest interleaving that still reproduces the bug.
 */
async function shrinkFailingSchedule(params: {
  initial: SingleRunResult;
  randomSeed: number;
  config: ProfileConfig;
  options: ChaosOptions;
  body: (chaos: Chaos) => void | Promise<void>;
  baselineObservation: unknown;
  hasBaselineObservation: boolean;
  baselineDiagnostics: readonly DiagnosticEvent[] | null;
}): Promise<SingleRunResult> {
  const {
    initial,
    randomSeed,
    config,
    options,
    body,
    baselineObservation,
    hasBaselineObservation,
    baselineDiagnostics
  } = params;

  const targetCodes = [...new Set(initial.findings.map(f => f.code))];
  if (targetCodes.length === 0 || initial.choices.every(c => c === 0)) {
    return initial;
  }

  let best = initial;
  let bestChoices = [...initial.choices];
  let attempts = 0;

  // Greedily zero out non-zero choices from left to right (moving toward FIFO)
  // while preserving the full set of finding codes reproduced by the initial run.
  for (let i = 0; i < bestChoices.length && attempts < MAX_SHRINK_ATTEMPTS; i++) {
    if (bestChoices[i] === 0) continue;
    const candidate = [...bestChoices];
    candidate[i] = 0;
    attempts++;

    const res = await executeRun({
      seed: initial.seed,
      randomSeed,
      config,
      options,
      body,
      baselineObservation,
      hasBaselineObservation,
      baselineDiagnostics,
      replayChoices: candidate
    });

    if (targetCodes.every(code => res.findings.some(f => f.code === code))) {
      best = res;
      bestChoices = [...res.choices];
    }
  }

  // Annotate shrunk findings with original step count if we reduced non-zero perturbations.
  const origNonZero = initial.choices.filter(c => c !== 0).length;
  const bestNonZero = best.choices.filter(c => c !== 0).length;
  if (bestNonZero < origNonZero) {
    const replay = encodeReplay(best.seed, best.choices);
    return {
      ...best,
      findings: best.findings.map(f => ({
        ...f,
        replay,
        shrunkFrom: initial.choices.length
      }))
    };
  }

  return best;
}

/**
 * Run a scenario under deterministic adversarial async scheduling and Solid
 * reactive invariant oracles.
 */
export async function withChaos(
  options: ChaosOptions,
  body: (chaos: Chaos) => void | Promise<void>
): Promise<ChaosReport> {
  const { name: profileName, config, defaultRuns } = resolveProfile(options.profile);
  const shouldShrink = options.shrink !== false;

  // Exact replay mode: run baseline (if needed for convergence/diagnostics), then exact replay.
  if (options.replay) {
    const spec = decodeReplay(options.replay);
    const randomSeed = (options.seed ?? spec.seed) >>> 0;
    const baseline =
      config.checkConvergence || config.checkDiagnostics
        ? await executeRun({
            seed: spec.seed,
            randomSeed,
            config: { ...config, policy: "fifo", faultProbability: 0 },
            options,
            body,
            baselineObservation: undefined,
            hasBaselineObservation: false,
            baselineDiagnostics: null,
            isBaseline: true
          })
        : null;

    const run = await executeRun({
      seed: spec.seed,
      randomSeed,
      config,
      options,
      body,
      baselineObservation: baseline?.observation,
      hasBaselineObservation: baseline?.hasObservation ?? false,
      baselineDiagnostics: baseline?.diagnostics ?? null,
      replayChoices: spec.choices
    });

    const summary = formatChaosReport(run.findings);
    return {
      ok: run.findings.length === 0,
      profile: profileName,
      seed: spec.seed,
      runsExecuted: 1,
      findings: run.findings,
      baselineObservation: baseline?.observation,
      replay: encodeReplay(run.seed, run.choices),
      summary
    };
  }

  const baseSeed = (options.seed ?? DEFAULT_SEED) >>> 0;
  const rootPrng = new Prng(baseSeed);
  const runs = Math.max(1, options.runs ?? defaultRuns);

  // 1. FIFO baseline (for convergence + diagnostics differential).
  // Skip when the run itself is already unperturbed FIFO.
  const isAlreadyFifo = config.policy === "fifo" && config.faultProbability === 0;
  const needsBaseline = !isAlreadyFifo && (config.checkConvergence || config.checkDiagnostics);
  const baseline = needsBaseline
    ? await executeRun({
        seed: baseSeed,
        randomSeed: baseSeed,
        config: { ...config, policy: "fifo", faultProbability: 0 },
        options,
        body,
        baselineObservation: undefined,
        hasBaselineObservation: false,
        baselineDiagnostics: null,
        isBaseline: true
      })
    : null;

  // 2. Perturbed schedule runs
  let runsExecuted = 0;
  for (let i = 0; i < runs; i++) {
    const runSeed = i === 0 ? baseSeed : rootPrng.derive(i);
    runsExecuted++;

    const run = await executeRun({
      seed: runSeed,
      randomSeed: baseSeed,
      config,
      options,
      body,
      baselineObservation: baseline?.observation,
      hasBaselineObservation: baseline?.hasObservation ?? false,
      baselineDiagnostics: baseline?.diagnostics ?? null
    });

    if (run.findings.length > 0) {
      const finalRun = shouldShrink
        ? await shrinkFailingSchedule({
            initial: run,
            randomSeed: baseSeed,
            config,
            options,
            body,
            baselineObservation: baseline?.observation,
            hasBaselineObservation: baseline?.hasObservation ?? false,
            baselineDiagnostics: baseline?.diagnostics ?? null
          })
        : run;

      return {
        ok: false,
        profile: profileName,
        seed: finalRun.seed,
        runsExecuted,
        findings: finalRun.findings,
        baselineObservation: baseline?.observation,
        replay: encodeReplay(finalRun.seed, finalRun.choices),
        summary: formatChaosReport(finalRun.findings)
      };
    }
  }

  return {
    ok: true,
    profile: profileName,
    seed: baseSeed,
    runsExecuted,
    findings: [],
    baselineObservation: baseline?.observation,
    summary: formatChaosReport([])
  };
}
