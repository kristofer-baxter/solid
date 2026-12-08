import { actionDepth, flush, isDisposed, type Owner } from "@solidjs/signals";
import type { Flight, FlightKind, ProfileConfig } from "./types.js";
import type { Prng } from "./prng.js";
import { formatOwnerPath } from "./stack.js";

export interface InternalFlight {
  readonly id: number;
  readonly kind: FlightKind;
  readonly label: string;
  readonly site: string;
  readonly owner: Owner | null;
  readonly ownerPath: string;
  readonly delayMs: number;
  readonly orderKey: string | undefined;
  readonly createdAtStep: number;
  aborted: boolean;
  supersededBy: InternalFlight | null;
  ready: boolean;
  released: boolean;
  cancelled: boolean;
  release: (fault?: Error) => void;
}

export interface SchedulerHooks {
  onBeforeRelease?: (flight: Flight) => void;
  onAfterRelease?: (flight: Flight) => void;
  onLivelock?: (steps: number, maxSteps: number) => void;
}

/**
 * Real macrotask yield captured before any environment patching so quiescence
 * draining never re-enters the chaos timer gate.
 */
export type MacrotaskYield = () => Promise<void>;

export function createNativeMacrotaskYield(): MacrotaskYield {
  const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
  return () => new Promise<void>(resolve => nativeSetTimeout(resolve, 0));
}

export class ChaosScheduler {
  private nextId = 1;
  private nextOwnerId = 1;
  private ownerIds = new WeakMap<Owner, number>();
  private flights: InternalFlight[] = [];
  private latestBySiteOwner = new Map<string, InternalFlight>();
  private stepCount = 0;
  private readonly recordedChoices: number[] = [];
  private replayCursor = 0;
  private active: InternalFlight | null = null;
  private faultsInjected = 0;
  private readonly pctChangePoints: number[];
  private readonly flightPriorities = new Map<number, number>();
  private livelockTriggered = false;

  constructor(
    private readonly config: ProfileConfig,
    private readonly prng: Prng,
    private readonly yieldMacrotask: MacrotaskYield,
    private readonly ordered?: (flight: Flight) => string | undefined,
    private readonly replayChoices?: readonly number[],
    private readonly hooks?: SchedulerHooks
  ) {
    // Pre-compute PCT priority change points across the step budget.
    const pts: number[] = [];
    if (config.policy === "pct" && config.pctDepth > 1) {
      const span = Math.min(config.maxSteps, 64);
      for (let i = 0; i < config.pctDepth - 1; i++) {
        pts.push(prng.int(span));
      }
      pts.sort((a, b) => a - b);
    }
    this.pctChangePoints = pts;
  }

  get activeFlight(): Flight | null {
    return this.active ? this.toPublic(this.active) : null;
  }

  get choices(): readonly number[] {
    return this.recordedChoices;
  }

  get injectedFaultCount(): number {
    return this.faultsInjected;
  }

  get steps(): number {
    return this.stepCount;
  }

  get pending(): Flight[] {
    return this.flights.filter(f => !f.cancelled).map(f => this.toPublic(f));
  }

  private toPublic(f: InternalFlight): Flight {
    return {
      id: f.id,
      kind: f.kind,
      label: f.label,
      site: f.site,
      owner: f.owner,
      ownerPath: f.ownerPath,
      delayMs: f.delayMs,
      orderKey: f.orderKey,
      createdAtStep: f.createdAtStep,
      aborted: f.aborted,
      ownerDisposed: f.owner !== null ? isDisposed(f.owner) : false,
      supersededBy: f.supersededBy ? this.toPublic(f.supersededBy) : null
    };
  }

