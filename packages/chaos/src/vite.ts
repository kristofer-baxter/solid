import type { Plugin } from "vite";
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

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Lightweight lexer-aware rewrite of `await <expr>` →
 * `await globalThis.__SOLID_CHAOS_AT__((<expr>), "<file>:<line>")`.
 *
 * Skips strings, comments, `for await`, and member accesses like `obj.await`.
 */
export function transformAwaitPoints(code: string, id: string): { code: string; count: number } {
  if (!code.includes("await")) return { code, count: 0 };

  const shortFile = id.split("/").slice(-2).join("/");
  let out = "";
  let i = 0;
  let line = 1;
  let count = 0;
  let lastNonWsToken = "";

  const len = code.length;

  const advance = (n = 1) => {
    for (let k = 0; k < n && i < len; k++) {
      if (code[i] === "\n") line++;
      out += code[i++];
    }
  };

  const readString = (quote: string) => {
    advance(1);
    while (i < len) {
      const ch = code[i]!;
      if (ch === "\\") {
        advance(2);
        continue;
      }
      if (ch === quote) {
        advance(1);
        return;
      }
      advance(1);
    }
  };

  while (i < len) {
    const ch = code[i]!;
    const next = code[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      while (i < len && code[i] !== "\n") advance(1);
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      advance(2);
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) advance(1);
      if (i < len) advance(2);
      continue;
    }

    // Strings
    if (ch === "'" || ch === '"' || ch === "`") {
      readString(ch);
      lastNonWsToken = "string";
      continue;
    }

    // Check for `await` keyword
    if (
      ch === "a" &&
      code.startsWith("await", i) &&
      !isIdentChar(code[i - 1]) &&
      !isIdentChar(code[i + 5]) &&
      lastNonWsToken !== "." &&
      lastNonWsToken !== "for"
    ) {
      const awaitLine = line;
      // Consume `await` and following horizontal whitespace.
      let j = i + 5;
      while (j < len && (code[j] === " " || code[j] === "\t")) j++;

      // Find end of awaited expression at nesting depth 0.
      const exprStart = j;
      let depth = 0;
      while (j < len) {
        const c = code[j]!;
        const c2 = code[j + 1];
        if (c === "/" && c2 === "/") break;
        if (c === "'" || c === '"' || c === "`") {
          const q = c;
          j++;
          while (j < len) {
            if (code[j] === "\\") {
              j += 2;
              continue;
            }
            if (code[j] === q) {
              j++;
              break;
            }
            j++;
          }
          continue;
        }
        if (c === "(" || c === "[" || c === "{") {
          depth++;
          j++;
          continue;
        }
        if (c === ")" || c === "]" || c === "}") {
          if (depth === 0) break;
          depth--;
          j++;
          continue;
        }
        if (depth === 0 && (c === ";" || c === "," || c === "\n")) {
          break;
        }
        j++;
      }

      const expr = code.slice(exprStart, j).trim();
      if (expr.length > 0 && !expr.includes(CHAOS_AT_GLOBAL)) {
        const loc = JSON.stringify(`${shortFile}:${awaitLine}`);
        out += `await globalThis.${CHAOS_AT_GLOBAL}((${expr}), ${loc})`;
        for (let k = i; k < j; k++) {
          if (code[k] === "\n") line++;
        }
        i = j;
        count++;
        lastNonWsToken = ")";
        continue;
      }
    }

    // Track last non-whitespace token to distinguish `for await` and `obj.await`.
    if (isIdentChar(ch)) {
      const start = i;
      while (i < len && isIdentChar(code[i])) advance(1);
      lastNonWsToken = code.slice(start, i);
      continue;
    }

    if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n") {
      lastNonWsToken = ch;
    }
    advance(1);
  }

  return { code: out, count };
}

/**
 * Vite dev plugin for `@solidjs/chaos`:
 * - Boots the in-page bridge + Shadow-DOM overlay on `?chaos=...` (or always when `autoEnable: true`)
 * - Optionally instruments `await` expressions (`awaitPoints: true`)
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

    transform(code, id) {
      if (!awaitPoints) return null;
      if (id.includes("node_modules") || id.startsWith("\0")) return null;
      const cleanId = id.split("?")[0] ?? id;
      if (!include.test(cleanId)) return null;
      const res = transformAwaitPoints(code, cleanId);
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
