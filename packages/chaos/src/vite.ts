import { parseAst, type Plugin } from "vite";
import { CHAOS_AT_GLOBAL, CHAOS_ENDPOINT } from "./protocol.js";
import type { Profile } from "./types.js";

const VIRTUAL_CLIENT_ID = "virtual:solid-chaos-client";
const RESOLVED_VIRTUAL_CLIENT_ID = `\0${VIRTUAL_CLIENT_ID}`;

export interface SolidChaosViteOptions {
  /**
   * Automatically boot `@solidjs/chaos` on every dev page load even without
   * `?chaos=...` in the URL (default: false — activates on `?chaos=...`).
   */
  autoEnable?: boolean;
  /** Default profile when `autoEnable` is true (default: "lifo-async"). */
  profile?: Profile;
  /** Show the interactive Shadow-DOM overlay when active (default: true). */
  overlay?: boolean;
  /**
   * Rewrite `await <expr>` in user source files to
   * `await globalThis.__SOLID_CHAOS_AT__(<expr>, "<file>:<line>")` so async
   * continuations can be gated at await boundaries (default: false).
   *
   * Kept in Vite rather than `@solidjs/compiler` / `@solidjs/babel-plugin`.
   */
  awaitPoints?: boolean;
  /** File filter for `awaitPoints` (default: user `.ts`/`.tsx`/`.js`/`.jsx` outside `node_modules`). */
  include?: RegExp;
}

const DEFAULT_INCLUDE = /\.[cm]?[jt]sx?$/;

interface AstNode {
  type?: string;
  start?: number;
  end?: number;
  argument?: AstNode;
  [key: string]: unknown;
}

export type AstParser = (code: string) => unknown;

function lineAtOffset(code: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < code.length; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * AST-based rewrite of every JS `AwaitExpression` (`await <arg>`) into
 * `await globalThis.__SOLID_CHAOS_AT__((<arg>), "<file>:<line>")`.
 *
 * Uses a real ESTree parser (Vite/Rollup's `this.parse` in the plugin) so
 * operator precedence (`await a() && b`, `await a() ?? b`, `await a() + await b()`),
 * nested awaits, strings, comments, `for await`, and `{ await: 1 }` property keys
 * are all handled with full JS spec accuracy.
 */
export function transformAwaitPoints(
  code: string,
  id: string,
  parse: AstParser = parseAst
): { code: string; count: number } {
  if (!code.includes("await")) return { code, count: 0 };

  let ast: unknown;
  try {
    ast = parse(code);
  } catch {
    return { code, count: 0 };
  }

  const shortFile = id.split("/").slice(-2).join("/");
  const edits: Array<{ start: number; end: number; line: number }> = [];

  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const n = node as AstNode;
    if (
      n.type === "AwaitExpression" &&
      n.argument &&
      typeof n.argument.start === "number" &&
      typeof n.argument.end === "number"
    ) {
      const argSrc = code.slice(n.argument.start, n.argument.end);
      if (!argSrc.startsWith(`globalThis.${CHAOS_AT_GLOBAL}(`)) {
        const awaitOffset = typeof n.start === "number" ? n.start : n.argument.start;
        edits.push({
          start: n.argument.start,
          end: n.argument.end,
          line: lineAtOffset(code, awaitOffset)
        });
      }
    }
    for (const key of Object.keys(n)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") {
        continue;
      }
      visit(n[key]);
    }
  };

  visit(ast);
  if (edits.length === 0) return { code, count: 0 };

  // Emit open/close boundary insertions and apply from right to left so nested
  // AwaitExpressions (including `await a(await b())` and `await await x()`)
  // splice cleanly without invalidating any earlier offset.
  interface Insertion {
    pos: number;
    kind: "open" | "close";
    /** Larger span closes first (placed rightmost) and opens first (placed leftmost). */
    span: number;
    text: string;
  }
  const insertions: Insertion[] = [];
  for (const edit of edits) {
    const loc = JSON.stringify(`${shortFile}:${edit.line}`);
    const span = edit.end - edit.start;
    insertions.push({
      pos: edit.start,
      kind: "open",
      span,
      text: `(globalThis.${CHAOS_AT_GLOBAL} ?? ((v) => v))((`
    });
    insertions.push({
      pos: edit.end,
      kind: "close",
      span,
      text: `), ${loc})`
    });
  }

  insertions.sort((a, b) => {
    if (b.pos !== a.pos) return b.pos - a.pos;
    if (a.kind !== b.kind) return a.kind === "close" ? -1 : 1;
    // At the same pos: for closes, outer (larger span) inserts first so inner ends up to its left;
    // for opens, inner (smaller span) inserts first so outer ends up to its left.
    return a.kind === "close" ? b.span - a.span : a.span - b.span;
  });

  let out = code;
  for (const ins of insertions) {
    out = out.slice(0, ins.pos) + ins.text + out.slice(ins.pos);
  }

  return { code: out, count: edits.length };
}

/**
 * Vite dev plugin for `@solidjs/chaos`:
 * - Boots the in-page bridge + Shadow-DOM overlay on `?chaos=...` (or always when `autoEnable: true`)
 * - Optionally instruments `await` expressions (`awaitPoints: true`) using Vite's AST parser
 * - Exposes `/__solid/chaos` status endpoint on the dev server
 */
export function solidChaosPlugin(options: SolidChaosViteOptions = {}): Plugin {
  const autoEnable = options.autoEnable ?? false;
  const profile = options.profile ?? "lifo-async";
  const overlay = options.overlay ?? true;
  const awaitPoints = options.awaitPoints ?? false;
  const include = options.include ?? DEFAULT_INCLUDE;

  return {
    name: "solid-chaos",
    apply: "serve",
    enforce: "post",

    resolveId(id) {
      if (id === VIRTUAL_CLIENT_ID) return RESOLVED_VIRTUAL_CLIENT_ID;
      return null;
    },

    load(id) {
      if (id !== RESOLVED_VIRTUAL_CLIENT_ID) return null;
      return [
        `import { bootChaosFromUrl, installChaosBridge } from "@solidjs/chaos/browser";`,
        `const booted = bootChaosFromUrl();`,
        autoEnable
          ? `if (!booted) { const b = installChaosBridge(); b.begin({ profile: ${JSON.stringify(profile)}, overlay: ${JSON.stringify(overlay)} }); }`
          : `if (!booted) { installChaosBridge(); }`
      ].join("\n");
    },

    transformIndexHtml() {
      return [
        {
          tag: "script",
          attrs: { type: "module", src: `/@id/${VIRTUAL_CLIENT_ID}` },
          injectTo: "head-prepend"
        }
      ];
    },

    transform(code, id, options) {
      if (!awaitPoints) return null;
      if (options?.ssr) return null;
      if (id.includes("node_modules") || id.startsWith("\0")) return null;
      const cleanId = id.split("?")[0] ?? id;
      if (!include.test(cleanId)) return null;
      const res = transformAwaitPoints(code, cleanId, src => this.parse(src));
      return res.count > 0 ? { code: res.code, map: null } : null;
    },

    configureServer(server) {
      server.middlewares.use(CHAOS_ENDPOINT, (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            endpoint: CHAOS_ENDPOINT,
            autoEnable,
            profile,
            overlay,
            awaitPoints
          })
        );
      });
    }
  };
}