  register(params: {
    kind: FlightKind;
    label: string;
    site: string;
    owner: Owner | null;
    delayMs?: number;
    readyImmediately?: boolean;
    release: (fault?: Error) => void;
  }): InternalFlight {
    const id = this.nextId++;
    const ownerPath = formatOwnerPath(params.owner);
    const flight: InternalFlight = {
      id,
      kind: params.kind,
      label: params.label,
      site: params.site,
      owner: params.owner,
      ownerPath,
      delayMs: params.delayMs ?? 0,
      orderKey: undefined,
      createdAtStep: this.stepCount,
      aborted: false,
      supersededBy: null,
      ready: params.readyImmediately ?? false,
      released: false,
      cancelled: false,
      release: params.release
    };

    if (this.ordered) {
      const key = this.ordered(this.toPublic(flight));
      (flight as { orderKey: string | undefined }).orderKey = key;
    }

    // Track supersession for A1 using Owner object identity (not display path)
    // so sibling component/effect instances at the same call site do not
    // falsely supersede each other while re-runs of the same owner do.
    if (params.kind === "fetch" || params.kind === "promise") {
      let ownerId = 0;
      if (params.owner !== null) {
        ownerId = this.ownerIds.get(params.owner) ?? 0;
        if (ownerId === 0) {
          ownerId = this.nextOwnerId++;
          this.ownerIds.set(params.owner, ownerId);
        }
      }
      const siteKey = `${params.kind}|${ownerId}|${params.site}`;
      const prev = this.latestBySiteOwner.get(siteKey);
      if (prev && !prev.released && !prev.cancelled && !prev.aborted) {
        prev.supersededBy = flight;
      }
      this.latestBySiteOwner.set(siteKey, flight);
    }

    // Assign initial PCT priority.
    this.flightPriorities.set(id, this.prng.next());
    this.flights.push(flight);
    return flight;
  }

  markReady(flight: InternalFlight): void {
    if (!flight.cancelled) {
      flight.ready = true;
    }
  }

  cancel(flight: InternalFlight, aborted = false): void {
    flight.cancelled = true;
    if (aborted) flight.aborted = true;
    const idx = this.flights.indexOf(flight);
    if (idx !== -1) this.flights.splice(idx, 1);
  }

  /**
   * Compute eligible ready flights while enforcing legal ordering invariants:
   * - Flights sharing an `orderKey` must release in FIFO order, even if a later
   *   flight becomes ready while an earlier flight with the same key is still pending.
   * - Timers with strictly smaller `delayMs` must not be overtaken by timers
   *   with strictly larger `delayMs`.
   */
  private getEligible(): InternalFlight[] {
    // Compute earliest non-cancelled flight per orderKey across ALL flights
    // (including unready ones) so a faster later flight cannot overtake an
    // earlier still-pending flight in the same ordered channel.
    const firstByOrderKey = new Map<string, InternalFlight>();
    let minTimerDelay = Infinity;
    for (const f of this.flights) {
      if (f.cancelled) continue;
      if (f.orderKey !== undefined && !firstByOrderKey.has(f.orderKey)) {
        firstByOrderKey.set(f.orderKey, f);
      }
      if (f.ready && f.kind === "timer" && f.delayMs < minTimerDelay) {
        minTimerDelay = f.delayMs;
      }
    }

    return this.flights.filter(f => {
      if (!f.ready || f.cancelled) return false;
      if (f.orderKey !== undefined && firstByOrderKey.get(f.orderKey) !== f) {
        return false;
      }
      if (f.kind === "timer" && f.delayMs > minTimerDelay) {
        return false;
      }
      return true;
    });
  }

