import { stripVTControlCharacters } from "node:util";
import { getMarkdownTheme, UserMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Markdown, renderFakeCursor, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { autoLayer, cascadeAll, createRunView, inheritedToolExpansion, setLayer, settleRun } from "./run/run-view.js";
import { statusParts } from "./run/run-status.js";
import { formatToolDisplayName } from "./run/tool-args.js";

export type Outcome = "completed" | "failed" | "aborted";
type Result = { content: string; truncated: boolean; isError: boolean; streaming: boolean };
type Tool = { name: string; args: string; expanded: boolean; result?: Result };
export class OverlayRun {
  readonly tools = new Map<string, Tool>();
  view = createRunView(true);
  private paused = false;
  private outcome?: Outcome;

  get working() { return this.outcome === undefined; }
  body() {
    this.paused = true;
    if (this.tools.size && !this.view.touched) this.view = autoLayer(this.view, false);
  }
  start(id: string, name: string, args: string) {
    const existing = this.tools.get(id);
    if (existing) { existing.args = args; return; }
    this.tools.set(id, { name, args, expanded: inheritedToolExpansion(this.view) });
    this.paused = false;
    if (!this.view.touched) this.view = autoLayer(this.view, true);
  }
  result(id: string, name: string, result: Result) {
    if (!this.tools.has(id)) this.start(id, name, "");
    const tool = this.tools.get(id)!;
    if (!tool.result || tool.result.streaming || !result.streaming) tool.result = result;
  }
  settle(outcome: Outcome) {
    this.outcome = outcome;
    if (!this.view.touched && this.view.layer) this.view = { ...this.view, layer: false };
    this.view = settleRun(this.view);
  }
  toggle() { this.view = setLayer(this.view, !this.view.layer); }
  cascade(expanded: boolean) {
    this.view = cascadeAll(this.view, expanded);
    for (const tool of this.tools.values()) tool.expanded = expanded;
  }
  render(theme: Theme, width: number, index: number): Row[] {
    if (!this.tools.size) return [];
    const outcome = this.outcome;
    const errors = [...this.tools.values()].filter((tool) => tool.result?.isError).length;
    const inner = Math.max(1, width - 2);
    const status = statusParts(theme, {
      index, tools: this.tools.size, errors, dot: outcome || this.paused ? "dim" : "text",
      label: outcome === "aborted" ? "Cancelled" : outcome === "failed" ? "Failed" : outcome === "completed" ? "Completed" : "Working",
    }, width, inner);
    const expanded = this.view.layer;
    // RunGroup.renderFrame (Visor): two-column gutter and continuous expanded guide.
    const frame = (line: string) => truncateToWidth((expanded ? theme.fg("borderMuted", "│") : " ") + " " + line, width, "");
    const toggle = () => this.toggle();
    const rows: Row[] = [
      ...status.first(expanded ? "▾" : "▸").map((line) => ({ line, toggle })),
      ...status.rest.map((line) => ({ line: frame(line), toggle })),
    ];
    if (!expanded) return rows;
    for (const [id, tool] of this.tools) {
      const result = tool.result;
      const running = !outcome && (!result || result.streaming);
      const failed = !!result?.isError;
      const stopped = outcome && (!result || result.streaming);
      const toggle = () => { tool.expanded = !tool.expanded; this.view = { ...this.view, touched: true }; };
      // Visor tool-display.ts / formatGroupCallLine: phase glyph, bold title, muted arguments.
      const title = `${theme.fg(running ? "text" : "dim", failed ? "✗" : "●")} ${theme.fg("text", theme.bold(formatToolDisplayName(tool.name)))}`;
      rows.push({ line: frame(truncateToWidth(title + (tool.args ? theme.fg("muted", `(${tool.args})`) : ""), inner, "…")), toggle, key: id });
      const status = toolFooter(tool.name, result, running, !!stopped);
      const suffix = result?.truncated ? theme.fg("muted", " · (truncated)") : "";
      const text = [theme.fg(stopped ? "warning" : failed ? "error" : "muted", `  ${status}`) + suffix];
      if (tool.expanded && result) {
        text.push(...result.content.split("\n").map((line) => theme.fg(failed ? "error" : "muted", line.replace(/\t/g, "    "))));
      }
      rows.push(...text.flatMap((line) => wrapTextWithAnsi(line, inner).map((line) => ({ line: frame(line), toggle, key: id }))));
    }
    rows.push({ line: truncateToWidth(`${theme.fg("accent", "▴")} ${theme.fg("muted", `Collapse · Run ${index}`)}`, width, ""), toggle });
    return rows;
  }
}

// Visor tool-view.ts / groupFooter and describeGroupOutcome, adapted to BTW text previews.
function toolFooter(name: string, result: Result | undefined, running: boolean, stopped: boolean): string {
  if (stopped) return "Cancelled";
  if (running) return "running";
  const text = result?.content ?? "";
  if (result?.isError) {
    const exit = text.match(/(?:Exit code:|Command exited with code)\s*(-?\d+)/i)?.[1];
    return exit === undefined ? "✗ error" : `✗ exit ${exit}`;
  }
  if (!text.trim() || text === "(no tool output)") return "Done";
  const count = text.split("\n").filter((line) => line.trim()).length;
  switch (name) {
    case "read": return `Read ${count} ${count === 1 ? "line" : "lines"}`;
    case "write": return "Wrote file";
    case "edit": return "Applied edit";
    case "grep":
    case "find":
    case "glob": return `Found ${count} ${count === 1 ? "match" : "matches"}`;
    default: return `${count} ${count === 1 ? "line" : "lines"}`;
  }
}

export type Fold = { kind: "thinking" | "commentary"; expanded: boolean };
export type Row = { line: string; toggle?: () => void; key?: string; position?: number };
const PROMPT_ZONES = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const [fakeStart, fakeEnd] = renderFakeCursor("@").split("@");

/** Pi's prompt zones belong to the main transcript, not an embedded overlay. */
export function withoutPromptZones(line: string): string { return line.replace(PROMPT_ZONES, ""); }

/** Extract the opening ANSI background sequence for the overlay surface from the active theme. */
export function getSurfaceBg(theme: Theme): string {
  const sample = theme.bg("toolPendingBg", "\0");
  const idx = sample.indexOf("\0");
  return idx > 0 ? sample.slice(0, idx) : "";
}

/** Paint a full overlay row with a surface background, restoring it after ANSI resets without overriding child backgrounds. */
export function applySurfaceBg(line: string, bg: string): string {
  if (!bg) return line;
  const patched = line.replace(/\x1b\[([0-9;]*)m/g, (match, params: string) => {
    if (params === "") return match + bg;
    const codes = params.split(";");
    let resetsBg = false;
    for (let i = 0; i < codes.length; i++) {
      const c = Number(codes[i]);
      if (c === 0 || c === 49) {
        resetsBg = true;
      } else if (c === 48) {
        resetsBg = false;
        if (codes[i + 1] === "5") i += 2;
        else if (codes[i + 1] === "2") i += 4;
      } else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) {
        resetsBg = false;
      }
    }
    return resetsBg ? match + bg : match;
  });
  return bg + patched + "\x1b[49m";
}

/** Render a top or bottom rounded border rule with optional inline left and right labels. */
export function renderInlineBorderRule(
  width: number,
  borderless: boolean,
  leftCorner: string,
  rightCorner: string,
  leftLabel: string,
  rightLabel: string,
  paintBorder: (text: string) => string,
  surfaceBg = "",
): { line: string; rightStart: number; rightEnd: number } {
  const gutter = borderless ? 0 : 1;
  const span = Math.max(0, width - 2 * gutter);
  const capLeft = borderless ? "──" : "─";
  const capRight = borderless ? "──" : "─";
  const leftW = leftLabel ? visibleWidth(leftLabel) : 0;
  const rightW = rightLabel ? visibleWidth(rightLabel) : 0;
  const leftBlockW = leftW > 0 ? capLeft.length + 1 + leftW + 1 : 0;
  const rightBlockW = rightW > 0 ? 1 + rightW + 1 + capRight.length : 0;

  let useLeft = leftW > 0;
  let useRight = rightW > 0;
  if (useLeft && useRight && leftBlockW + rightBlockW + 1 > span) useLeft = false;
  if (useRight && rightBlockW > span) useRight = false;
  if (useLeft && !useRight && leftBlockW > span) useLeft = false;

  const lCorner = gutter ? paintBorder(leftCorner) : "";
  const rCorner = gutter ? paintBorder(rightCorner) : "";

  let middle: string;
  let rightStart = Infinity;
  let rightEnd = -1;

  if (useLeft && useRight) {
    const fill = Math.max(1, span - leftBlockW - rightBlockW);
    middle = paintBorder(`${capLeft} `) + leftLabel + paintBorder(` ${"─".repeat(fill)} `) + rightLabel + paintBorder(` ${capRight}`);
    rightStart = gutter + leftBlockW + fill + 1;
    rightEnd = rightStart + rightW;
  } else if (useLeft) {
    const fill = Math.max(0, span - leftBlockW);
    middle = paintBorder(`${capLeft} `) + leftLabel + paintBorder(` ${"─".repeat(fill)}`);
  } else if (useRight) {
    const fill = Math.max(0, span - rightBlockW);
    middle = paintBorder(`${"─".repeat(fill)} `) + rightLabel + paintBorder(` ${capRight}`);
    rightStart = gutter + fill + 1;
    rightEnd = rightStart + rightW;
  } else {
    middle = paintBorder("─".repeat(span));
  }

  const raw = lCorner + middle + rCorner;
  return { line: surfaceBg ? applySurfaceBg(raw, surfaceBg) : raw, rightStart, rightEnd };
}

/** Measure only terminal cells, preserving the native editor's focus marker in output. */
export function frameOverlayContent(
  line: string,
  width: number,
  edge: string,
  focused: boolean,
  padX = 0,
  surfaceBg = "",
): string {
  const plainCursor = (s: string) => s.replaceAll(CURSOR_MARKER, "").replaceAll(fakeStart, "").replaceAll(fakeEnd, "");
  if (!focused) line = plainCursor(line);
  let cells = visibleWidth(plainCursor(line));
  if (cells > width) {
    const marker = line.indexOf(CURSOR_MARKER);
    const column = marker < 0 ? -1 : visibleWidth(plainCursor(line.slice(0, marker)));
    line = truncateToWidth(plainCursor(line), width, "");
    // Native Editor uses padding for the end-of-line cursor; retain a marker even if an overwide row is clipped.
    if (column >= 0 && column < width) {
      const prefix = truncateToWidth(line, column, "");
      // Overwide editor rows are unstyled draft text; normal rows keep Pi's exact markers unchanged.
      if (line.startsWith(prefix)) line = prefix + CURSOR_MARKER + line.slice(prefix.length);
    }
    cells = visibleWidth(plainCursor(line));
  }
  const pad = padX > 0 ? " ".repeat(padX) : "";
  const framed = edge + pad + line + " ".repeat(Math.max(0, width - cells)) + pad + edge;
  return surfaceBg ? applySurfaceBg(framed, surfaceBg) : framed;
}

export class TranscriptViewport {
  following = true;
  private anchor?: Row;
  private offset = 0;
  reset() { this.following = true; this.anchor = undefined; this.offset = 0; }
  hold(rows: Row[], height: number) {
    const { start } = this.select(rows, height);
    this.following = false;
    this.anchor = rows[start];
  }
  scroll(rows: Row[], height: number, delta: number) {
    const { start, max } = this.select(rows, height);
    this.offset = Math.max(0, Math.min(max, start + delta));
    this.following = this.offset === max;
    this.anchor = rows[this.offset];
  }
  select(rows: Row[], height: number) {
    const max = Math.max(0, rows.length - height);
    if (this.following) this.offset = max;
    else if (this.anchor?.key) {
      let best = -1;
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].key !== this.anchor.key) continue;
        if (best < 0 || (rows[i].position ?? 0) <= (this.anchor.position ?? 0)) best = i;
      }
      if (best < 0 && this.anchor.key.includes("/")) best = rows.findIndex((row) => row.key === this.anchor!.key!.split("/")[0]);
      if (best >= 0) this.offset = best;
    }
    const start = Math.max(0, Math.min(this.offset, max));
    if (!this.anchor && !this.following) this.anchor = rows[start];
    return { start, max, visible: rows.slice(start, start + height) };
  }
}
export type DisplayEntry =
  | { type: "user-message" | "thinking" | "assistant-text"; text: string; fold?: Fold; error?: boolean; streaming?: boolean }
  | { type: "tool-call"; run?: OverlayRun }
  | { type: "turn-boundary" | "tool-result" };

