import { solidChaosPlugin, transformAwaitPoints } from "../src/vite.js";
import { CHAOS_AT_GLOBAL } from "../src/protocol.js";

describe("Phase 2: Vite plugin & await-point transform", () => {
  it("rewrites await expressions while skipping strings, comments, for-await, and member access", () => {
    const input = [
      `// await ignoredInComment()`,
      `const s = "await ignoredInString()";`,
      `const x = obj.await;`,
      `async function run(stream) {`,
      `  const a = await fetchUser(id());`,
      `  const b = await (getProfile(a.id));`,
      `  for await (const chunk of stream) {`,
      `    console.log(chunk);`,
      `  }`,
      `}`
    ].join("\n");

    const { code, count } = transformAwaitPoints(input, "/app/src/Profile.tsx");

    expect(count).toBe(2);
    expect(code).toContain(`// await ignoredInComment()`);
    expect(code).toContain(`const s = "await ignoredInString()";`);
    expect(code).toContain(`const x = obj.await;`);
    expect(code).toContain(`for await (const chunk of stream)`);
    expect(code).toContain(
      `const a = await globalThis.${CHAOS_AT_GLOBAL}((fetchUser(id())), "src/Profile.tsx:5");`
    );
    expect(code).toContain(
      `const b = await globalThis.${CHAOS_AT_GLOBAL}(((getProfile(a.id))), "src/Profile.tsx:6");`
    );
  });

  it("exposes virtual client module, HTML injection, and skips node_modules in transform", () => {
    const plugin = solidChaosPlugin({ autoEnable: true, profile: "lifo-async", awaitPoints: true });

    const resolveId = plugin.resolveId as (id: string) => string | null;
    const load = plugin.load as (id: string) => string | null;
    const transform = plugin.transform as (code: string, id: string) => { code: string } | null;

    const resolved = resolveId("virtual:solid-chaos-client");
    expect(resolved).toBe("\0virtual:solid-chaos-client");

    const loaded = load(resolved!);
    expect(loaded).toContain("bootChaosFromUrl");
    expect(loaded).toContain("lifo-async");

    expect(transform("const a = await foo();", "/app/node_modules/pkg/index.js")).toBeNull();
    const transformed = transform("const a = await foo();", "/app/src/App.tsx");
    expect(transformed?.code).toContain(CHAOS_AT_GLOBAL);
  });
});
