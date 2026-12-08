import { OBSERVE, type Owner } from "@solidjs/signals";

/** Extract the first non-chaos stack frame as a concise call-site string. */
export function captureSite(skipFrames = 1): { site: string; stack: string } {
  const err = new Error();
  const raw = err.stack ?? "";
  const lines = raw.split("\n").slice(1 + skipFrames);
  const filtered = lines.filter(
    line =>
      !line.includes("/packages/chaos/src/") &&
      !line.includes("/@solidjs/chaos/") &&
      !line.includes("\\packages\\chaos\\src\\") &&
      !line.includes("/packages/signals/src/") &&
      !line.includes("/@solidjs/signals/") &&
      !line.includes("\\packages\\signals\\src\\")
  );
  const first = (filtered[0] ?? lines[0] ?? "unknown").trim().replace(/^at\s+/, "");
  return {
    site: first,
    stack: filtered
      .slice(0, 6)
      .map(l => l.trim())
      .join("\n")
  };
}

/** Resolve a readable owner path via Solid 2.0's OBSERVE channel when available. */
export function formatOwnerPath(owner: Owner | null): string {
  if (!owner) return "<unowned>";
  if (OBSERVE?.ownerPath) {
    const path = OBSERVE.ownerPath(owner);
    if (path && path.length > 0) return path.join(" > ");
  }
  return (owner as { name?: string }).name ?? "<owner>";
}
