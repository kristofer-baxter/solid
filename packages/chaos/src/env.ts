import { getOwner, type Owner } from "@solidjs/signals";
import type { Flight, ProfileConfig } from "./types.js";
import type { Prng } from "./prng.js";
import type { ResourceLedger } from "./ledger.js";
import type { ChaosScheduler, InternalFlight } from "./scheduler.js";
import { captureSite, formatOwnerPath } from "./stack.js";

export interface EnvPatchHandle {
  gate<T>(promise: PromiseLike<T>, label?: string): Promise<T>;
  restore(): void;
}

/**
 * Install per-run global patches for external async sources (`fetch`, timers,
 * rAF, EventTarget listeners, and optional deterministic `Math.random`/`Date.now`).
 *
 * Always restored in `finally`. Never patches `Promise.prototype.then`, which
 * would violate Solid's internal hold/lane/action semantics (D-7, D-31).
 */
export function installEnvironmentPatches(params: {
  scheduler: ChaosScheduler;
  ledger: ResourceLedger;
  prng: Prng;
  config: ProfileConfig;
  ignore?: (flight: Flight) => boolean;
  baseTime: number;
  getEffectiveOwner?: () => Owner | null;
}): EnvPatchHandle {
  const { scheduler, ledger, prng, config, ignore, baseTime } = params;
  const resolveOwner = params.getEffectiveOwner ?? getOwner;

  const origFetch = globalThis.fetch;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origRAF = globalThis.requestAnimationFrame;
  const origCancelRAF = globalThis.cancelAnimationFrame;
  const origRandom = Math.random;
  const origDateNow = Date.now;

  const eventTargetProto = typeof EventTarget !== "undefined" ? EventTarget.prototype : undefined;
  const origAddListener = eventTargetProto?.addEventListener;
  const origRemoveListener = eventTargetProto?.removeEventListener;

  let restored = false;
  // Start virtual handles in a high sentinel range so they never collide with
  // small sequential native timer/rAF IDs created before begin() or via ignore().
  let nextHandleId = 1_000_000_000;
  let virtualTime = baseTime;

  const timerFlights = new Map<number, { flight: InternalFlight; resourceId: number }>();
  const intervalStates = new Map<
    number,
    {
      cancelled: boolean;
      resourceId: number;
      currentFlight: InternalFlight | null;
    }
  >();
  const rafFlights = new Map<number, { flight: InternalFlight; resourceId: number }>();
  const listenerKeys = new WeakMap<EventTarget, Map<string, number>>();
  const listenerFnIds = new WeakMap<EventListenerOrEventListenerObject, number>();
  let nextListenerFnId = 1;

  function getListenerKey(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): string {
    if (!listener) return `${type}:null`;
    let fnId = listenerFnIds.get(listener);
    if (fnId === undefined) {
      fnId = nextListenerFnId++;
      listenerFnIds.set(listener, fnId);
    }
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    return `${type}:${fnId}:${capture ? 1 : 0}`;
  }

  function shouldIgnore(flight: InternalFlight): boolean {
    if (!ignore) return false;
    return ignore({
      id: flight.id,
      kind: flight.kind,
      label: flight.label,
      site: flight.site,
      owner: flight.owner,
      ownerPath: flight.ownerPath,
      delayMs: flight.delayMs,
      orderKey: flight.orderKey,
      createdAtStep: flight.createdAtStep,
      aborted: flight.aborted,
      ownerDisposed: false,
      supersededBy: null
    });
  }

  function gatePromise<T>(
    promise: PromiseLike<T>,
    label = "promise",
    kind: "promise" | "fetch" = "promise",
    signal?: AbortSignal | null
  ): Promise<T> {
    const owner = resolveOwner();
    const { site, stack } = captureSite(2);

    // Check ignore() before registering so ignored flights never mark an earlier
    // live flight from the same site as superseded.
    if (
      ignore &&
      ignore({
        id: -1,
        kind,
        label,
        site,
        owner,
        ownerPath: formatOwnerPath(owner),
        delayMs: 0,
        orderKey: undefined,
        createdAtStep: scheduler.steps,
        aborted: false,
        ownerDisposed: false,
        supersededBy: null
      })
    ) {
      return Promise.resolve(promise);
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let outcome: { ok: true; value: T } | { ok: false; error: unknown } | null = null;
      let resourceId: number | undefined;

      if (kind === "fetch") {
        resourceId = ledger.register("fetch", label, site, stack, owner);
      }

      const cleanupResource = () => {
        if (resourceId !== undefined) {
          ledger.release(resourceId);
          resourceId = undefined;
        }
      };

      const flight = scheduler.register({
        kind,
        label,
        site,
        owner,
        readyImmediately: false,
        release: fault => {
          if (settled) return;
          settled = true;
          cleanupResource();
          if (fault) {
            reject(fault);
          } else if (outcome?.ok) {
            resolve(outcome.value);
          } else if (outcome && !outcome.ok) {
            reject(outcome.error);
          }
        }
      });

      if (signal) {
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanupResource();
          scheduler.cancel(flight, true);
          // Drain any rejection from the underlying promise so pre-aborted signals
          // never trigger an unhandledRejection in Node/browsers.
          promise.then(
            () => {},
            () => {}
          );
          const abortErr =
            signal.reason instanceof Error
              ? signal.reason
              : Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
          reject(abortErr);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      promise.then(
        value => {
          if (settled || flight.cancelled) return;
          outcome = { ok: true, value };
          scheduler.markReady(flight);
        },
        error => {
          if (settled || flight.cancelled) return;
          outcome = { ok: false, error };
          scheduler.markReady(flight);
        }
      );
    });
  }

  // 1. Patch fetch
  if (typeof origFetch === "function") {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : (input as Request).url;
      const label = `fetch ${url}`;
      const signal =
        init?.signal ??
        (typeof Request !== "undefined" && input instanceof Request ? input.signal : undefined);
      const rawPromise = origFetch.call(globalThis, input, init);
      return gatePromise(rawPromise, label, "fetch", signal);
    }) as typeof fetch;
  }

  // 2. Patch setTimeout / clearTimeout
  globalThis.setTimeout = ((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ): ReturnType<typeof setTimeout> => {
    const delayMs = Math.max(0, Number(timeout) || 0);
    const handleId = nextHandleId++;
    const owner = resolveOwner();
    const { site, stack } = captureSite(1);
    const label = `setTimeout(${delayMs}ms)`;
    const resourceId = ledger.register("timer", label, site, stack, owner);

    const flight = scheduler.register({
      kind: "timer",
      label,
      site,
      owner,
      delayMs,
      readyImmediately: true,
      release: () => {
        timerFlights.delete(handleId);
        ledger.release(resourceId);
        virtualTime += delayMs;
        if (typeof handler === "function") {
          handler(...args);
        }
      }
    });

    if (shouldIgnore(flight)) {
      scheduler.cancel(flight);
      ledger.release(resourceId);
      return (origSetTimeout as unknown as (...a: unknown[]) => ReturnType<typeof setTimeout>).call(
        globalThis,
        handler,
        timeout,
        ...args
      );
    }

    timerFlights.set(handleId, { flight, resourceId });
    return handleId as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;

  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    const numId = Number(id);
    const entry = timerFlights.get(numId);
    if (entry) {
      timerFlights.delete(numId);
      scheduler.cancel(entry.flight);
      ledger.release(entry.resourceId);
      return;
    }
    origClearTimeout.call(globalThis, id);
  }) as typeof clearTimeout;

  // 3. Patch setInterval / clearInterval
  globalThis.setInterval = ((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ): ReturnType<typeof setInterval> => {
    const delayMs = Math.max(0, Number(timeout) || 0);
    const handleId = nextHandleId++;
    const owner = resolveOwner();
    const { site, stack } = captureSite(1);
    const label = `setInterval(${delayMs}ms)`;
    const resourceId = ledger.register("interval", label, site, stack, owner);

    const state = {
      cancelled: false,
      resourceId,
      currentFlight: null as InternalFlight | null
    };

    if (
      ignore &&
      ignore({
        id: -1,
        kind: "interval",
        label,
        site,
        owner,
        ownerPath: formatOwnerPath(owner),
        delayMs,
        orderKey: undefined,
        createdAtStep: scheduler.steps,
        aborted: false,
        ownerDisposed: false,
        supersededBy: null
      })
    ) {
      ledger.release(resourceId);
      return (
        origSetInterval as unknown as (...a: unknown[]) => ReturnType<typeof setInterval>
      ).call(globalThis, handler, timeout, ...args);
    }

    intervalStates.set(handleId, state);

    const scheduleTick = (tickIndex: number) => {
      if (state.cancelled || restored) return;
      // Cap automatic interval re-scheduling to avoid infinite settle loops on leaked intervals;
      // the resource remains in the ledger so CHAOS_LEAK catches it cleanly.
      if (tickIndex >= 3) {
        state.currentFlight = null;
        return;
      }
      const flight = scheduler.register({
        kind: "interval",
        label: `${label}#${tickIndex + 1}`,
        site,
        owner,
        delayMs,
        readyImmediately: true,
        release: () => {
          if (state.cancelled) return;
          virtualTime += delayMs;
          if (typeof handler === "function") {
            handler(...args);
          }
          scheduleTick(tickIndex + 1);
        }
      });
      state.currentFlight = flight;
    };

    scheduleTick(0);
    return handleId as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;

  globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
    const numId = Number(id);
    const state = intervalStates.get(numId);
    if (state) {
      state.cancelled = true;
      if (state.currentFlight) {
        scheduler.cancel(state.currentFlight);
        state.currentFlight = null;
      }
      ledger.release(state.resourceId);
      intervalStates.delete(numId);
      return;
    }
    origClearInterval.call(globalThis, id);
  }) as typeof clearInterval;

  // 4. Patch requestAnimationFrame / cancelAnimationFrame when present
  if (typeof origRAF === "function") {
    globalThis.requestAnimationFrame = (callback: FrameRequestCallback): number => {
      const handleId = nextHandleId++;
      const owner = resolveOwner();
      const { site, stack } = captureSite(1);
      const label = "requestAnimationFrame";
      const resourceId = ledger.register("raf", label, site, stack, owner);

      const flight = scheduler.register({
        kind: "raf",
        label,
        site,
        owner,
        delayMs: 16,
        readyImmediately: true,
        release: () => {
          rafFlights.delete(handleId);
          ledger.release(resourceId);
          virtualTime += 16;
          callback(virtualTime);
        }
      });

      if (shouldIgnore(flight)) {
        scheduler.cancel(flight);
        ledger.release(resourceId);
        return origRAF.call(globalThis, callback);
      }

      rafFlights.set(handleId, { flight, resourceId });
      return handleId;
    };

    globalThis.cancelAnimationFrame = (id: number): void => {
      const entry = rafFlights.get(id);
      if (entry) {
        rafFlights.delete(id);
        scheduler.cancel(entry.flight);
        ledger.release(entry.resourceId);
        return;
      }
      origCancelRAF?.call(globalThis, id);
    };
  }

  // 5. Track EventTarget listeners in the resource ledger
  if (eventTargetProto && origAddListener && origRemoveListener) {
    eventTargetProto.addEventListener = function (
      this: EventTarget,
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions
    ) {
      const owner = resolveOwner();
      const once = typeof options === "object" && options !== null && Boolean(options.once);
      const signal = typeof options === "object" && options !== null ? options.signal : undefined;

      // Track listeners registered under a Solid owner (avoids false positives from
      // third-party internals / AbortSignal one-shot listeners).
      if (owner && listener && !once && !(this instanceof AbortSignal)) {
        const { site, stack } = captureSite(1);
        const key = getListenerKey(type, listener, options);
        let map = listenerKeys.get(this);
        if (!map) {
          map = new Map();
          listenerKeys.set(this, map);
        }
        if (!map.has(key)) {
          const resId = ledger.register(
            "listener",
            `addEventListener("${type}")`,
            site,
            stack,
            owner
          );
          map.set(key, resId);
          if (signal) {
            if (signal.aborted) {
              ledger.release(resId);
              map.delete(key);
            } else {
              origAddListener.call(
                signal,
                "abort",
                () => {
                  ledger.release(resId);
                  map?.delete(key);
                },
                { once: true }
              );
            }
          }
        }
      }
      return origAddListener.call(this, type, listener, options);
    };

    eventTargetProto.removeEventListener = function (
      this: EventTarget,
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions
    ) {
      const map = listenerKeys.get(this);
      if (map && listener) {
        const key = getListenerKey(type, listener, options);
        const resId = map.get(key);
        if (resId !== undefined) {
          ledger.release(resId);
          map.delete(key);
        }
      }
      return origRemoveListener.call(this, type, listener, options);
    };
  }

  // 6. Optional deterministic Math.random and Date.now
  if (config.deterministicGlobals) {
    Math.random = () => prng.next();
    Date.now = () => virtualTime;
  }

  return {
    gate: <T>(promise: PromiseLike<T>, label?: string) => gatePromise(promise, label, "promise"),
    restore() {
      if (restored) return;
      restored = true;
      globalThis.fetch = origFetch;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      if (origRAF) globalThis.requestAnimationFrame = origRAF;
      if (origCancelRAF) globalThis.cancelAnimationFrame = origCancelRAF;
      if (eventTargetProto && origAddListener && origRemoveListener) {
        eventTargetProto.addEventListener = origAddListener;
        eventTargetProto.removeEventListener = origRemoveListener;
      }
      if (config.deterministicGlobals) {
        Math.random = origRandom;
        Date.now = origDateNow;
      }
    }
  };
}
