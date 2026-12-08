import type { ReplaySpec } from "./types.js";

/**
 * Deterministic 32-bit Mulberry32 PRNG.
 * Seeded per run so schedules, faults, and deterministic globals replay identically.
 */
export class Prng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform integer in [0, maxExclusive). */
  int(maxExclusive: number): number {
    if (maxExclusive <= 1) return 0;
    return Math.floor(this.next() * maxExclusive);
  }

  /** Derive a deterministic child seed for run index `i`. */
  derive(index: number): number {
    let h = (this.state ^ Math.imul(index + 1, 0x9e3779b9)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
  }
}

export function encodeReplay(seed: number, choices: readonly number[]): string {
  const hex = (seed >>> 0).toString(16).padStart(8, "0");
  return `${hex}:${choices.join(".")}`;
}

export function decodeReplay(token: string): ReplaySpec {
  const colon = token.indexOf(":");
  if (colon === -1) {
    throw new Error(
      `Invalid @solidjs/chaos replay token "${token}" (expected "<hex-seed>:<steps>").`
    );
  }
  const seedHex = token.slice(0, colon);
  const stepsPart = token.slice(colon + 1);
  const seed = Number.parseInt(seedHex, 16);
  if (!Number.isFinite(seed) || !/^[0-9a-fA-F]+$/.test(seedHex)) {
    throw new Error(`Invalid seed in @solidjs/chaos replay token "${token}".`);
  }
  const choices =
    stepsPart.length === 0
      ? []
      : stepsPart.split(".").map(part => {
          const n = Number.parseInt(part, 10);
          if (!Number.isInteger(n) || n < 0) {
            throw new Error(
              `Invalid step index "${part}" in @solidjs/chaos replay token "${token}".`
            );
          }
          return n;
        });
  return { seed: seed >>> 0, choices };
}
