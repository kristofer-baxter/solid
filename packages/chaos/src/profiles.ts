import type { Profile, ProfileConfig } from "./types.js";

/**
 * Built-in chaos profiles.
 *
 * Every perturbation in these profiles respects Solid 2.0's standing rules
 * (F-1..F-12, D-1..D-42): we only reorder independent external async flights,
 * dispose/remount at step boundaries (F-3, D-9), and check oracles after flush
 * quiescence (F-10). We never perturb inside a synchronous flush or break
 * causal order within a single stream/async chain.
 */
export const PROFILES: Record<Profile, ProfileConfig> = {
  gentle: {
    policy: "fifo",
    pctDepth: 2,
    barrierSize: 2,
    checkStaleWrites: true,
    checkWriteAfterDispose: true,
    checkConvergence: false,
    checkLeaks: true,
    checkDiagnostics: true,
    faultProbability: 0,
    maxSteps: 500,
    deterministicGlobals: true
  },
  "lifo-async": {
    policy: "lifo",
    pctDepth: 2,
    barrierSize: 2,
    checkStaleWrites: true,
    checkWriteAfterDispose: true,
    checkConvergence: true,
    checkLeaks: true,
    checkDiagnostics: true,
    faultProbability: 0,
    maxSteps: 500,
    deterministicGlobals: true
  },
  "cleanup-stress": {
    policy: "lifo",
    pctDepth: 2,
    barrierSize: 2,
    checkStaleWrites: true,
    checkWriteAfterDispose: true,
    checkConvergence: false,
    checkLeaks: true,
    checkDiagnostics: true,
    faultProbability: 0,
    maxSteps: 500,
    deterministicGlobals: true
  },
  "full-fuzz": {
    policy: "pct",
    pctDepth: 3,
    barrierSize: 3,
    checkStaleWrites: true,
    checkWriteAfterDispose: true,
    checkConvergence: true,
    checkLeaks: true,
    checkDiagnostics: true,
    faultProbability: 0,
    maxSteps: 500,
    deterministicGlobals: true
  }
};

export function resolveProfile(profile: Profile | Partial<ProfileConfig> | undefined): {
  name: Profile | "custom";
  config: ProfileConfig;
  defaultRuns: number;
} {
  if (!profile) {
    return { name: "lifo-async", config: { ...PROFILES["lifo-async"] }, defaultRuns: 1 };
  }
  if (typeof profile === "string") {
    const base = PROFILES[profile];
    const defaultRuns = profile === "full-fuzz" ? 8 : 1;
    return { name: profile, config: { ...base }, defaultRuns };
  }
  return {
    name: "custom",
    config: { ...PROFILES["lifo-async"], ...profile },
    defaultRuns: profile.policy === "random" || profile.policy === "pct" ? 8 : 1
  };
}