  private pickIndex(eligible: InternalFlight[]): number {
    // Always advance replayCursor on every step so single-flight steps stay
    // aligned 1:1 with `recordedChoices` during replay and shrinking.
    if (this.replayChoices && this.replayCursor < this.replayChoices.length) {
      const requested = this.replayChoices[this.replayCursor++]!;
      return eligible.length <= 1 ? 0 : Math.min(requested, eligible.length - 1);
    }

    if (eligible.length <= 1) return 0;

    switch (this.config.policy) {
      case "fifo":
        return 0;
      case "lifo":
        return eligible.length - 1;
      case "random":
        return this.prng.int(eligible.length);
      case "starve": {
        const site = this.config.starveSite;
        if (site) {
          const nonStarved = eligible.findIndex(
            f => !f.site.includes(site) && !f.label.includes(site)
          );
          if (nonStarved !== -1) return nonStarved;
        }
        return eligible.length - 1;
      }
      case "barrier": {
        // Reverse order once barrier has accumulated; otherwise pick latest.
        return eligible.length - 1;
      }
      case "pct": {
        // Drop priority of current highest-priority flight at change points.
        if (this.pctChangePoints.includes(this.stepCount)) {
          let maxIdx = 0;
          let maxP = -1;
          for (let i = 0; i < eligible.length; i++) {
            const p = this.flightPriorities.get(eligible[i]!.id) ?? 0;
            if (p > maxP) {
              maxP = p;
              maxIdx = i;
            }
          }
          this.flightPriorities.set(eligible[maxIdx]!.id, -1 - this.stepCount);
        }
        let bestIdx = 0;
        let bestP = -Infinity;
        for (let i = 0; i < eligible.length; i++) {
          const p = this.flightPriorities.get(eligible[i]!.id) ?? 0;
          if (p > bestP) {
            bestP = p;
            bestIdx = i;
          }
        }
        return bestIdx;
      }
    }
  }

  /** Drain microtasks + one real macrotask + safe Solid flush to reach quiescence (F-10). */
  async drainToQuiescence(): Promise<void> {
    await this.yieldMacrotask();
    // Only flush at step boundaries outside actions (D-7: FLUSH_IN_ACTION).
    if (actionDepth === 0) {
      flush();
    }
    await this.yieldMacrotask();
  }

  async step(): Promise<Flight | undefined> {
    // Allow any already-resolved native promises to mark their flights ready.
    await this.yieldMacrotask();

    const eligible = this.getEligible();
    if (eligible.length === 0) return undefined;

    if (this.stepCount >= this.config.maxSteps) {
      if (!this.livelockTriggered) {
        this.livelockTriggered = true;
        this.hooks?.onLivelock?.(this.stepCount, this.config.maxSteps);
      }
      return undefined;
    }

    const chosenIdx = this.pickIndex(eligible);
    this.recordedChoices.push(chosenIdx);
    const chosen = eligible[chosenIdx]!;

    // Remove from pending list before releasing.
    const rawIdx = this.flights.indexOf(chosen);
    if (rawIdx !== -1) this.flights.splice(rawIdx, 1);

    this.stepCount++;
    const publicFlight = this.toPublic(chosen);

    let fault: Error | undefined;
    if (
      this.config.faultProbability > 0 &&
      (chosen.kind === "fetch" || chosen.kind === "promise") &&
      this.prng.next() < this.config.faultProbability
    ) {
      this.faultsInjected++;
      fault = new Error(`@solidjs/chaos injected fault on ${chosen.label}`);
    }

    this.active = chosen;
    chosen.released = true;
    this.hooks?.onBeforeRelease?.(publicFlight);
    try {
      chosen.release(fault);
      await this.drainToQuiescence();
    } finally {
      this.hooks?.onAfterRelease?.(publicFlight);
      this.active = null;
    }

    return publicFlight;
  }

  async settle(): Promise<void> {
    // Drain initial synchronous/microtask work before stepping.
    await this.drainToQuiescence();

    // For barrier policy, wait up to a couple macrotasks for concurrent flights to arrive.
    if (this.config.policy === "barrier") {
      let waits = 0;
      while (
        this.flights.filter(f => f.ready && !f.cancelled).length < this.config.barrierSize &&
        waits < 3
      ) {
        await this.yieldMacrotask();
        waits++;
      }
    }

    let idleSpins = 0;
    while (this.flights.length > 0) {
      if (this.stepCount >= this.config.maxSteps) {
        if (!this.livelockTriggered) {
          this.livelockTriggered = true;
          this.hooks?.onLivelock?.(this.stepCount, this.config.maxSteps);
        }
        break;
      }

      const stepped = await this.step();
      if (stepped) {
        idleSpins = 0;
      } else {
        idleSpins++;
        // Pending flights exist that haven't become ready yet (e.g. real network I/O);
        // give them bounded macrotask turns to arrive.
        if (idleSpins > 50) break;
        await this.yieldMacrotask();
      }
    }
  }
}
