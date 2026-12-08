import type { Owner } from "@solidjs/signals";
import type { Resource, ResourceKind } from "./types.js";
import { formatOwnerPath } from "./stack.js";

export class ResourceLedger {
  private nextId = 1;
  private active = new Map<number, Resource>();
  private keyIndex = new Map<string, number>();

  register(
    kind: ResourceKind,
    label: string,
    site: string,
    stack: string,
    owner: Owner | null,
    dedupeKey?: string
  ): number {
    if (dedupeKey !== undefined) {
      const existing = this.keyIndex.get(dedupeKey);
      if (existing !== undefined) return existing;
    }
    const id = this.nextId++;
    const resource: Resource = {
      id,
      kind,
      label,
      site,
      owner,
      ownerPath: formatOwnerPath(owner),
      stack
    };
    this.active.set(id, resource);
    if (dedupeKey !== undefined) {
      this.keyIndex.set(dedupeKey, id);
    }
    return id;
  }

  release(id: number): void {
    if (!this.active.delete(id)) return;
    for (const [k, v] of this.keyIndex) {
      if (v === id) {
        this.keyIndex.delete(k);
        break;
      }
    }
  }

  releaseByKey(dedupeKey: string): void {
    const id = this.keyIndex.get(dedupeKey);
    if (id !== undefined) {
      this.keyIndex.delete(dedupeKey);
      this.active.delete(id);
    }
  }

  snapshot(allowLeak?: (resource: Resource) => boolean): Resource[] {
    const list: Resource[] = [];
    for (const res of this.active.values()) {
      if (allowLeak && allowLeak(res)) continue;
      list.push(res);
    }
    return list;
  }

  clear(): void {
    this.active.clear();
    this.keyIndex.clear();
  }
}
