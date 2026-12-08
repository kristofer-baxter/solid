# `@solidjs/chaos`

Deterministic schedule fuzzer and runtime sanitizer for SolidJS ("Valgrind for Solid").

`@solidjs/chaos` gates external async sources (`fetch`, timers, `requestAnimationFrame`, streaming chunks, and custom promises) and releases them one flight per step under adversarial, seed-reproducible schedules. Every signal/store write and Solid 2.0 dev diagnostic is attributed to the flight that triggered it, shrunk toward FIFO on failure, and emitted with a copy-pasteable replay token.

## Quick start (Vitest / Rstest)

```ts
import { createEffect, createRoot, createSignal, flush } from "solid-js";
import { withChaos } from "@solidjs/chaos";
import "@solidjs/chaos/vitest";

test("cancels stale profile fetches", async () => {
  let shown: string | undefined;

  const report = await withChaos(
    {
      profile: "lifo-async",
      observe: () => shown
    },
    async chaos => {
      shown = undefined;
      let dispose!: () => void;
      let setId!: (n: number) => void;

      createRoot(d => {
        dispose = d;
        const [id, _setId] = createSignal(1);
        setId = _setId;
        const [user, setUser] = createSignal<string>();

        createEffect(
          () => id(),
          val => {
            const ac = new AbortController();
            fetch(`/api/users/${val}`, { signal: ac.signal })
              .then(r => r.json())
              .then(data => {
                if (!ac.signal.aborted) setUser(data.name);
              })
              .catch(() => {});
            return () => ac.abort();
          }
        );

        createEffect(() => user(), v => {
          shown = v;
        });
      });

      flush();
      setId(2);
      flush();
      await chaos.settle();
      dispose();
    }
  );

  expect(report).toHaveNoChaosFindings();
});
```

## Profiles

| Profile | Policy | What it targets |
|---|---|---|
| `gentle` | `fifo` | Resource leaks (`CHAOS_LEAK`), write-after-dispose, Solid diagnostics |
| `lifo-async` | `lifo` | Inverted async completions: stale-response overwrites (`CHAOS_STALE_WRITE`) & convergence (`CHAOS_DIVERGENCE`) |
| `cleanup-stress` | `lifo` | Mid-flight root dispose, `CHAOS_WRITE_AFTER_DISPOSE`, leaked timers/listeners |
| `full-fuzz` | `pct` (8 runs) | Priority-change-point interleaving across multiple runs with automatic shrinking |

## Finding codes

- `CHAOS_STALE_WRITE`: Signal/store write during a flight superseded by a newer flight from the same call site + owner.
- `CHAOS_WRITE_AFTER_DISPOSE`: Signal/store write during a flight whose launching owner is already disposed.
- `CHAOS_DIVERGENCE`: Settled `observe()` value diverged from the FIFO baseline.
- `CHAOS_LEAK`: Timers, intervals, rAFs, EventTarget listeners, or unaborted fetches still active at teardown.
- `CHAOS_LIVELOCK`: Schedule exceeded `maxSteps`.
- `CHAOS_UNSETTLED_FLIGHTS`: Gated flights remained unsettled at teardown.
- Plus any Solid 2.0 `DiagnosticCode` (`warn`/`error`) that fires under perturbation and not in the FIFO baseline.

## Subpath exports

- `@solidjs/chaos` — `withChaos`, `PROFILES`, `Prng`, `encodeReplay`, `decodeReplay`, `formatChaosReport`
- `@solidjs/chaos/vitest` — `toHaveNoChaosFindings`, `toHaveChaosFinding`
- `@solidjs/chaos/browser` — `installChaosBridge`, `mountChaosOverlay` (Shadow-DOM HUD), `bootChaosFromUrl` (`?chaos=<profile|replay>`)
- `@solidjs/chaos/vite` — `solidChaosPlugin` (dev client injection, `/__solid/chaos`, opt-in `awaitPoints: true` transform)
- `@solidjs/chaos/playwright` — zero-dependency structural `captureChaosBrowser(page, interact, options)`
- `@solidjs/chaos/protocol` — shared bridge/RPC constants and payload types
- `@solidjs/chaos/fast-check` — zero-dependency structural `chaosArbitrary(fc)` & `withChaosSchedule`
- `@solidjs/chaos/hydration` — `gateHydrationStream`, `hydrationOrderKey`, `createChunkedStream` (per-stream FIFO + cross-stream interleaving)
