// Adapted from pi-visor 0.2.3; MIT, see ../../LICENSE.visor.
import type { Theme as RunTheme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/**
 * Gate 1 (A): header row 1 is `▸|▾ ● Run N · <status>`; row 2 is the metadata line.
 * `label` is the already-derived status word from run-model (never inferred from tool errors).
 */
export interface RunStatus {
  index: number;
  /** Working, Waiting for permission, Waiting for answer, Completed, Failed, Cancelled, Interrupted. */
  label: string;
  dot: "text" | "dim";
  tools: number;
  errors: number;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Row 1 depends on the arrow alone; the rows after it are the same wherever the block is drawn. */
export interface StatusParts { first(arrow: string): string[]; rest: string[] }

function metaSegments(t: RunTheme, status: RunStatus) {
  return [t.fg("muted", plural(status.tools, "tool", "tools")),
    ...(status.errors ? [t.fg("error", plural(status.errors, "error", "errors"))] : [])];
}

/** The unframed block, with row 1 left open on its arrow so header and footer share the rest. */
export function statusParts(t: RunTheme, status: RunStatus, width: number, restWidth = width): StatusParts {
  const w = Math.max(1, width);
  const rw = Math.max(1, restWidth);
  const title = t.fg("text", t.bold(`Run ${status.index}${status.label ? ` · ${status.label}` : ""}`));
  const dot = status.label === "Failed" ? t.fg("dim", "✗") : t.fg(status.dot, "●");
  // Wall-clock presentation belongs to the user message; this header only shows Run facts.
  const first = (arrow: string): string[] => [truncateToWidth(t.fg("accent", arrow) + " " + dot + " " + title, w, "…")];

  const room = Math.max(1, rw - 2);
  const row = metaSegments(t, status).join(t.fg("muted", " · "));
  return { first, rest: wrapTextWithAnsi(row, room) };
}