function getThemeBg(theme: Theme, color: Parameters<Theme["bg"]>[0]): string {
  const sample = theme.bg(color, "\0");
  const idx = sample.indexOf("\0");
  return idx > 0 ? sample.slice(0, idx) : "";
}

function renderOverlayUserMessage(text: string, theme: Theme, markdownTheme: ReturnType<typeof getMarkdownTheme>, width: number, padX: number): string[] {
  const rendered = new UserMessageComponent(text, markdownTheme, padX).render(width).map(withoutPromptZones);
  const compact =
    rendered.length >= 3 &&
    stripVTControlCharacters(rendered[0]).trim() === "" &&
    stripVTControlCharacters(rendered[rendered.length - 1]).trim() === ""
      ? rendered.slice(1, -1)
      : rendered;
  const userBg = getThemeBg(theme, "userMessageBg");
  const bubbleBg = getThemeBg(theme, "selectedBg");
  if (!bubbleBg) return compact;
  return compact.map((line) => (userBg && line.includes(userBg) ? line.replaceAll(userBg, bubbleBg) : applySurfaceBg(line, bubbleBg)));
}

export function renderTranscript(entries: readonly (DisplayEntry & { id?: number })[], theme: Theme, width: number): Row[] {
  if (!entries.length) return [{ line: truncateToWidth(theme.fg("dim", "Ask a side question."), width, "…") }];
  const markdownTheme = getMarkdownTheme();
  const messagePad = Math.min(2, Math.max(0, Math.floor((width - 2) / 2)));
  const seen = new Set<OverlayRun>();
  const rows: Row[] = [];
  let previousVisible: DisplayEntry["type"] | undefined;
  for (const [index, entry] of entries.entries()) {
    const key = String(entry.id ?? index);
    const positions = new Map<string, number>();
    const append = (line: string, toggle?: () => void, subkey?: string) => {
      const rowKey = subkey ? `${key}/${subkey}` : key;
      const position = positions.get(rowKey) ?? 0;
      rows.push({ line, toggle, key: rowKey, position });
      positions.set(rowKey, position + Math.max(1, Array.from(stripVTControlCharacters(line).trim()).length));
    };
    let started = false;
    const add = (line: string, toggle?: () => void, subkey?: string) => {
      // Separators belong to visible blocks, not to hidden transcript entries.
      if (!started) {
        if (rows.length && rows.at(-1)?.line !== "") {
          if (entry.type === "user-message") append("", undefined, "turn-gap");
          else if (previousVisible === "user-message" || (entry.type === "assistant-text" && previousVisible !== "thinking")) append("");
        }
        started = true;
        previousVisible = entry.type;
      }
      append(line, toggle, subkey);
    };
    if (entry.type === "tool-call") {
      if (!entry.run || seen.has(entry.run)) continue;
      seen.add(entry.run);
      for (const row of entry.run.render(theme, width, seen.size)) add(row.line, row.toggle, row.key);
    } else if (entry.type === "user-message") {
      for (const line of renderOverlayUserMessage(entry.text, theme, markdownTheme, width, messagePad)) add(line);
    } else if (entry.type === "thinking" || entry.type === "assistant-text") {
      const fold = entry.fold;
      const toggle = fold ? () => { fold.expanded = !fold.expanded; } : undefined;
      if (fold) {
        if (fold.kind === "thinking") {
          const dot = theme.fg(entry.streaming ? "text" : "dim", "●");
          const label = theme.fg("text", entry.streaming ? "Thinking" : "Thought");
          add(truncateToWidth(`${" ".repeat(messagePad)}${dot} ${label}`, width, ""), toggle);
        } else {
          add(theme.fg("muted", `${fold.expanded ? "▾" : "▸"} Commentary`), toggle);
        }
        if (!fold.expanded) continue;
      }
      const style = entry.type === "thinking" ? { color: (text: string) => theme.fg("thinkingText", text), italic: true }
        : entry.error ? { color: (text: string) => theme.fg("error", text) } : undefined;
      for (const line of new Markdown(entry.text, messagePad, 0, markdownTheme, style).render(width)) add(line);
    }
  }
  return rows;
}
