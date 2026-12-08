import { parseAst } from "vite";
import { solidChaosPlugin, transformAwaitPoints } from "../src/vite.js";
import { CHAOS_AT_GLOBAL } from "../src/protocol.js";

describe("Phase 2: Vite plugin & await-point transform", () => {
  it("rewrites await expressions while preserving JS unary precedence, nesting, and skipping non-awaits", () => {
    const input = [
      `// await ignoredInComment()`,
      `const s = "await ignoredInString()";`,
      `const x = obj.await;`,
      `const o = { await: 1 };`,
      `async function run(stream) {`,
      `  const a = await fetchUser(id());`,
      `  const b = await check() && ready;`,
      `  const c = await getA() ?? fallback;`,
      `  const d = await getA() + await getB();`,
      `  const e = await getA(await getB());`,
      `  for await (const chunk of stream) {`,
      `    console.log(chunk);`,
      `  }`,
      `}`
    ].join("\n");

    const { code, count } = transformAwaitPoints(input, "/app/src/Profile.js");

    expect(count).toBe(7);
    // Transformed code must remain 100% valid JS.
    expect(() => parseAst(code)).not.toThrow();
    expect(code).toContain(`// await ignoredInComment()`);
    expect(code).toContain(`const s = "await ignoredInString()";`);
    expect(code).toContain(`const x = obj.await;`);
    expect(code).toContain(`const o = { await: 1 };`);
    expect(code).toContain(`for await (const chunk of stream)`);
    expect(code).toContain(
      `const b = await (globalThis.${CHAOS_AT_GLOBAL} ?? ((v) => v))((check()), "src/Profile.js:7") && ready;`
    );
    expect(code).toContain(
      `const c = await (globalThis.${CHAOS_AT_GLOBAL} ?? ((v) => v))((getA()), "src/Profile.js:8") ?? fallback;`
    );
    expect(code).toContain(
      `const d = await (globalThis.${CHAOS_AT_GLOBAL} ?? ((v) => v))((getA()), "src/Profile.js:9") + await (globalThis.${CHAOS_AT_GLOBAL} ?? ((v) => v))((getB()), "src/Profile.js:9");`
    );
    expect(code).toContain(
      `const e = await (globalThis.${CHAOS_AT_GLOBAL} ?? ((v) => v))((getA(await (globalThis.${CHAOS_AT_GLOBAL} ?? ((v) => v))((getB()), "src/Profile.js:10"))), "src/Profile.js:10");`
    );
  });

  it("exposes virtual client module, HTML injection, skips node_modules and SSR modules in transform", () => {
    const plugin = solidChaosPlugin({ autoEnable: true, profile: "lifo-async", awaitPoints: true });

    const resolveId = plugin.resolveId as (id: string) => string | null;
    const load = plugin.load as (id: string) => string | null;
    const transform = plugin.transform as (
      this: { parse: typeof parseAst },
      code: string,
      id: string,
      options?: { ssr?: boolean }
    ) => { code: string } | null;
    const ctx = { parse: parseAst };

    const resolved = resolveId("virtual:solid-chaos-client");
    expect(resolved).toBe("\0virtual:solid-chaos-client");

    const loaded = load(resolved!);
    expect(loaded).toContain("bootChaosFromUrl");
    expect(loaded).toContain("lifo-async");

    expect(
      transform.call(
        ctx,
        "async function f(){ const a = await foo(); }",
        "/app/node_modules/pkg/index.js"
      )
    ).toBeNull();
    expect(
      transform.call(ctx, "async function f(){ const a = await foo(); }", "/app/src/App.js", {
        ssr: true
      })
    ).toBeNull();
    const transformed = transform.call(
      ctx,
      "async function f(){ const a = await foo(); }",
      "/app/src/App.js"
    );
    expect(transformed?.code).toContain(CHAOS_AT_GLOBAL);
  });
});
