// Adapted from pi-visor 0.2.3; MIT, see ../../LICENSE.visor.
/**
 * Stage V2 · expansion semantics for one Run (architecture v3 §3). Pure state; the view draws it.
 *
 * Parent layer  : `layer` — Run header click, Collapse row, `/visor open|close|toggle`.
 * Child layer   : per-tool `expanded`, owned by the tool view and never touched by the parent.
 * Global cascade: `cascade` — Ctrl+O sets both layers; tools added later inherit the explicit value.
 *
 * Automatic body/tool transitions change only the parent. Settlement preserves the layer.
 */
export interface RunViewState {
  /** Parent layer. */
  layer: boolean;
  /** Historical default collapse has no reason; only a body collapse permits an automatic reopen. */
  closedBy?: "body" | "manual";
  /** Last explicit global value (Ctrl+O), inherited by tools added afterwards; undefined if never set. */
  cascade?: boolean;
  /** Set by explicit user action on this Run. */
  touched: boolean;
  /** Settlement has been applied. */
  settled: boolean;
}

export function createRunView(live: boolean): RunViewState {
  // Running Runs open by default. History is always rebuilt collapsed by the caller.
  return { layer: live, cascade: undefined, touched: false, settled: false };
}

/** Header or Collapse click. Child states are not modified. */
export function setLayer(state: RunViewState, layer: boolean): RunViewState {
  return { ...state, layer, closedBy: layer ? undefined : "manual", touched: true };
}

/** Ctrl+O: both layers take the same explicit value, and the value is remembered for new tools. */
export function cascadeAll(state: RunViewState, expanded: boolean): RunViewState {
  return { ...setLayer(state, expanded), cascade: expanded };
}

/** Initial expansion for a tool joining this Run: the remembered Ctrl+O value, or collapsed. */
export function inheritedToolExpansion(state: RunViewState): boolean {
  return state.cascade ?? false;
}

export function autoLayer(state: RunViewState, layer: boolean): RunViewState {
  if (layer) return state.closedBy === "body" ? { ...state, layer: true, closedBy: undefined } : state;
  if (state.closedBy === "manual" || state.closedBy === "body") return state;
  return { ...state, layer: false, closedBy: "body" };
}

export function settleRun(state: RunViewState): RunViewState {
  return state.settled ? state : { ...state, settled: true };
}
