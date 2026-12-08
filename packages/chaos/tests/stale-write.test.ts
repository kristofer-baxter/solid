import { createEffect, createRoot, createSignal, flush } from "@solidjs/signals";
import { withChaos } from "../src/index.js";
import "../src/vitest.js";

function installMockFetch() {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.signal?.aborted) {
      throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { url };
      }
    } as unknown as Response;
  }) as typeof fetch;
  return () => {
    globalThis.fetch = orig;
  };
}

describe("A1: stale-response overwrite", () => {
  it("catches uncancelled fetch().then(setUser) under lifo-async and reproduces via replay", async () => {
    const restoreFetch = installMockFetch();
    try {
      let currentUser: string | undefined;

      const scenario = async () => {
        currentUser = undefined;
        let dispose!: () => void;
        let setId!: (v: number) => void;
        createRoot(d => {
          dispose = d;
          const [id, _setId] = createSignal(1);
          setId = _setId;
          const [user, setUser] = createSignal<string | undefined>(undefined, { name: "user" });

          createEffect(
            () => id(),
            val => {
              // Antipattern: no AbortController / staleness check
              fetch(`/api/users/${val}`)
                .then(r => r.json())
                .then((data: { url: string }) => {
                  setUser(data.url);
                });
            }
          );

          createEffect(
            () => user(),
            val => {
              currentUser = val;
            }
          );
        });
        flush();
        setId(2);
        flush();

        return () => dispose();
      };

      const disposers: Array<() => void> = [];
      const report = await withChaos(
        {
          profile: "lifo-async",
          observe: () => currentUser
        },
        async chaos => {
          const dispose = await scenario();
          disposers.push(dispose);
          await chaos.settle();
          dispose();
        }
      );

      expect(report.ok).toBe(false);
      expect(report).toHaveChaosFinding("CHAOS_STALE_WRITE");
      expect(report).toHaveChaosFinding("CHAOS_DIVERGENCE");
      expect(report.baselineObservation).toBe("/api/users/2");
      expect(report.replay).toBeDefined();

      // Exact replay must reproduce the failure deterministically.
      const replayed = await withChaos(
        {
          profile: "lifo-async",
          replay: report.replay,
          observe: () => currentUser
        },
        async chaos => {
          const dispose = await scenario();
          await chaos.settle();
          dispose();
        }
      );
      expect(replayed).toHaveChaosFinding("CHAOS_STALE_WRITE");
      expect(replayed).toHaveChaosFinding("CHAOS_DIVERGENCE");
    } finally {
      restoreFetch();
    }
  });

  it("passes cleanly when fetch is cancelled in onCleanup via AbortController", async () => {
    const restoreFetch = installMockFetch();
    try {
      let currentUser: string | undefined;

      const report = await withChaos(
        {
          profile: "lifo-async",
          observe: () => currentUser
        },
        async chaos => {
          currentUser = undefined;
          let dispose!: () => void;
          let setId!: (v: number) => void;
          createRoot(d => {
            dispose = d;
            const [id, _setId] = createSignal(1);
            setId = _setId;
            const [user, setUser] = createSignal<string | undefined>(undefined, { name: "user" });

            createEffect(
              () => id(),
              val => {
                const controller = new AbortController();
                fetch(`/api/users/${val}`, { signal: controller.signal })
                  .then(r => r.json())
                  .then((data: { url: string }) => {
                    if (!controller.signal.aborted) setUser(data.url);
                  })
                  .catch(err => {
                    if ((err as { name?: string })?.name !== "AbortError") throw err;
                  });
                return () => controller.abort();
              }
            );

            createEffect(
              () => user(),
              val => {
                currentUser = val;
              }
            );
          });
          flush();
          setId(2);
          flush();

          await chaos.settle();
          dispose();
        }
      );

      expect(report).toHaveNoChaosFindings();
      expect(report.baselineObservation).toBe("/api/users/2");
    } finally {
      restoreFetch();
    }
  });

  it("respects ordered() to preserve FIFO within an ordered channel", async () => {
    const log: string[] = [];

    const report = await withChaos(
      {
        profile: "lifo-async",
        ordered: flight => (flight.label.startsWith("chat:") ? "chat-stream" : undefined),
        observe: () => [...log]
      },
      async chaos => {
        log.length = 0;
        const p1 = chaos.gate(Promise.resolve("m1"), "chat:1").then(m => log.push(m));
        const p2 = chaos.gate(Promise.resolve("m2"), "chat:2").then(m => log.push(m));
        await chaos.settle();
        await Promise.all([p1, p2]);
      }
    );

    expect(report).toHaveNoChaosFindings();
    expect(report.baselineObservation).toEqual(["m1", "m2"]);
  });

  it("handles pre-aborted AbortSignal on fetch without unhandledRejection", async () => {
    const restoreFetch = installMockFetch();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const report = await withChaos(
        {
          profile: "gentle"
        },
        async chaos => {
          const ac = new AbortController();
          ac.abort();
          await expect(fetch("/api/aborted", { signal: ac.signal })).rejects.toThrow();
          await chaos.settle();
        }
      );
      await new Promise(r => setTimeout(r, 10));
      expect(report).toHaveNoChaosFindings();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      restoreFetch();
    }
  });

  it("does not report false CHAOS_STALE_WRITE on clean sequential refetches triggered by a completed flight", async () => {
    const restoreFetch = installMockFetch();
    try {
      let lastUrl: string | undefined;

      const report = await withChaos(
        {
          profile: "lifo-async",
          observe: () => lastUrl
        },
        async chaos => {
          lastUrl = undefined;
          let dispose!: () => void;
          createRoot(d => {
            dispose = d;
            const [page, setPage] = createSignal(1);
            const [, setLoading] = createSignal(false);

            createEffect(
              () => page(),
              p => {
                const ac = new AbortController();
                setLoading(true);
                fetch(`/api/page/${p}`, { signal: ac.signal })
                  .then(r => r.json())
                  .then((data: { url: string }) => {
                    if (ac.signal.aborted) return;
                    lastUrl = data.url;
                    setLoading(false);
                    if (p === 1) setPage(2);
                  })
                  .catch(() => {});
                return () => ac.abort();
              }
            );
          });

          flush();
          await chaos.settle();
          dispose();
        }
      );

      expect(report).toHaveNoChaosFindings();
      expect(report.baselineObservation).toBe("/api/page/2");
    } finally {
      restoreFetch();
    }
  });
});
