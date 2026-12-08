import { DEV, getOwner, type Owner } from "@solidjs/signals";

type EffectFn = (val: unknown, prev: unknown) => unknown;

interface EffectLike extends Owner {
  _effectFn?: EffectFn;
}

export interface EffectOwnerTracker {
  /**
   * Returns the current reactive owner, or the enclosing `Effect` owner when
   * executing inside a Solid 2.0 `createEffect(compute, effect)` callback
   * (where `getOwner()` is intentionally `null`).
   */
  getEffectiveOwner(): Owner | null;
  restore(): void;
}

/**
 * Hooks `DEV.hooks.onOwner` to track which `Effect` owner is currently running
 * its imperative callback (`_effectFn`). Preserves `_effectFn.length` so
 * Solid's attribution copy-effect heuristics remain unchanged, and unwraps all
 * patched nodes on `restore()`.
 */
export function installEffectOwnerTracker(): EffectOwnerTracker {
  const effectStack: Owner[] = [];
  const wrappedEffects: Array<{ node: EffectLike; orig: EffectFn; wrapped: EffectFn }> = [];
  const prevOnOwner = DEV?.hooks.onOwner;
  let restored = false;

  if (DEV) {
    DEV.hooks.onOwner = (owner: Owner) => {
      const node = owner as EffectLike;
      if (!restored && typeof node._effectFn === "function") {
        const orig = node._effectFn;
        const wrapped: EffectFn = function (this: unknown, val: unknown, prev: unknown) {
          effectStack.push(owner);
          try {
            return orig.call(this, val, prev);
          } finally {
            effectStack.pop();
          }
        };
        // Preserve function arity for Solid's attribution heuristics (`_effectFn.length`).
        Object.defineProperty(wrapped, "length", { value: orig.length });
        node._effectFn = wrapped;
        wrappedEffects.push({ node, orig, wrapped });
      }
      prevOnOwner?.(owner);
    };
  }

  return {
    getEffectiveOwner(): Owner | null {
      return getOwner() ?? (effectStack.length > 0 ? effectStack[effectStack.length - 1]! : null);
    },
    restore() {
      if (restored) return;
      restored = true;
      if (DEV) {
        DEV.hooks.onOwner = prevOnOwner;
      }
      for (const entry of wrappedEffects) {
        if (entry.node._effectFn === entry.wrapped) {
          entry.node._effectFn = entry.orig;
        }
      }
      wrappedEffects.length = 0;
      effectStack.length = 0;
    }
  };
}
