import {
  buildSessionContext,
  copyToClipboard,
  createAgentSession,
  createExtensionRuntime,
  getAgentDir,
  getMarkdownTheme,
  CustomEditor,
  SettingsManager,
  ModelRuntime,
  SessionManager,
  type AgentSession,
  type CreateAgentSessionOptions,
  type AgentSessionEvent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type KeybindingsManager,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import {
  type AssistantMessage,
  type Message,
  type ThinkingLevel as AiThinkingLevel,
  type UserMessage,
} from "@earendil-works/pi-ai";
import {
  Box,
  Container,
  type Component,
  Key,
  Input,
  Markdown,
  Text,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Focusable,
  type KeyId,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { loadBtwExtensionResources, readBtwExtensionSources, readBtwWorkspaceMode } from "./btw-extension-tools.js";
import { createBtwSshWorkspace, type BtwSshWorkspace } from "./btw-ssh-workspace.js";

import { OverlayRun, renderTranscript, TranscriptViewport, frameOverlayContent, getSurfaceBg, renderInlineBorderRule, type Fold, type Row } from "./overlay-transcript.js";
import { toolArgSummary } from "./run/tool-args.js";

export const BTW_COMMANDS = [
  { name: "btw", description: "Continue a side conversation in a focused BTW modal. Add --save to also persist a visible note." },
  { name: "side", description: "Alias for /btw: continue a side conversation in a focused BTW modal." },
  { name: "btw:tangent", description: "Start or continue a contextless BTW tangent in the focused BTW modal." },
  { name: "btw:ask", description: "Ask a read-only side question: inherits main-session context but exposes only read/grep/find/ls tools." },
  { name: "btw:new", description: "Start a fresh BTW thread with main-session context. Optionally ask the first question immediately." },
  { name: "btw:clear", description: "Dismiss the BTW modal/widget and clear the current thread." },
  { name: "btw:copy", description: "Copy the last BTW answer to the clipboard. Add --all to copy the whole thread." },
  { name: "btw:compact", description: "Compact the BTW sub-session context. Optionally pass instructions for the summary." },
  { name: "btw:inject", description: "Inject the full BTW thread into the main agent as a user message." },
  { name: "btw:summarize", description: "Summarize the BTW thread, then inject the summary into the main agent." },
  { name: "btw:model", description: "Show, set, or clear the BTW-only model override." },
  { name: "btw:thinking", description: "Choose, set, or clear the BTW-only thinking override." },
  { name: "btw:width", description: "Choose the BTW overlay width, or use narrow, medium, wide, or full." },
] as const;

const BTW_MESSAGE_TYPE = "btw-note";
const BTW_ENTRY_TYPE = "btw-thread-entry";
const BTW_RESET_TYPE = "btw-thread-reset";
const BTW_MODEL_OVERRIDE_TYPE = "btw-model-override";
const BTW_THINKING_OVERRIDE_TYPE = "btw-thinking-override";
const BTW_DEFAULT_FOCUS_SHORTCUTS: readonly KeyId[] = process.platform === "darwin"
  ? [Key.super("/"), Key.alt("/"), Key.ctrlAlt("w")]
  : [Key.alt("/"), Key.super("/"), Key.ctrlAlt("w")];
const BTW_FOCUS_KEYS_ENV = "PI_BTW_FOCUS_KEYS";
const BTW_FOCUS_MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);
// Mirrors the SpecialKey union in @earendil-works/pi-tui keys.d.ts (lower-cased).
const BTW_FOCUS_SPECIAL_KEYS = new Set([
  "escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert", "clear",
  "home", "end", "pageup", "pagedown", "up", "down", "left", "right",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
]);
// Symbols from the SymbolKey union (letters/digits are matched directly).
const BTW_FOCUS_SYMBOL_KEYS = new Set([
  "`", "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/", "!", "@", "#", "$", "%", "^", "&", "*",
  "(", ")", "_", "+", "|", "~", "{", "}", ":", "<", ">", "?",
]);

/**
 * Resolve the BTW overlay focus-toggle shortcuts.
 *
 * Users whose window manager or terminal claims the default shortcuts can override them by
 * setting PI_BTW_FOCUS_KEYS to a comma-separated list of pi-tui key identifiers
 * (e.g. "ctrl+/,ctrl+alt+b"). Blank, duplicate, or unparseable entries are ignored; if no
 * usable entries remain, the defaults are kept so focus toggling never becomes impossible.
 */
export function resolveBtwFocusShortcuts(env: NodeJS.ProcessEnv = process.env): KeyId[] {
  const raw = env[BTW_FOCUS_KEYS_ENV];
  if (typeof raw !== "string" || raw.trim() === "") {
    return [...BTW_DEFAULT_FOCUS_SHORTCUTS];
  }

  const seen = new Set<string>();
  const shortcuts: KeyId[] = [];
  for (const part of raw.split(",")) {
    const candidate = part.trim().toLowerCase();
    if (!candidate || seen.has(candidate) || !isValidFocusShortcut(candidate)) {
      continue;
    }
    seen.add(candidate);
    shortcuts.push(candidate as KeyId);
  }

  return shortcuts.length > 0 ? shortcuts : [...BTW_DEFAULT_FOCUS_SHORTCUTS];
}

/**
 * Validate a candidate against the pi-tui KeyId grammar: zero or more distinct recognized
 * modifiers followed by exactly one base key (letter, digit, symbol, or named special key).
 * Rejects typos like "cmd+/" or "control+x" and duplicate/empty segments.
 */
export function isValidFocusShortcut(candidate: string): boolean {
  const segments = candidate.split("+");
  const base = segments.pop();
  if (base === undefined || !isValidFocusBaseKey(base)) {
    return false;
  }

  const seen = new Set<string>();
  for (const segment of segments) {
    if (!BTW_FOCUS_MODIFIERS.has(segment) || seen.has(segment)) {
      return false;
    }
    seen.add(segment);
  }

  return true;
}

function isValidFocusBaseKey(base: string): boolean {
  if (base.length === 1) {
    return /[a-z0-9]/.test(base) || BTW_FOCUS_SYMBOL_KEYS.has(base);
  }
  return BTW_FOCUS_SPECIAL_KEYS.has(base);
}

function formatFocusShortcutLabel(shortcut: KeyId): string {
  return shortcut
    .split("+")
    .map((segment) => {
      switch (segment) {
        case "ctrl":
          return "Ctrl";
        case "alt":
          return "Alt";
        case "shift":
          return "Shift";
        case "super":
          return "Super";
        default:
          return segment.length === 1 ? segment.toUpperCase() : segment;
      }
    })
    .join("+");
}

export function describeFocusShortcuts(shortcuts: readonly KeyId[]): string {
  const labels = shortcuts.map(formatFocusShortcutLabel);
  if (labels.length <= 1) {
    return labels[0] ?? "";
  }
  return `${labels.slice(0, -1).join(", ")} or ${labels[labels.length - 1]}`;
}

const BTW_FOCUS_SHORTCUTS: readonly KeyId[] = resolveBtwFocusShortcuts();

function matchesBtwFocusShortcut(data: string): boolean {
  return BTW_FOCUS_SHORTCUTS.some((shortcut) => matchesKey(data, shortcut));
}

const BTW_WIDTHS = {
  narrow: { label: "Narrow · 50%", width: "50%" },
  medium: { label: "Medium · 70%", width: "70%" },
  wide: { label: "Wide · 90%", width: "90%" },
  full: { label: "Full width · 100%", width: "100%" },
} as const;
type BtwOverlayWidthMode = keyof typeof BTW_WIDTHS;


const BTW_SYSTEM_PROMPT = [
  "You are having an aside conversation with the user, separate from their main working session.",
  "If main session messages are provided, they are for context only — that work is being handled by another agent.",
  "If no main session messages are provided, treat this as a fully contextless tangent thread and rely only on the user's words plus your general instructions.",
  "Focus on answering the user's side questions, helping them think through ideas, or planning next steps.",
  "Do not act as if you need to continue unfinished work from the main session unless the user explicitly asks you to prepare something for injection back to it.",
].join(" ");

const BTW_SUMMARIZE_SYSTEM_PROMPT =
  "Summarize the side conversation concisely. Preserve key decisions, plans, insights, risks, and action items. Output only the summary.";

const BTW_CONTINUE_THREAD_USER_TEXT = "[The following is a separate side conversation. Continue this thread.]";
const BTW_CONTINUE_THREAD_ASSISTANT_TEXT = "Understood, continuing our side conversation.";

type SessionThinkingLevel = "off" | AiThinkingLevel;
type BtwThreadMode = "contextual" | "tangent" | "readonly";
type SessionModel = NonNullable<ExtensionCommandContext["model"]>;
/**
 * Loose model reference parsed from `/btw:model <provider> <id> <api>` and persisted to
 * session entries. Resolved to a full SessionModel via ctx.modelRegistry.find(...).
 */
type BtwModelRef = Pick<SessionModel, "provider" | "id" | "api">;

type BtwDetails = {
  question: string;
  thinking: string;
  answer: string;
  provider: string;
  model: string;
  api: string;
  thinkingLevel: SessionThinkingLevel;
  timestamp: number;
  usage?: AssistantMessage["usage"];
  workspaceIdentity?: string;
};

type ParsedBtwArgs = {
  question: string;
  save: boolean;
};

type SaveState = "not-saved" | "saved" | "queued";

type BtwResetDetails = {
  timestamp: number;
  mode?: BtwThreadMode;
};

type BtwModelOverrideDetails =
  | ({ timestamp: number; action: "set" } & Pick<SessionModel, "provider" | "id" | "api">)
  | { timestamp: number; action: "clear" };

type BtwThinkingOverrideDetails =
  | { timestamp: number; action: "set"; thinkingLevel: SessionThinkingLevel }
  | { timestamp: number; action: "clear" };

type ResolvedBtwModel = {
  model: SessionModel | null;
  source: "override" | "main" | "none";
  configuredOverride: SessionModel | null;
  fallbackReason?: string;
};

type ResolvedBtwSettings = {
  model: SessionModel | null;
  modelSource: "override" | "main" | "none";
  configuredModelOverride: SessionModel | null;
  thinkingLevel: SessionThinkingLevel;
  thinkingSource: "override" | "main";
  fallbackReason?: string;
};

type BtwTurnOutcome = "completed" | "aborted" | "failed";

type BtwTranscriptEntry =
  | { id: number; turnId: number; type: "turn-boundary"; phase: "start" | "end"; outcome?: BtwTurnOutcome }
  | { id: number; turnId: number; type: "user-message"; text: string }
  | { id: number; turnId: number; type: "thinking"; text: string; streaming: boolean; fold?: Fold }
  | { id: number; turnId: number; type: "assistant-text"; text: string; streaming: boolean; fold?: Fold; error?: boolean }
  | { id: number; turnId: number; type: "tool-call"; toolCallId: string; toolName: string; args: string; run?: OverlayRun }
  | {
      id: number;
      turnId: number;
      type: "tool-result";
      toolCallId: string;
      toolName: string;
      content: string;
      truncated: boolean;
      isError: boolean;
      streaming: boolean;
    };

type BtwTranscript = BtwTranscriptEntry[];

type BtwTranscriptState = {
  entries: BtwTranscript;
  nextEntryId: number;
  nextTurnId: number;
  currentTurnId: number | null;
  displayRun?: OverlayRun;
  assistantBlocks?: Map<number, Extract<BtwTranscriptEntry, { type: "thinking" | "assistant-text" }>>;
  lastTurnId: number | null;
  toolCalls: Map<string, { turnId: number; callEntryId: number; resultEntryId?: number }>;
};

type BtwSessionRuntime = {
  session: AgentSession;
  mode: BtwThreadMode;
  subscriptions: Set<() => void>;
  sideThreadStartIndex: number;
  abortPromise?: Promise<void>;
  promptQueue: Promise<void>;
  // Set while a manual /btw:compact runs: pi rejects prompt() for the whole duration of
  // compact(), so new turns queue behind this instead of failing.
  compactionPromise?: Promise<void>;
  hasExtensions: boolean;
  // Compaction rewrites the child's message list, so the seeded offset no longer maps
  // onto the hidden thread. Handoff then falls back to the recorded exchanges.
  compacted?: boolean;
  workspace?: BtwSshWorkspace;
  workspaceIdentity: string;
};

type OverlayRuntime = {
  handle?: OverlayHandle;
  getFocusOwner?: () => "BTW" | "Main" | undefined;
  mainEditor?: Component;
  refresh?: () => void;
  close?: () => void;
  finish?: () => void;
  disposeInputHook?: () => void;
  setDraft?: (value: string) => void;
  closed?: boolean;
};

function isVisibleBtwMessage(message: { role: string; customType?: string }): boolean {
  return message.role === "custom" && message.customType === BTW_MESSAGE_TYPE;
}

function isCustomEntry(entry: unknown, customType: string): entry is { type: "custom"; customType: string; data?: unknown } {
  return !!entry && typeof entry === "object" && (entry as { type?: string }).type === "custom" && (entry as { customType?: string }).customType === customType;
}

function createBtwResourceLoader(
  ctx: ExtensionCommandContext,
  parentSystemPrompt: string,
  tools: readonly string[] | (() => readonly string[]),
  appendSystemPrompt: string[] = [BTW_SYSTEM_PROMPT],
  extensionResources?: ResourceLoader,
  workspaceLabel = `local ${ctx.cwd}`,
): ResourceLoader {
  const extensionsResult = extensionResources?.getExtensions() ?? { extensions: [], errors: [], runtime: createExtensionRuntime() };
  // Keep the parent prompt verbatim: providers such as pi-claude-bridge resolve the
  // child by finding it unchanged inside the child's prompt.
  // Preserve the parent's project/custom instructions, but override capability
  // claims in its rendered prompt and in the history seeded into this child.
  const capabilities = () => {
    const availableTools = typeof tools === "function" ? tools() : tools;
    return [
      "<btw_capabilities>",
      `Workspace for built-in file and shell tools: ${workspaceLabel}.`,
      availableTools.length > 0
        ? `Available tools in this BTW session: ${availableTools.join(", ")}.`
        : "No tools are available in this BTW session.",
      "This capability list is authoritative for this child session.",
      "Tool and skill instructions inherited from the main session may describe tools that are unavailable here.",
      "Previous tool calls in inherited conversation are historical context, not available capabilities.",
      "Only call tools listed above; do not infer additional tools from the main session.",
      "</btw_capabilities>",
    ].join("\n");
  };

  const resourceLoader: ResourceLoader = {
    getExtensions: () => extensionsResult,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => parentSystemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [...appendSystemPrompt, capabilities()],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async (_options) => {},
  };

  return resourceLoader;
}

async function createBtwModelRuntimeOptions(
  ctx: ExtensionCommandContext,
  model: SessionModel,
  existingRuntime?: ModelRuntime,
): Promise<Pick<CreateAgentSessionOptions, "modelRuntime">> {
  const nativeProvider = ctx.modelRegistry.getRegisteredNativeProvider(model.provider);
  const providerConfig = ctx.modelRegistry.getRegisteredProviderConfig(model.provider);
  const hasRuntimeApiKey = ctx.modelRegistry.getProviderAuthStatus(model.provider).source === "runtime";

  if (!nativeProvider && !providerConfig && !hasRuntimeApiKey) {
    return {};
  }

  const modelRuntime = existingRuntime ?? await ModelRuntime.create({ allowModelNetwork: false });
  if (nativeProvider) {
    modelRuntime.registerNativeProvider(nativeProvider);
  } else if (providerConfig) {
    modelRuntime.registerProvider(model.provider, providerConfig);
  }
  await modelRuntime.refresh({ allowNetwork: false });

  // --api-key is stored only in the parent runtime.
  if (hasRuntimeApiKey) {
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (auth.ok && auth.apiKey) {
      await modelRuntime.setRuntimeApiKey(model.provider, auth.apiKey);
    }
  }

  return { modelRuntime };
}

function hasResolvedAuthValues(values?: Record<string, string | null | undefined>): boolean {
  return !!values && Object.values(values).some((value) => typeof value === "string" && value.length > 0);
}

function hasUsableModelAuth(
  ctx: ExtensionCommandContext,
  model: SessionModel,
  auth: Awaited<ReturnType<ExtensionCommandContext["modelRegistry"]["getApiKeyAndHeaders"]>>,
): boolean {
  if (!auth.ok) {
    return false;
  }

  return (
    !!auth.apiKey ||
    hasResolvedAuthValues(auth.headers) ||
    hasResolvedAuthValues(auth.env) ||
    ctx.modelRegistry.hasConfiguredAuth(model)
  );
}

function extractText(parts: AssistantMessage["content"], type: "text" | "thinking"): string {
  const chunks: string[] = [];

  for (const part of parts) {
    if (type === "text" && part.type === "text") {
      chunks.push(part.text);
    } else if (type === "thinking" && part.type === "thinking") {
      chunks.push(part.thinking);
    }
  }

  return chunks.join("\n").trim();
}

function extractAnswer(message: AssistantMessage): string {
  return extractText(message.content, "text") || "(No text response)";
}

function extractThinking(message: AssistantMessage): string {
  return extractText(message.content, "thinking");
}

function parseBtwArgs(args: string): ParsedBtwArgs {
  const save = /(?:^|\s)(?:--save|-s)(?=\s|$)/.test(args);
  const question = args.replace(/(?:^|\s)(?:--save|-s)(?=\s|$)/g, " ").trim();
  return { question, save };
}

function parseBtwModelArgs(args: string):
  | { action: "show" }
  | { action: "clear" }
  | { action: "set"; model: BtwModelRef }
  | { action: "invalid"; message: string } {
  const trimmed = args.trim();
  if (!trimmed) {
    return { action: "show" };
  }

  if (trimmed === "clear") {
    return { action: "clear" };
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length !== 3) {
    return { action: "invalid", message: "Usage: /btw:model <provider> <model> <api> | clear" };
  }

  const [provider, id, api] = parts;
  return { action: "set", model: { provider, id, api } as BtwModelRef };
}

function parseBtwThinkingArgs(args: string):
  | { action: "show" }
  | { action: "clear" }
  | { action: "set"; thinkingLevel: SessionThinkingLevel } {
  const trimmed = args.trim();
  if (!trimmed) {
    return { action: "show" };
  }

  if (trimmed === "clear") {
    return { action: "clear" };
  }

  return { action: "set", thinkingLevel: trimmed as SessionThinkingLevel };
}

function formatModelRef(model: Pick<SessionModel, "provider" | "id" | "api">): string {
  return `${model.provider}/${model.id} (${model.api})`;
}

/**
 * Tool surfaces keyed by BTW mode. Read-only mode exposes only pi's built-in
 * read-only tools so the child session cannot mutate the workspace; every other
 * mode matches pi's default coding-agent toolset (read/bash/edit/write).
 */
const BTW_TOOLS_BY_MODE: Record<BtwThreadMode, readonly string[]> = {
  contextual: ["read", "bash", "edit", "write"],
  tangent: ["read", "bash", "edit", "write"],
  readonly: ["read", "grep", "find", "ls"],
};

function withoutParentToolDeclarations(message: Message): Message {
  if ((message as { role: string }).role !== "system") return message;
  const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message as Message & {
    toolsAdded?: unknown;
    toolsRemoved?: unknown;
  };
  return rest as Message;
}

function buildBtwSeedState(
  ctx: ExtensionCommandContext,
  thread: BtwDetails[],
  mode: BtwThreadMode,
  sessionModel: SessionModel | null,
): { messages: Message[]; sideThreadStartIndex: number } {
  const messages: Message[] = [];

  if (mode === "contextual" || mode === "readonly") {
    try {
      messages.push(
        ...(buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages as Message[]).filter(
          (message) => !isVisibleBtwMessage(message),
        ).map(withoutParentToolDeclarations),
      );
    } catch {
      messages.push(
        ...ctx.sessionManager.getEntries().flatMap((entry) => {
          if (!entry || typeof entry !== "object") {
            return [];
          }

          const message = entry as unknown as Partial<Message> & { role?: string; customType?: string; content?: unknown };
          if (typeof message.role !== "string" || !Array.isArray(message.content)) {
            return [];
          }

          return isVisibleBtwMessage({ role: message.role, customType: message.customType })
            ? []
            : [withoutParentToolDeclarations(message as Message)];
        }),
      );
    }
  }

  const sideThreadStartIndex = messages.length;

  if (thread.length > 0) {
    messages.push(
      {
        role: "user",
        content: [{ type: "text", text: BTW_CONTINUE_THREAD_USER_TEXT }],
        timestamp: Date.now(),
      },
      {
        role: "assistant",
        content: [{ type: "text", text: BTW_CONTINUE_THREAD_ASSISTANT_TEXT }],
        provider: sessionModel?.provider ?? "unknown",
        model: sessionModel?.id ?? "unknown",
        api: sessionModel?.api ?? "openai-responses",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      },
    );

    for (const entry of thread) {
      messages.push(
        {
          role: "user",
          content: [{ type: "text", text: entry.question }],
          timestamp: entry.timestamp,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: entry.answer }],
          provider: entry.provider,
          model: entry.model,
          api: entry.api || sessionModel?.api || ctx.model?.api || "openai-responses",
          usage:
            entry.usage ?? {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          stopReason: "stop",
          timestamp: entry.timestamp,
        },
      );
    }
  }

  return {
    messages,
    sideThreadStartIndex,
  };
}

export function createEmptyTranscriptState(): BtwTranscriptState {
  return {
    entries: [],
    nextEntryId: 1,
    nextTurnId: 1,
    currentTurnId: null,
    lastTurnId: null,
    toolCalls: new Map(),
  };
}

function appendTranscriptEntry<T extends BtwTranscriptEntry>(
  state: BtwTranscriptState,
  entry: Omit<T, "id">,
): T {
  const nextEntry = { ...entry, id: state.nextEntryId++ } as T;
  state.entries.push(nextEntry);
  return nextEntry;
}

function ensureTranscriptTurn(state: BtwTranscriptState): number {
  if (state.currentTurnId !== null) {
    return state.currentTurnId;
  }

  const turnId = state.nextTurnId++;
  state.currentTurnId = turnId;
  state.lastTurnId = turnId;
  appendTranscriptEntry(state, { type: "turn-boundary", turnId, phase: "start" } as Omit<Extract<BtwTranscriptEntry, { type: "turn-boundary" }>, "id">);
  return turnId;
}

function finishTranscriptTurn(
  state: BtwTranscriptState,
  turnId?: number | null,
  outcome: BtwTurnOutcome = "completed",
): void {
  const resolvedTurnId = turnId ?? state.currentTurnId;
  if (resolvedTurnId === null || resolvedTurnId === undefined) {
    return;
  }

  const endBoundary = state.entries.find(
    (entry): entry is Extract<BtwTranscriptEntry, { type: "turn-boundary" }> =>
      entry.turnId === resolvedTurnId && entry.type === "turn-boundary" && entry.phase === "end",
  );
  if (endBoundary) {
    endBoundary.outcome = outcome;
  } else {
    appendTranscriptEntry(state, {
      type: "turn-boundary",
      turnId: resolvedTurnId,
      phase: "end",
      outcome,
    } as Omit<Extract<BtwTranscriptEntry, { type: "turn-boundary" }>, "id">);
  }

  for (const entry of state.entries) {
    if (entry.turnId !== resolvedTurnId) {
      continue;
    }

    if (entry.type === "thinking" || entry.type === "assistant-text" || entry.type === "tool-result") {
      entry.streaming = false;
    }
  }

  state.lastTurnId = resolvedTurnId;
  if (state.currentTurnId === resolvedTurnId) {
    state.currentTurnId = null;
  }
}

function findLatestTranscriptEntry<TType extends BtwTranscriptEntry["type"]>(
  state: BtwTranscriptState,
  turnId: number,
  type: TType,
): Extract<BtwTranscriptEntry, { type: TType }> | undefined {
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const entry = state.entries[i];
    if (entry.turnId === turnId && entry.type === type) {
      return entry as Extract<BtwTranscriptEntry, { type: TType }>;
    }
  }

  return undefined;
}

function ensureTranscriptTurnForUserMessage(state: BtwTranscriptState): number {
  if (state.currentTurnId !== null) {
    const currentAssistant = findLatestTranscriptEntry(state, state.currentTurnId, "assistant-text");
    if (currentAssistant && !currentAssistant.streaming) {
      finishTranscriptTurn(state, state.currentTurnId);
    }
  }

  return ensureTranscriptTurn(state);
}

function extractMessageText(message: { content?: string | AssistantMessage["content"] | UserMessage["content"] }): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  if (!Array.isArray(message.content)) {
    return "";
  }
  return message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function upsertUserMessageEntry(state: BtwTranscriptState, turnId: number, text: string): void {
  if (!text) {
    return;
  }

  const existing = findLatestTranscriptEntry(state, turnId, "user-message");
  if (existing) {
    existing.text = text;
    return;
  }

  appendTranscriptEntry(state, { type: "user-message", turnId, text } as Omit<Extract<BtwTranscriptEntry, { type: "user-message" }>, "id">);
}

function upsertTranscriptTextEntry(
  state: BtwTranscriptState,
  turnId: number,
  type: "thinking" | "assistant-text",
  text: string,
  streaming: boolean,
): void {
  if (!text) {
    return;
  }

  const existing = findLatestTranscriptEntry(state, turnId, type);
  if (existing) {
    existing.text = text;
    existing.streaming = streaming;
    return;
  }

  appendTranscriptEntry<Extract<BtwTranscriptEntry, { type: "thinking" | "assistant-text" }>>(state, {
    type, turnId, text, streaming,
    fold: type === "thinking" ? { kind: "thinking", expanded: false } : undefined,
  });
}

function summarizeToolResult(value: unknown, maxLength = 400): { content: string; truncated: boolean } {
  let content = "";

  if (value && typeof value === "object") {
    const toolValue = value as {
      content?: Array<{ type?: string; text?: string }>;
      error?: unknown;
      message?: unknown;
    };

    if (Array.isArray(toolValue.content)) {
      content = toolValue.content
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text ?? "")
        .join("\n")
        .trim();
    }

    if (!content && typeof toolValue.error === "string") {
      content = toolValue.error;
    }

    if (!content && typeof toolValue.message === "string") {
      content = toolValue.message;
    }
  }

  if (!content) {
    if (typeof value === "string") {
      content = value;
    } else if (value !== undefined) {
      try {
        content = JSON.stringify(value, null, 2);
      } catch {
        content = String(value);
      }
    }
  }

  if (!content) {
    content = "(no tool output)";
  }

  const truncated = content.length > maxLength;
  return {
    content: truncated ? `${content.slice(0, maxLength - 3)}...` : content,
    truncated,
  };
}

function ensureToolCallEntry(
  state: BtwTranscriptState,
  turnId: number,
  toolCallId: string,
  toolName: string,
  args: string,
): { turnId: number; callEntryId: number; resultEntryId?: number } {
  const existing = state.toolCalls.get(toolCallId);
  if (existing) {
    return existing;
  }

  const callEntry = appendTranscriptEntry(state, {
    type: "tool-call",
    turnId,
    toolCallId,
    toolName,
    args,
    run: state.displayRun,
  } as Omit<Extract<BtwTranscriptEntry, { type: "tool-call" }>, "id">);
  const record = { turnId, callEntryId: callEntry.id };
  state.toolCalls.set(toolCallId, record);
  return record;
}

function upsertToolResultEntry(
  state: BtwTranscriptState,
  turnId: number,
  toolCallId: string,
  toolName: string,
  content: string,
  truncated: boolean,
  isError: boolean,
  streaming: boolean,
): void {
  const toolCall = ensureToolCallEntry(state, turnId, toolCallId, toolName, "");
  state.displayRun?.result(toolCallId, toolName, { content, truncated, isError, streaming });
  const existing =
    toolCall.resultEntryId !== undefined
      ? state.entries.find((entry) => entry.id === toolCall.resultEntryId && entry.type === "tool-result")
      : undefined;

  if (existing && existing.type === "tool-result") {
    existing.content = content;
    existing.truncated = truncated;
    existing.isError = isError;
    existing.streaming = streaming;
    return;
  }

  const resultEntry = appendTranscriptEntry(state, {
    type: "tool-result",
    turnId,
    toolCallId,
    toolName,
    content,
    truncated,
    isError,
    streaming,
  } as Omit<Extract<BtwTranscriptEntry, { type: "tool-result" }>, "id">);
  toolCall.resultEntryId = resultEntry.id;
}

function applyAssistantMessageToTranscript(
  state: BtwTranscriptState,
  turnId: number,
  message: AssistantMessage,
  streaming: boolean,
  update?: Extract<AgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"],
): void {
  const blocks = state.assistantBlocks ??= new Map();
  if (!streaming) {
    for (const entry of blocks.values()) entry.streaming = false;
  }
  const firstCall = message.content.findIndex((part) => part.type === "toolCall");
  const toolRound = firstCall >= 0 || message.stopReason === "toolUse";
  for (const [index, part] of message.content.entries()) {
    if (part.type !== "text" && part.type !== "thinking") continue;
    const text = part.type === "text" ? part.text : part.thinking;
    if (!text.trim()) continue;
    const type = part.type === "thinking" ? "thinking" : "assistant-text";
    let entry = blocks.get(index);
    const first = !entry || entry.type !== type;
    if (!entry || entry.type !== type) {
      entry = appendTranscriptEntry(state, { turnId, type, text, streaming: false });
      blocks.set(index, entry);
    }
    entry.text = text;
    // Thinking is block-scoped; later text/tool deltas do not restart it.
    if (type !== "thinking") entry.streaming = streaming;
    else if (streaming && update && "contentIndex" in update && update.contentIndex === index) {
      if (update.type === "thinking_start" || update.type === "thinking_delta") entry.streaming = true;
      else if (update.type === "thinking_end") entry.streaming = false;
    }
    // Only a concrete following call identifies the leading prose as commentary.
    // Text after a call stays visible, but is not a final-answer signal for this tool round.
    if (type === "thinking" || (firstCall >= 0 && index < firstCall)) {
      entry.fold ??= { kind: type === "thinking" ? "thinking" : "commentary", expanded: false };
    } else {
      const wasCommentary = !!entry.fold;
      entry.fold = undefined;
      // A text block with no observed tool intent is provisional visible prose.
      // It can become commentary later if this same assistant message emits a call.
      if (!toolRound && (first || wasCommentary)) state.displayRun?.body();
    }
  }
}

export function applyTranscriptEvent(state: BtwTranscriptState, event: AgentSessionEvent): void {
  switch (event.type) {
    case "turn_start": {
      ensureTranscriptTurn(state);
      return;
    }
    case "message_start": {
      if (event.message.role === "user") {
        const turnId = ensureTranscriptTurnForUserMessage(state);
        upsertUserMessageEntry(state, turnId, extractMessageText(event.message));
        return;
      }

      if (event.message.role === "assistant") {
        state.assistantBlocks = new Map();
        const turnId = ensureTranscriptTurn(state);
        applyAssistantMessageToTranscript(state, turnId, event.message, true);
      }
      return;
    }
    case "message_update": {
      if (event.message.role !== "assistant") {
        return;
      }

      const turnId = ensureTranscriptTurn(state);
      applyAssistantMessageToTranscript(state, turnId, event.message, true, event.assistantMessageEvent);
      return;
    }
    case "message_end": {
      if (event.message.role === "user") {
        const turnId = ensureTranscriptTurnForUserMessage(state);
        upsertUserMessageEntry(state, turnId, extractMessageText(event.message));
        return;
      }

      if (event.message.role === "assistant") {
        const turnId = ensureTranscriptTurn(state);
        applyAssistantMessageToTranscript(state, turnId, event.message, false);
      }
      return;
    }
    case "tool_execution_start": {
      const turnId = ensureTranscriptTurn(state);
      const args = toolArgSummary(event.toolName, event.args ?? {});
      state.displayRun?.start(event.toolCallId, event.toolName, args);
      ensureToolCallEntry(state, turnId, event.toolCallId, event.toolName, args);
      return;
    }
    case "tool_execution_update": {
      const turnId = state.toolCalls.get(event.toolCallId)?.turnId ?? ensureTranscriptTurn(state);
      const result = summarizeToolResult(event.partialResult);
      upsertToolResultEntry(
        state,
        turnId,
        event.toolCallId,
        event.toolName,
        result.content,
        result.truncated,
        false,
        true,
      );
      return;
    }
    case "tool_execution_end": {
      const turnId = state.toolCalls.get(event.toolCallId)?.turnId ?? ensureTranscriptTurn(state);
      const result = summarizeToolResult(event.result);
      upsertToolResultEntry(
        state,
        turnId,
        event.toolCallId,
        event.toolName,
        result.content,
        result.truncated,
        event.isError,
        false,
      );
      return;
    }
    case "turn_end": {
      const stopReason = event.message.role === "assistant" ? event.message.stopReason : "stop";
      const outcome: BtwTurnOutcome =
        stopReason === "aborted" ? "aborted" : stopReason === "error" ? "failed" : "completed";
      finishTranscriptTurn(state, undefined, outcome);
      state.assistantBlocks = undefined;
      return;
    }
    default:
      return;
  }
}

function appendPersistedTranscriptTurn(state: BtwTranscriptState, details: BtwDetails): void {
  const turnId = ensureTranscriptTurn(state);
  upsertUserMessageEntry(state, turnId, details.question);
  if (details.thinking) {
    upsertTranscriptTextEntry(state, turnId, "thinking", details.thinking, false);
  }
  upsertTranscriptTextEntry(state, turnId, "assistant-text", details.answer, false);
  finishTranscriptTurn(state, turnId);
}

function setTranscriptFailure(state: BtwTranscriptState, message: string): void {
  const turnId = state.currentTurnId ?? state.lastTurnId ?? ensureTranscriptTurn(state);
  appendTranscriptEntry<Extract<BtwTranscriptEntry, { type: "assistant-text" }>>(state, {
    type: "assistant-text", turnId, text: `Failed: ${message}`, streaming: false, error: true,
  });
  finishTranscriptTurn(state, turnId, "failed");
}

function getLastAssistantMessage(session: AgentSession): AssistantMessage | null {
  for (let i = session.state.messages.length - 1; i >= 0; i--) {
    const message = session.state.messages[i];
    if (message.role === "assistant") {
      return message as AssistantMessage;
    }
  }

  return null;
}

type BtwHandoffExchange = {
  user: string;
  assistant: string;
};

function buildBtwMessageContent(question: string, answer: string): string {
  return `**Question**\n\n${question}\n\n**Answer**\n\n${answer}`;
}

function formatThread(thread: BtwHandoffExchange[]): string {
  return thread.map((entry) => `User: ${entry.user.trim()}\nAssistant: ${entry.assistant.trim()}`).join("\n\n---\n\n");
}

function isThreadContinuationMarker(messages: Message[], index: number): boolean {
  const userMessage = messages[index];
  const assistantMessage = messages[index + 1];
  return (
    userMessage?.role === "user" &&
    extractMessageText(userMessage) === BTW_CONTINUE_THREAD_USER_TEXT &&
    assistantMessage?.role === "assistant" &&
    extractMessageText(assistantMessage) === BTW_CONTINUE_THREAD_ASSISTANT_TEXT
  );
}

function extractBtwHandoffThread(sessionRuntime: BtwSessionRuntime): BtwHandoffExchange[] {
  const handoffMessages = sessionRuntime.session.state.messages.slice(sessionRuntime.sideThreadStartIndex);
  const threadMessages = isThreadContinuationMarker(handoffMessages as Message[], 0) ? handoffMessages.slice(2) : handoffMessages;
  const exchanges: BtwHandoffExchange[] = [];
  let currentUser = "";
  let currentAssistant = "";
  let excludeCurrent = false;

  const pushCurrent = () => {
    if (!excludeCurrent && (currentUser || currentAssistant)) {
      exchanges.push({
        user: currentUser.trim() || "(No user prompt)",
        assistant: currentAssistant.trim() || "(No assistant response)",
      });
    }
    currentUser = "";
    currentAssistant = "";
    excludeCurrent = false;
  };

  for (const message of threadMessages) {
    if (message.role !== "user" && message.role !== "assistant") {
      continue;
    }

    if (message.role === "user") {
      const text = extractMessageText(message).trim();
      if (!text) {
        continue;
      }
      pushCurrent();
      currentUser = text;
      continue;
    }

    if (message.stopReason === "aborted" || message.stopReason === "error") {
      excludeCurrent = true;
      continue;
    }

    const text = extractMessageText(message).trim();
    if (text) {
      currentAssistant = currentAssistant ? `${currentAssistant}\n\n${text}` : text;
    }
  }

  pushCurrent();
  return exchanges;
}

function saveVisibleBtwNote(
  pi: ExtensionAPI,
  details: BtwDetails,
  saveRequested: boolean,
  wasBusy: boolean,
): SaveState {
  if (!saveRequested) {
    return "not-saved";
  }

  const message = {
    customType: BTW_MESSAGE_TYPE,
    content: buildBtwMessageContent(details.question, details.answer),
    display: true,
    details,
  };

  if (wasBusy) {
    pi.sendMessage(message, { deliverAs: "followUp" });
    return "queued";
  }

  pi.sendMessage(message);
  return "saved";
}

function canRenderBtwOverlay(ctx: ExtensionContext | ExtensionCommandContext): boolean {
  return ctx.hasUI && ctx.mode === "tui";
}

function notifyInlineQuestionRequired(
  ctx: ExtensionCommandContext,
  command: "/btw" | "/btw:tangent" | "/btw:new" | "/btw:ask",
): void {
  notify(ctx, `${command} cannot open its composer outside Pi's TUI. Pass the question inline instead.`, "warning");
}

function notify(ctx: ExtensionContext | ExtensionCommandContext, message: string, level: "info" | "warning" | "error"): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, level);
  }
}

const SPINNER = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"];
const TRANSCRIPT_TOP = 2;

function getOverlayTitle(mode: BtwThreadMode): string {
  return mode === "tangent" ? "No main context" : mode === "readonly" ? "Read-only" : "Side chat";
}

export function displayBtwKey(key: KeyId, platform = process.platform): string {
  if (platform !== "darwin") return formatFocusShortcutLabel(key);
  const parts = key.split("+");
  const name = parts.pop() ?? "";
  const symbols = { ctrl: "⌃", alt: "⌥", super: "⌘", shift: "⇧" };
  const modifiers = Object.entries(symbols).filter(([modifier]) => parts.includes(modifier)).map(([, symbol]) => symbol);
  return modifiers.join("") + (name.length === 1 ? name.toUpperCase() : name);
}

export class BtwOverlayComponent extends Container implements Focusable {
  private readonly editor: CustomEditor;
  private readonly defaultEditorPaddingX = SettingsManager.inMemory().getEditorPaddingX();
  private rows: Row[] = [];
  private visibleRows: Row[] = [];
  private contentWidth = 0;
  private contentOffset = 0;
  private viewportHeight = 1;
  private editorStart = 0;
  private editorHeight = 0;
  private footerRow = -1;
  private modelStartX = Infinity;
  private modelEndX = -1;
  private thinkingStartX = Infinity;
  private _focused = false;
  private timer?: ReturnType<typeof setInterval>;
  private spinner = 0;

  get focused() { return this._focused; }
  set focused(value: boolean) {
    this._focused = value;
    this.editor.focused = value;
  }

  constructor(
    private readonly tui: TUI,
    private readonly theme: ExtensionContext["ui"]["theme"],
    private readonly keybindings: KeybindingsManager,
    private readonly readEntries: () => BtwTranscript,
    private readonly getMode: () => BtwThreadMode,
    private readonly getWidthMode: () => BtwOverlayWidthMode,
    private readonly onSubmit: (value: string) => void,
    onDismiss: () => void,
    private readonly onToggleFocus: () => void,
    private readonly getWorking: () => boolean,
    private readonly getThinking: () => SessionThinkingLevel,
    private readonly getFocusOwner: () => "BTW" | "Main" | undefined,
    private readonly viewport: TranscriptViewport,
    private readonly getEditorPaddingX: () => number | undefined = () => undefined,
    private readonly getModel: () => SessionModel | null = () => null,
    private readonly onSelectModel: () => void = () => {},
    private readonly onSelectThinking: () => void = () => {},
  ) {
    super();
    this.editor = new CustomEditor(tui, {
      borderColor: (text) => theme.getThinkingBorderColor(this.getThinking())(text),
      selectList: {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("muted", text),
        noMatch: (text) => theme.fg("muted", text),
      },
    }, keybindings, { autocompleteMaxVisible: 4 });
    this.editor.onSubmit = this.onSubmit;
    this.editor.onEscape = onDismiss;
    this.editor.onAction("app.clear", () => {
      if (!this.focused) return;
      if (this.getDraft().length > 0) this.setDraft("");
      else onDismiss();
    });
    this.editor.setAutocompleteProvider({
      triggerCharacters: ["/"],
      async getSuggestions(lines, row, col) {
        if (row !== 0 || lines.length !== 1 || col !== lines[0].length || !/^\/[^\s]*$/.test(lines[0])) return null;
        const prefix = lines[0];
        const items = BTW_COMMANDS.filter(({ name }) => `/${name}`.startsWith(prefix))
          .map(({ name, description }) => ({ value: `/${name}`, label: `/${name}`, description }));
        return items.length ? { items, prefix } : null;
      },
      applyCompletion(_lines, _row, _col, item) {
        return { lines: [`${item.value} `], cursorLine: 0, cursorCol: item.value.length + 1 };
      },
    });
  }

  dispose() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
  setDraft(value: string) { this.editor.setText(value); this.tui.requestRender(); }
  getDraft() { return this.editor.getText(); }
  getTranscriptEntries() { return this.readEntries().map((entry) => ({ ...entry })); }
  private get borderless() { return this.getWidthMode() === "full"; }
  private paintBorder(text: string) { return this.theme.fg("borderMuted", text); }

  private scroll(delta: number) {
    this.viewport.scroll(this.rows, this.viewportHeight, delta);
    this.tui.requestRender();
  }

  override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    const handled = (render = true) => ({ handled: true as const, ...(render ? { render: true } : {}), target: {
      component: this, originX: event.screenX - event.x, originY: event.screenY - event.y,
      width: event.width, height: event.height,
    } });
    if (event.type === "wheel") {
      if (event.wheelDelta) this.scroll(event.wheelDelta);
      // Consume even at a scroll boundary or on the side borders, otherwise Pi
      // scrolls the transcript underneath the overlay. Wheel input must not change focus.
      return handled(false);
    }
    const gutter = this.borderless ? 0 : 1;
    if (event.x < gutter || event.x >= event.width - gutter) return;
    if (event.type !== "click" || event.button !== "left") return;
    if (event.y === this.footerRow && event.x >= this.modelStartX && event.x < this.modelEndX) {
      if (event.x >= this.thinkingStartX) this.onSelectThinking();
      else this.onSelectModel();
      return handled();
    }
    if (event.y >= this.editorStart && event.y < this.editorStart + this.editorHeight) {
      if (this.getFocusOwner() === "Main") this.onToggleFocus();
      if (!this.focused) return;
      const editorX = Math.max(0, Math.min(this.contentWidth - 1, event.x - this.contentOffset));
      this.editor.handleMouse({ ...event, x: editorX, y: event.y - this.editorStart,
        width: this.contentWidth, height: this.editorHeight });
      return handled();
    }
    if (event.y < TRANSCRIPT_TOP || event.y >= TRANSCRIPT_TOP + this.visibleRows.length) return;
    const row = this.visibleRows[event.y - TRANSCRIPT_TOP];
    if (!row?.toggle) return;
    if (this.viewport.following) this.viewport.hold(this.rows, this.viewportHeight);
    row.toggle();
    this.refresh();
    return handled();
  }

  handleInput(data: string) {
    if (matchesBtwFocusShortcut(data)) { this.onToggleFocus(); return; }
    if (this.focused && this.keybindings.matches(data, "app.model.select")) {
      this.onSelectModel();
      return;
    }
    if (this.focused && this.keybindings.matches(data, "app.tools.expand")) {
      const runs = [...new Set(this.readEntries().flatMap((entry) => entry.type === "tool-call" && entry.run ? [entry.run] : []))];
      const expand = runs.some((run) => !run.view.layer || [...run.tools.values()].some((tool) => !tool.expanded));
      for (const run of runs) run.cascade(expand);
      this.refresh();
      return;
    }
    if (this.focused && this.keybindings.matches(data, "app.thinking.toggle")) {
      const folds = this.readEntries().flatMap((entry) => entry.type === "thinking" && entry.fold ? [entry.fold] : []);
      const expand = folds.some((fold) => !fold.expanded);
      for (const fold of folds) fold.expanded = expand;
      this.refresh();
      return;
    }
    const wheel = data.match(/^\x1b\[<(64|65);\d+;\d+M$/);
    if (wheel) { this.scroll(wheel[1] === "64" ? -3 : 3); return; }
    if (!this.editor.isShowingAutocomplete() && (matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown))) {
      this.scroll((matchesKey(data, Key.pageUp) ? -1 : 1) * Math.max(1, this.viewportHeight - 1));
      return;
    }
    this.editor.handleInput(data);
    this.tui.requestRender();
  }

  override invalidate() { super.invalidate(); this.editor.invalidate(); this.contentWidth = 0; }
  refresh() { this.contentWidth = 0; this.tui.requestRender(); }

  override render(width: number): string[] {
    const gutter = this.borderless ? 0 : 1;
    const padX = Math.min(2, Math.max(0, Math.floor((width - 2 * gutter - 4) / 2)));
    const inner = width - 2 * gutter - 2 * padX;
    if (inner <= 0) return [];
    this.contentOffset = gutter + padX;
    if (inner !== this.contentWidth) {
      this.contentWidth = inner;
      this.rows = renderTranscript(this.readEntries(), this.theme, inner);
    }
    const surfaceBg = getSurfaceBg(this.theme);
    const edge = gutter ? this.paintBorder("│") : "";
    const frame = (text: string) => frameOverlayContent(text, inner, edge, this.focused, padX, surfaceBg);
    const blank = frame("");
    const padding = this.getEditorPaddingX() ?? this.defaultEditorPaddingX;
    this.editor.setPaddingX(padding);
    const editorRows = this.editor.render(inner);
    if (this.getWorking()) {
      this.timer ??= setInterval(() => { this.spinner = (this.spinner + 1) % SPINNER.length; this.tui.requestRender(); }, 100);
      const color = this.theme.getThinkingBorderColor(this.getThinking());
      const nativeRule = editorRows[0].replace(/\x1b\[[0-9;]*m/g, "");
      const column = Math.min(this.editor.getPaddingX(), Math.floor((inner - 1) / 2));
      const available = nativeRule.slice(column).match(/^─+/)?.[0].length ?? 0;
      if (available) {
        const label = truncateToWidth(`${SPINNER[this.spinner]} Working`, available, "");
        editorRows[0] = color(nativeRule.slice(0, column)) + this.theme.fg("muted", label) + color(nativeRule.slice(column + visibleWidth(label)));
      }
    } else this.dispose();
    const height = Math.max(7, Math.floor((this.tui.terminal.rows - 2 * gutter) * .78));
    this.viewportHeight = Math.min(Math.max(1, this.rows.length), Math.max(1, height - TRANSCRIPT_TOP - editorRows.length - 2));
    const { visible } = this.viewport.select(this.rows, this.viewportHeight);
    this.visibleRows = visible;
    this.editorStart = TRANSCRIPT_TOP + this.viewportHeight;
    this.editorHeight = editorRows.length;
    this.footerRow = this.editorStart + this.editorHeight + 1;
    const owner = this.getFocusOwner();
    const badge = owner ? this.theme.fg(owner === "BTW" ? "text" : "muted", `● ${owner}`) : "";
    const maxModeWidth = Math.max(0, width - 2 * gutter - (badge ? visibleWidth(badge) + 7 : 6));
    const mode = truncateToWidth(this.theme.fg("muted", getOverlayTitle(this.getMode())), maxModeWidth, "");
    const topRule = renderInlineBorderRule(width, this.borderless, "╭", "╮", badge, mode, (text) => this.paintBorder(text), surfaceBg).line;
    const focusKey = BTW_FOCUS_SHORTCUTS[0];
    const modelKey = this.keybindings.getKeys("app.model.select")[0];
    const hint = [focusKey && `${displayBtwKey(focusKey)} Focus`, modelKey && `${displayBtwKey(modelKey)} Model`].filter(Boolean).join(" · ");
    const model = this.getModel();
    const level = this.getThinking();
    const shortModel = model ? `${model.id} • ${level}` : "No model";
    const fullModel = model ? `(${model.provider}) ${shortModel}` : shortModel;
    const maxRightWidth = Math.max(1, width - 2 * gutter - (this.borderless ? 6 : 4));
    const rightPlain = visibleWidth(fullModel) <= maxRightWidth
      ? fullModel
      : visibleWidth(shortModel) <= maxRightWidth
        ? shortModel
        : truncateToWidth(model?.id ?? shortModel, maxRightWidth, "…");
    const bottom = renderInlineBorderRule(
      width, this.borderless, "╰", "╯",
      hint ? this.theme.fg("muted", hint) : "",
      this.theme.fg("muted", rightPlain),
      (text) => this.paintBorder(text),
      surfaceBg,
    );
    this.modelStartX = bottom.rightStart;
    this.modelEndX = bottom.rightEnd;
    this.thinkingStartX = model && (rightPlain === fullModel || rightPlain === shortModel) && Number.isFinite(bottom.rightStart)
      ? bottom.rightEnd - visibleWidth(level)
      : Infinity;
    return [
      topRule,
      blank,
      ...visible.map(({ line }) => frame(line)),
      ...editorRows.map(frame),
      blank,
      bottom.line,
    ];
  }
}

export default function (pi: ExtensionAPI) {
  let pendingThread: BtwDetails[] = [];
  let pendingMode: BtwThreadMode = "contextual";
  let btwModelOverride: SessionModel | null = null;
  let idleModel: SessionModel | null = null;
  let requestModel: { model: SessionModel; thinking: SessionThinkingLevel } | undefined;
  let pendingRequests = 0;
  let choosingModel = false;
  let choosingThinking = false;
  let modelRefresh = 0;

  async function refreshFooterModel(ctx: ExtensionCommandContext) {
    const revision = ++modelRefresh;
    const { model } = await resolveBtwModel(ctx);
    const available = model && hasUsableModelAuth(ctx, model, await ctx.modelRegistry.getApiKeyAndHeaders(model));
    if (revision !== modelRefresh) return;
    idleModel = available ? model : null;
    overlayRuntime?.refresh?.();
  }

  function footerThinking(): SessionThinkingLevel {
    if (requestModel) return requestModel.thinking;
    const level = btwThinkingOverride ?? pi.getThinkingLevel() as SessionThinkingLevel;
    return idleModel ? clampThinkingLevel(idleModel, level) : level;
  }
  let btwThinkingOverride: SessionThinkingLevel | null = null;
  let transcriptState = createEmptyTranscriptState();
  const viewport = new TranscriptViewport();
  let overlayDraft = "";
  let overlayWidthMode: BtwOverlayWidthMode = "medium";
  let overlayRuntime: OverlayRuntime | null = null;
  let lastUiContext: ExtensionContext | ExtensionCommandContext | null = null;
  let activeBtwSession: BtwSessionRuntime | null = null;
  let btwLifecycleGeneration = 0;
  let btwSubmissionQueue = Promise.resolve();
  // Idle getSystemPrompt() lacks sections extensions add per turn; reuse the prompt the main model last saw.
  let lastTurnSystemPrompt: string | undefined;
  const parentSystemPrompt = (ctx: ExtensionCommandContext) => lastTurnSystemPrompt ?? ctx.getSystemPrompt();
  let btwSessionCreationQueue = Promise.resolve();

  function invalidateBtwLifecycle(): void {
    btwLifecycleGeneration += 1;
  }

  function syncUi(ctx?: ExtensionContext | ExtensionCommandContext): void {
    const activeCtx = ctx ?? lastUiContext;
    if (activeCtx?.hasUI) {
      activeCtx.ui.setWidget("btw", undefined);
      overlayRuntime?.refresh?.();
    }
  }

  function setOverlayDraft(value: string): void {
    overlayDraft = value;
    overlayRuntime?.setDraft?.(value);
  }

  function dismissOverlay(): void {
    overlayRuntime?.close?.();
    overlayRuntime = null;
  }

  function toggleOverlayFocus(): void {
    const handle = overlayRuntime?.handle;
    if (!handle) {
      return;
    }

    const owner = overlayRuntime?.getFocusOwner?.();
    if (owner === "BTW" && overlayRuntime?.mainEditor) handle.unfocus({ target: overlayRuntime.mainEditor });
    else if (owner === "Main") handle.focus();
    else return;
    overlayRuntime?.refresh?.();
  }

  function focusFromExplicitCommand(): void {
    if (overlayRuntime?.getFocusOwner?.() === "Main") toggleOverlayFocus();
  }

  function getOverlayOptions(): OverlayOptions {
    const base: OverlayOptions = {
      minWidth: 24,
      anchor: "top-center",
      nonCapturing: true,
    };
    if (overlayWidthMode === "full") {
      // Edge-to-edge so a terminal Shift+drag selection captures only the
      // dialog's own text — nothing from the main screen sits beside it.
      return { ...base, width: "100%", margin: { top: 1 } };
    }
    // Framed "window" look: narrower, inset from the terminal edges.
    return { ...base, width: BTW_WIDTHS[overlayWidthMode].width, margin: { top: 1, left: 2, right: 2 } };
  }

  async function setOverlayWidth(ctx: ExtensionCommandContext, next: BtwOverlayWidthMode) {
    if (next === overlayWidthMode) return;
    const previous = overlayRuntime;
    const owner = previous?.getFocusOwner?.();
    overlayWidthMode = next;
    if (!previous) return;
    // Overlay geometry is captured when shown. Remount only the UI; keep the
    // child's event subscription, the saved draft and the same viewport anchor.
    dismissOverlay();
    await ensureOverlay(ctx, owner === "BTW", previous.mainEditor, false);
  }

  function removeBtwSessionSubscription(sessionRuntime: BtwSessionRuntime, unsubscribe: () => void): void {
    if (!sessionRuntime.subscriptions.delete(unsubscribe)) {
      return;
    }

    try {
      unsubscribe();
    } catch {
      // Ignore unsubscribe errors during BTW session replacement/shutdown.
    }
  }

  function clearBtwSessionSubscriptions(sessionRuntime: BtwSessionRuntime): void {
    for (const unsubscribe of [...sessionRuntime.subscriptions]) {
      removeBtwSessionSubscription(sessionRuntime, unsubscribe);
    }
  }

  function handleBtwSessionEvent(
    sessionRuntime: BtwSessionRuntime,
    event: AgentSessionEvent,
    ctx?: ExtensionContext | ExtensionCommandContext,
  ): void {
    // Automatic compaction rewrites the child's messages too, so handoff falls back to the
    // recorded exchanges.
    if (event.type === "compaction_end" && event.result && !event.aborted) {
      sessionRuntime.compacted = true;
    }

    if (activeBtwSession?.session !== sessionRuntime.session) {
      return;
    }

    applyTranscriptEvent(transcriptState, event);

    syncUi(ctx);
  }

  function subscribeOverlayToActiveBtwSession(ctx?: ExtensionContext | ExtensionCommandContext): void {
    const sessionRuntime = activeBtwSession;
    if (!sessionRuntime || sessionRuntime.subscriptions.size > 0) {
      return;
    }

    const unsubscribe = sessionRuntime.session.subscribe((event: AgentSessionEvent) => {
      handleBtwSessionEvent(sessionRuntime, event, ctx);
    });
    sessionRuntime.subscriptions.add(unsubscribe);
  }

  function requestBtwSessionAbort(sessionRuntime: BtwSessionRuntime): Promise<void> {
    sessionRuntime.abortPromise ??= Promise.resolve()
      .then(() => sessionRuntime.session.abort())
      .catch(() => {
        // Ignore abort errors during BTW cancellation/replacement/shutdown.
      });
    return sessionRuntime.abortPromise;
  }

  async function disposeBtwSession(): Promise<void> {
    const current = activeBtwSession;
    activeBtwSession = null;
    if (!current) {
      return;
    }

    clearBtwSessionSubscriptions(current);
    await requestBtwSessionAbort(current);
    await disposeChildSession(current.session, current.hasExtensions, current.workspace);
  }

  async function disposeChildSession(session: AgentSession, hasExtensions: boolean, workspace?: BtwSshWorkspace): Promise<void> {
    try {
      if (hasExtensions) {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      }
    } finally {
      try {
        session.dispose();
      } finally {
        await workspace?.dispose();
      }
    }
  }

  async function dismissOverlaySession(): Promise<void> {
    invalidateBtwLifecycle();
    dismissOverlay();
    await disposeBtwSession();
  }

  /**
   * Escape behaves differently depending on whether the BTW side session is
   * currently doing work:
   *
   * - streaming: the first Escape aborts the in-flight request but keeps the
   *   overlay open (so the partial transcript stays readable and the thread
   *   remains usable). A second Escape dismisses, even while cancellation settles.
   * - idle: Escape dismisses the overlay immediately (previous behavior).
   */
  async function dismissOrAbortOverlaySession(): Promise<void> {
    const sessionRuntime = activeBtwSession;
    if (sessionRuntime?.session.isStreaming && !sessionRuntime.abortPromise) {

      await requestBtwSessionAbort(sessionRuntime);
      if (activeBtwSession === sessionRuntime && overlayRuntime) {
        if (lastUiContext) notify(lastUiContext, "Cancelled. Press Esc to close BTW.", "info");
      }
      return;
    }
    await dismissOverlaySession();
  }

  async function resolveBtwModel(
    ctx: ExtensionCommandContext,
    notifyOnFallback = false,
  ): Promise<ResolvedBtwModel> {
    if (btwModelOverride) {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(btwModelOverride);
      if (hasUsableModelAuth(ctx, btwModelOverride, auth)) {
        return {
          model: btwModelOverride,
          source: "override",
          configuredOverride: btwModelOverride,
        };
      }

      const fallbackReason = ctx.model
        ? `Configured BTW model ${formatModelRef(btwModelOverride)} has no credentials. Falling back to main model ${formatModelRef(
            ctx.model,
          )}.`
        : `Configured BTW model ${formatModelRef(btwModelOverride)} has no credentials, and no main model is active.`;
      if (notifyOnFallback) {
        notify(ctx, fallbackReason, "warning");
      }

      if (ctx.model) {
        return {
          model: ctx.model,
          source: "main",
          configuredOverride: btwModelOverride,
          fallbackReason,
        };
      }

      return {
        model: null,
        source: "none",
        configuredOverride: btwModelOverride,
        fallbackReason,
      };
    }

    if (ctx.model) {
      return {
        model: ctx.model,
        source: "main",
        configuredOverride: null,
      };
    }

    return {
      model: null,
      source: "none",
      configuredOverride: null,
    };
  }

  async function resolveBtwSettings(
    ctx: ExtensionCommandContext,
    notifyOnFallback = false,
  ): Promise<ResolvedBtwSettings> {
    const resolvedModel = await resolveBtwModel(ctx, notifyOnFallback);
    const thinkingLevel = btwThinkingOverride ?? (pi.getThinkingLevel() as SessionThinkingLevel);

    return {
      model: resolvedModel.model,
      modelSource: resolvedModel.source,
      configuredModelOverride: resolvedModel.configuredOverride,
      thinkingLevel,
      thinkingSource: btwThinkingOverride ? "override" : "main",
      fallbackReason: resolvedModel.fallbackReason,
    };
  }

  function describeResolvedModel(settings: ResolvedBtwSettings): string {
    if (!settings.model) {
      if (settings.configuredModelOverride && settings.fallbackReason) {
        return `BTW model unavailable. ${settings.fallbackReason}`;
      }
      return "BTW model unavailable. No active model selected.";
    }

    const source =
      settings.modelSource === "override"
        ? "override"
        : settings.configuredModelOverride
          ? "inherited fallback"
          : "inherits main thread";
    return `BTW model: ${formatModelRef(settings.model)} (${source}).${
      settings.fallbackReason ? ` ${settings.fallbackReason}` : ""
    }`;
  }

  function describeResolvedThinking(settings: ResolvedBtwSettings): string {
    const source = settings.thinkingSource === "override" ? "override" : "inherits main thread";
    const effective = settings.model ? clampThinkingLevel(settings.model, settings.thinkingLevel) : null;
    return effective ? `BTW thinking: ${effective} (${source}).` : "BTW thinking: No model.";
  }

  async function setBtwModelOverride(ctx: ExtensionCommandContext, nextModel: SessionModel | null): Promise<void> {
    if (pendingRequests || activeBtwSession?.session.isStreaming || activeBtwSession?.compactionPromise) {
      notify(ctx, "Wait for BTW to finish before changing its model.", "warning");
      return;
    }
    invalidateBtwLifecycle();
    btwModelOverride = nextModel;
    const details: BtwModelOverrideDetails = nextModel
      ? { action: "set", timestamp: Date.now(), provider: nextModel.provider, id: nextModel.id, api: nextModel.api }
      : { action: "clear", timestamp: Date.now() };
    pi.appendEntry(BTW_MODEL_OVERRIDE_TYPE, details);
    await refreshFooterModel(ctx);
    const settings = await resolveBtwSettings(ctx);
    const message = nextModel
      ? `BTW model override set to ${formatModelRef(nextModel)}.`
      : "BTW model override cleared. BTW now inherits the main thread model.";

    notify(ctx, `${message} ${describeResolvedModel(settings)}`, "info");
  }

  async function chooseOverlayOption(ctx: ExtensionCommandContext, title: string, options: string[], searchable = false) {
    return ctx.ui.custom<number | undefined>((tui, theme, keys, done) => {
        const input = new Input();
        let selected = 0;
        const matches = () => options.map((label, i) => ({ label, i }))
          .filter(({ label }) => label.toLowerCase().includes(input.getValue().trim().toLowerCase()));
        return {
          get focused() { return input.focused; },
          set focused(value: boolean) { input.focused = value && searchable; },
          invalidate() { input.invalidate(); },
          handleInput(data: string) {
            const items = matches();
            if (keys.matches(data, "tui.select.cancel")) return done(undefined);
            if (keys.matches(data, "tui.select.confirm")) { if (items[selected]) done(items[selected].i); return; }
            if (keys.matches(data, "tui.select.up")) selected = Math.max(0, selected - 1);
            else if (keys.matches(data, "tui.select.down")) selected = Math.min(Math.max(0, items.length - 1), selected + 1);
            else if (searchable) { input.handleInput(data); selected = 0; }
            tui.requestRender();
          },
          render(width: number) {
            const padX = Math.min(2, Math.max(0, Math.floor((width - 6) / 2)));
            const inner = Math.max(1, width - 2 - 2 * padX);
            const surfaceBg = getSurfaceBg(theme);
            const paintBorder = (text: string) => theme.fg("borderMuted", text);
            const edge = paintBorder("│");
            const frame = (text: string) => frameOverlayContent(text, inner, edge, input.focused, padX, surfaceBg);
            const blank = frame("");
            const top = renderInlineBorderRule(
              width, false, "╭", "╮",
              truncateToWidth(theme.fg("text", title), Math.max(1, width - 6), "…"),
              "", paintBorder, surfaceBg,
            ).line;
            const hint = truncateToWidth(theme.fg("muted", "↑↓ select · ↵ confirm · Esc cancel"), Math.max(0, width - 6), "");
            const bottom = renderInlineBorderRule(width, false, "╰", "╯", hint, "", paintBorder, surfaceBg).line;
            const start = Math.max(0, selected - 6);
            const items = matches().slice(start, start + 7);
            return [
              top,
              blank,
              ...(searchable ? input.render(inner).map(frame) : []),
              ...items.map(({ label }, i) => frame(theme.fg(i + start === selected ? "accent" : "text", `${i + start === selected ? "›" : " "} ${label}`))),
              ...(items.length ? [] : [frame(theme.fg("muted", "No matches"))]),
              blank,
              bottom,
            ];
          },
        };
      }, { overlay: true, overlayOptions: { width: 60, anchor: "center" } });
  }

  async function chooseBtwModel(ctx: ExtensionCommandContext) {
    if (choosingModel) return;
    if (pendingRequests || activeBtwSession?.session.isStreaming || activeBtwSession?.compactionPromise) {
      notify(ctx, "Wait for BTW to finish before changing its model.", "warning");
      return;
    }
    choosingModel = true;
    const models = [null, ...ctx.modelRegistry.getAvailable()];
    const options = models.map((model) => model ? formatModelRef(model) : "Inherit main");
    try {
      const index = await chooseOverlayOption(ctx, "BTW model · Search", options, true);
      if (index !== undefined) await setBtwModelOverride(ctx, models[index]);
    } finally {
      choosingModel = false;
      overlayRuntime?.refresh?.();
    }
  }

  function canChangeThinking(ctx: ExtensionCommandContext): boolean {
    if (!pendingRequests && !activeBtwSession?.session.isStreaming && !activeBtwSession?.compactionPromise) return true;
    notify(ctx, "Wait for BTW to finish before changing its thinking level.", "warning");
    return false;
  }

  async function chooseBtwThinking(ctx: ExtensionCommandContext) {
    if (choosingThinking) return;
    if (!canChangeThinking(ctx)) return;
    choosingThinking = true;
    try {
      const { model } = await resolveBtwModel(ctx);
      const available = model && hasUsableModelAuth(ctx, model, await ctx.modelRegistry.getApiKeyAndHeaders(model));
      if (!canChangeThinking(ctx)) return;
      const levels = available ? getSupportedThinkingLevels(model) : [];
      const selection = await chooseOverlayOption(ctx, available ? "BTW thinking" : "BTW thinking · No model", ["Inherit main", ...levels]);
      if (selection !== undefined) await setBtwThinkingOverride(ctx, selection === 0 ? null : levels[selection - 1]);
    } finally {
      choosingThinking = false;
      overlayRuntime?.refresh?.();
    }
  }

  async function setBtwThinkingOverride(
    ctx: ExtensionCommandContext,
    nextThinkingLevel: SessionThinkingLevel | null,
  ): Promise<void> {
    if (!canChangeThinking(ctx)) return;
    if (nextThinkingLevel !== null) {
      const { model } = await resolveBtwModel(ctx);
      const available = model && hasUsableModelAuth(ctx, model, await ctx.modelRegistry.getApiKeyAndHeaders(model));
      if (!canChangeThinking(ctx)) return;
      if (!available || !getSupportedThinkingLevels(model).includes(nextThinkingLevel)) {
        notify(ctx, available ? `Thinking level ${nextThinkingLevel} is not supported by ${model.id}.` : "No model", "warning");
        return;
      }
    }
    btwThinkingOverride = nextThinkingLevel;
    const details: BtwThinkingOverrideDetails = nextThinkingLevel
      ? { action: "set", timestamp: Date.now(), thinkingLevel: nextThinkingLevel }
      : { action: "clear", timestamp: Date.now() };
    pi.appendEntry(BTW_THINKING_OVERRIDE_TYPE, details);
    syncUi(ctx);
    const settings = await resolveBtwSettings(ctx);
    const message = nextThinkingLevel
      ? `BTW thinking override set to ${nextThinkingLevel}.`
      : "BTW thinking override cleared. BTW now inherits the main thread thinking level.";

    notify(ctx, `${message} ${describeResolvedThinking(settings)}`, "info");
  }

  async function createBtwSubSession(
    ctx: ExtensionCommandContext,
    mode: BtwThreadMode,
    settings: ResolvedBtwSettings,
  ): Promise<BtwSessionRuntime> {
    if (!settings.model) {
      throw new Error(settings.fallbackReason || "No active model selected.");
    }

    const agentDir = getAgentDir();
    const sources = mode === "readonly" ? [] : await readBtwExtensionSources({
      cwd: ctx.cwd,
      agentDir,
      projectTrusted: ctx.isProjectTrusted(),
    });
    const modelRuntimeOptions = await createBtwModelRuntimeOptions(ctx, settings.model);
    const extensionResources = sources.length > 0 ? await loadBtwExtensionResources({
      cwd: ctx.cwd,
      agentDir,
      sources,
      parentExtensionPaths: [
        ...pi.getAllTools().map((tool) => tool.sourceInfo.path),
        ...pi.getCommands().flatMap((command) => command.sourceInfo ? [command.sourceInfo.path] : []),
      ],
    }) : undefined;
    const sessionManager = SessionManager.inMemory(ctx.cwd);
    const { messages: seedMessages, sideThreadStartIndex } = buildBtwSeedState(ctx, pendingThread, mode, settings.model);

    // The session manager is the source of provider context. Seed it before
    // creating the AgentSession so its initial context includes these messages.
    for (const message of seedMessages) {
      sessionManager.appendMessage(message);
    }

    const builtinTools = BTW_TOOLS_BY_MODE[mode];
    const workspaceMode = await readBtwWorkspaceMode({ cwd: ctx.cwd, agentDir, projectTrusted: ctx.isProjectTrusted() });
    const workspace = workspaceMode === "ssh" ? await createBtwSshWorkspace(pi, ctx, mode === "readonly") : undefined;
    const workspaceIdentity = workspace?.identity ?? `local:${ctx.cwd}`;
    if (pendingThread.some((entry) => (entry.workspaceIdentity ?? `local:${ctx.cwd}`) !== workspaceIdentity)) {
      await workspace?.dispose();
      throw new Error("BTW workspace differs from its saved thread. Run /btw:clear before continuing.");
    }
    let childSession: AgentSession | undefined;
    const sessionOptions: CreateAgentSessionOptions = {
      cwd: ctx.cwd,
      sessionManager,
      model: settings.model,
      ...modelRuntimeOptions,
      thinkingLevel: settings.thinkingLevel,
      ...(workspace ? { customTools: workspace.tools } : {}),
      // Extension sessions need a live registry for tools registered at startup
      // or later. Read-only sessions keep the structural built-in allowlist.
      ...(extensionResources ? { noTools: "builtin" as const } : { tools: [...builtinTools] }),
      resourceLoader: createBtwResourceLoader(
        ctx, parentSystemPrompt(ctx), () => childSession?.getActiveToolNames() ?? builtinTools, [BTW_SYSTEM_PROMPT], extensionResources, workspace?.label,
      ),
    };
    let created: Awaited<ReturnType<typeof createAgentSession>>;
    try {
      created = await createAgentSession(sessionOptions);
    } catch (error) {
      await workspace?.dispose();
      throw error;
    }
    const { session, extensionsResult } = created;
    childSession = session;
    const hasExtensions = !!extensionResources;
    if (hasExtensions) {
      try {
        if (extensionsResult.errors.length > 0) {
          throw new Error(extensionsResult.errors.map((error) => `${error.path}: ${error.error}`).join("\n"));
        }
        const collectToolNames = () => {
          const builtinNames = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"]);
          const extensionNames = new Set<string>();
          for (const extension of extensionsResult.extensions) {
            for (const name of extension.tools.keys()) {
              if (builtinNames.has(name) || extensionNames.has(name)) {
                throw new Error(`BTW extension tool name collision: ${name}.`);
              }
              extensionNames.add(name);
            }
          }
          return [...extensionNames];
        };
        session.setActiveToolsByName([...builtinTools, ...collectToolNames()]);
        const startupErrors: string[] = [];
        let starting = true;
        await session.bindExtensions({
          onError: (error) => {
            const message = `${error.extensionPath}: ${error.error}`;
            if (starting) startupErrors.push(message);
            else notify(ctx, `BTW extension error: ${message}`, "error");
          },
        });
        starting = false;
        if (startupErrors.length > 0) throw new Error(startupErrors.join("\n"));
        collectToolNames();
      } catch (error) {
        try {
          await session.abort();
        } finally {
          await disposeChildSession(session, true, workspace);
        }
        throw error;
      }
    }

    return { session, mode, subscriptions: new Set(), sideThreadStartIndex, promptQueue: Promise.resolve(), hasExtensions, workspace, workspaceIdentity };
  }

  function ensureBtwSession(ctx: ExtensionCommandContext, mode: BtwThreadMode): Promise<BtwSessionRuntime | null> {
    const generation = btwLifecycleGeneration;
    // Composer-only commands can overlap while npm resolution is in flight.
    // Serialize creation so they reuse one child and never race package installs.
    const creation = btwSessionCreationQueue.then(() => createOrReuseBtwSession(ctx, mode, generation));
    btwSessionCreationQueue = creation.then(() => {}, () => {});
    return creation;
  }

  async function createOrReuseBtwSession(
    ctx: ExtensionCommandContext,
    mode: BtwThreadMode,
    generation: number,
  ): Promise<BtwSessionRuntime | null> {
    if (generation !== btwLifecycleGeneration) return null;
    const settings = await resolveBtwSettings(ctx, true);
    if (generation !== btwLifecycleGeneration || !settings.model) {
      return null;
    }

    if (activeBtwSession?.mode === mode) {
      try {
        activeBtwSession.workspace?.assertCurrent();
        return activeBtwSession;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        notify(ctx, message, "error");
        return null;
      }
    }

    await disposeBtwSession();
    if (generation !== btwLifecycleGeneration) return null;
    try {
      const created = await createBtwSubSession(ctx, mode, settings);
      if (generation !== btwLifecycleGeneration) {
        await requestBtwSessionAbort(created);
        await disposeChildSession(created.session, created.hasExtensions, created.workspace);
        return null;
      }
      activeBtwSession = created;
    } catch (error) {
      if (generation !== btwLifecycleGeneration) return null;
      const message = `Could not start BTW session: ${error instanceof Error ? error.message : String(error)}`;

      notify(ctx, message, "error");
      return null;
    }
    return activeBtwSession;
  }

  async function ensureOverlay(ctx: ExtensionCommandContext | ExtensionContext, capture = true, previousMain?: Component, refreshModel = true): Promise<void> {
    if (!canRenderBtwOverlay(ctx)) {
      return;
    }
    lastUiContext = ctx;
    if (refreshModel && "getSystemPrompt" in ctx) await refreshFooterModel(ctx as ExtensionCommandContext);

    if (overlayRuntime?.handle) {
      subscribeOverlayToActiveBtwSession(ctx);
      return;
    }

    const runtime: OverlayRuntime = {};
    const closeRuntime = () => {
      if (runtime.closed) {
        return;
      }
      runtime.closed = true;
      runtime.disposeInputHook?.();
      if (overlayRuntime === runtime) {
        overlayRuntime = null;
      }
      runtime.finish?.();
    };

    runtime.close = closeRuntime;
    overlayRuntime = runtime;

    void ctx.ui
      .custom<void>(
        async (tui, theme, keybindings, done) => {
          runtime.finish = () => {
            done();
          };

          // Pi 1.5.2 exposes this on its concrete TUI, not the narrower extension interface.
          const focusTui = tui as TUI & { getFocusedComponent?: () => Component | null };
          const initialFocus = focusTui.getFocusedComponent?.();
          runtime.mainEditor = previousMain ?? (initialFocus instanceof CustomEditor ? initialFocus : undefined);
          runtime.getFocusOwner = () => {
            const current = focusTui.getFocusedComponent?.();
            if (current === overlay) return "BTW";
            if (current && current === runtime.mainEditor) return "Main";
          };
          const overlay = new BtwOverlayComponent(
            tui, theme, keybindings, () => transcriptState.entries,
            () => pendingMode, () => overlayWidthMode,
            (value) => { void submitFromOverlay(ctx, value); },
            () => { void dismissOrAbortOverlaySession(); },
            toggleOverlayFocus,
            () => transcriptState.displayRun?.working ?? false,
            footerThinking,
            runtime.getFocusOwner, viewport,
            () => pi.getSettings?.().editorPaddingX,
            () => requestModel?.model ?? idleModel,
            () => {
              if (runtime.getFocusOwner?.() && "getSystemPrompt" in ctx) {
                void chooseBtwModel(ctx as ExtensionCommandContext).catch((error) => notify(ctx, String(error), "error"));
              }
            },
            () => {
              if (runtime.getFocusOwner?.() && "getSystemPrompt" in ctx) {
                void chooseBtwThinking(ctx as ExtensionCommandContext).catch((error) => notify(ctx, String(error), "error"));
              }
            },
          );
          overlay.setDraft(overlayDraft);
          runtime.setDraft = (value) => {
            overlay.setDraft(value);
          };
          runtime.refresh = () => {
            overlay.refresh();
          };
          runtime.close = () => {
            overlayDraft = overlay.getDraft();
            overlay.dispose();
            closeRuntime();
          };

          subscribeOverlayToActiveBtwSession(ctx);

          if (runtime.closed) {
            done();
          }

          return overlay;
        },
        {
          overlay: true,
          overlayOptions: getOverlayOptions(),
          onHandle: (handle) => {
            runtime.handle = handle;
            if (runtime.closed) return;
            // A native click can focus the main editor without clearing Pi's pending
            // overlay restore. Acknowledge that actual focus before the next key is routed.
            runtime.disposeInputHook = ctx.ui.onTerminalInput(() => {
              if (runtime.getFocusOwner?.() === "Main" && runtime.mainEditor) {
                handle.unfocus({ target: runtime.mainEditor });
              }
              return undefined;
            });
            if (capture && runtime.getFocusOwner?.() === "Main") handle.focus();
          },
        },
      )
      .catch((error) => {
        if (overlayRuntime === runtime) {
          overlayRuntime = null;
        }
        notify(ctx, error instanceof Error ? error.message : String(error), "error");
      });
  }

  async function dispatchBtwCommand(name: string, args: string, ctx: ExtensionCommandContext): Promise<boolean> {
    const trimmedArgs = args.trim();

    if (name === "btw") {
      const { question, save } = parseBtwArgs(trimmedArgs);
      if (!question) {
        if (!canRenderBtwOverlay(ctx)) {
          notifyInlineQuestionRequired(ctx, "/btw");
          return true;
        }
        await ensureBtwSession(ctx, pendingMode);
        await ensureOverlay(ctx);
        focusFromExplicitCommand();
        return true;
      }

      if (pendingMode !== "contextual") {
        await resetThread(ctx, true, "contextual");
      }

      await startBtw(ctx, question, save, "contextual");
      return true;
    }

    if (name === "btw:tangent") {
      const { question, save } = parseBtwArgs(trimmedArgs);
      if (!question && !canRenderBtwOverlay(ctx)) {
        notifyInlineQuestionRequired(ctx, "/btw:tangent");
        return true;
      }
      if (pendingMode !== "tangent") {
        await resetThread(ctx, true, "tangent");
      }

      if (!question) {
        await ensureBtwSession(ctx, "tangent");
        await ensureOverlay(ctx);
        focusFromExplicitCommand();
        return true;
      }

      await startBtw(ctx, question, save, "tangent");
      return true;
    }

    if (name === "btw:ask") {
      const { question, save } = parseBtwArgs(trimmedArgs);
      if (!question && !canRenderBtwOverlay(ctx)) {
        notifyInlineQuestionRequired(ctx, "/btw:ask");
        return true;
      }

      // Read-only mode is a distinct capability boundary, so switching into it
      // resets the thread and lets ensureBtwSession recreate the child session.
      if (pendingMode !== "readonly") {
        await resetThread(ctx, true, "readonly");
      }

      if (!question) {
        await ensureBtwSession(ctx, "readonly");
        await ensureOverlay(ctx);
        focusFromExplicitCommand();
        return true;
      }

      await startBtw(ctx, question, save, "readonly");
      return true;
    }

    if (name === "btw:new") {
      const { question, save } = parseBtwArgs(trimmedArgs);
      if (!question && !canRenderBtwOverlay(ctx)) {
        notifyInlineQuestionRequired(ctx, "/btw:new");
        return true;
      }

      await resetThread(ctx, true, "contextual");
      if (question) {
        await startBtw(ctx, question, save, "contextual");
      } else {
        await ensureBtwSession(ctx, "contextual");

        await ensureOverlay(ctx);
        focusFromExplicitCommand();
        notify(ctx, "Started a fresh BTW thread.", "info");
      }
      return true;
    }

    if (name === "btw:clear") {
      await resetThread(ctx);
      dismissOverlay();
      notify(ctx, "Cleared BTW thread.", "info");
      return true;
    }

    if (name === "btw:copy") {
      // Wait for an in-flight turn so the copied answer is the one the user just saw.
      await btwSubmissionQueue;
      const copyAll = /(?:^|\s)--all(?=\s|$)/.test(trimmedArgs);
      const thread = getPendingThreadForHandoff();
      const text = copyAll ? formatThread(thread) : (pendingThread.at(-1)?.answer.trim() ?? "");

      if (!text) {
        notify(ctx, copyAll ? "No BTW thread to copy." : "No BTW answer to copy yet.", "warning");
        return true;
      }

      try {
        await copyToClipboard(text);
        const message = copyAll
          ? `Copied the BTW thread (${thread.length} exchange${thread.length === 1 ? "" : "s"}) to the clipboard.`
          : "Copied the last BTW answer to the clipboard.";
        notify(ctx, message, "info");
      } catch (error) {
        const message = `Could not copy to the clipboard: ${error instanceof Error ? error.message : String(error)}`;
        notify(ctx, message, "error");
      }
      return true;
    }

    if (name === "btw:compact") {
      await btwSubmissionQueue;
      if (pendingThread.length === 0 && !activeBtwSession) {
        notify(ctx, "No BTW thread to compact.", "warning");
        return true;
      }

      if (activeBtwSession?.compactionPromise) {
        notify(ctx, "A compaction is already running.", "warning");
        return true;
      }

      notify(ctx, "Compacting the BTW context...", "info");
      await ensureOverlay(ctx);

      pendingRequests++;
      try {
        const sessionRuntime = activeBtwSession ?? (await ensureBtwSession(ctx, pendingMode));
        if (!sessionRuntime) {
          notify(ctx, "Compaction failed. Thread preserved.", "error");
          return true;
        }
        await sessionRuntime.promptQueue;
        await sessionRuntime.abortPromise;
        if (activeBtwSession !== sessionRuntime) {
          throw new Error("BTW session closed before compaction completed.");
        }

        const effective = await resolveBtwSettings(ctx, true);
        if (!effective.model) throw new Error("No active BTW model.");
        const current = sessionRuntime.session.model;
        if (!current || current.provider !== effective.model.provider || current.id !== effective.model.id || current.api !== effective.model.api) {
          await createBtwModelRuntimeOptions(ctx, effective.model, sessionRuntime.session.modelRuntime);
          if (activeBtwSession !== sessionRuntime) {
            throw new Error("BTW session closed before compaction completed.");
          }
          await sessionRuntime.session.setModel(effective.model, { persist: false });
        }
        if (activeBtwSession !== sessionRuntime) {
          throw new Error("BTW session closed before compaction completed.");
        }

        const compaction = sessionRuntime.session.compact(trimmedArgs || undefined);
        // Publish the in-flight compaction before awaiting it so a turn submitted now
        // queues behind it instead of hitting pi's "compaction in progress" rejection.
        sessionRuntime.compactionPromise = compaction.then(
          () => {},
          () => {},
        );
        try {
          await compaction;
        } finally {
          sessionRuntime.compactionPromise = undefined;
        }

        // The hidden thread is the source of truth for handoff from now on: compaction
        // replaces the child's messages, so the seeded offset no longer lines up.
        sessionRuntime.compacted = true;
        notify(ctx, "Compacted the BTW session context. Hidden thread preserved.", "info");
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (/Nothing to compact/i.test(errorMessage)) {
          notify(ctx, "The BTW thread is too small to compact. Thread preserved.", "warning");
        } else if (/Already compacted/i.test(errorMessage)) {
          notify(ctx, "This BTW thread is already compacted.", "warning");
        } else {
          notify(ctx, errorMessage, "error");
        }
      } finally {
        pendingRequests--;
      }
      return true;
    }

    if (name === "btw:model") {
      const parsed = parseBtwModelArgs(trimmedArgs);
      if (parsed.action === "invalid") {

        notify(ctx, parsed.message, "error");
        return true;
      }

      if (parsed.action === "show") {
        const settings = await resolveBtwSettings(ctx);
        const message = describeResolvedModel(settings);

        notify(ctx, message, settings.model ? "info" : "warning");
        return true;
      }

      if (parsed.action === "clear") {
        await setBtwModelOverride(ctx, null);
        return true;
      }
      const ref = parsed.model;
      const resolved = ctx.modelRegistry.find(ref.provider, ref.id);
      if (!resolved) {
        const message = `Unknown model ${ref.provider}/${ref.id}. Use /login or /models to add it before setting it as the BTW override.`;

        notify(ctx, message, "error");
        return true;
      }
      await setBtwModelOverride(ctx, resolved);
      return true;
    }

    if (name === "btw:width") {
      const modes = Object.keys(BTW_WIDTHS) as BtwOverlayWidthMode[];
      if (!trimmedArgs) {
        if (canRenderBtwOverlay(ctx)) {
          const index = await chooseOverlayOption(ctx, "BTW width", modes.map((mode) =>
            BTW_WIDTHS[mode].label + (mode === overlayWidthMode ? " (current)" : "")));
          if (index !== undefined) await setOverlayWidth(ctx, modes[index]);
        } else {
          notify(ctx, `BTW width: ${BTW_WIDTHS[overlayWidthMode].label}. Use /btw:width narrow | medium | wide | full to change it.`, "info");
        }
      } else if (modes.includes(trimmedArgs as BtwOverlayWidthMode)) {
        await setOverlayWidth(ctx, trimmedArgs as BtwOverlayWidthMode);
      } else {
        notify(ctx, "Usage: /btw:width narrow | medium | wide | full", "warning");
      }
      return true;
    }

    if (name === "btw:thinking") {
      const parsed = parseBtwThinkingArgs(trimmedArgs);
      if (parsed.action === "show") {
        if (canRenderBtwOverlay(ctx)) { await chooseBtwThinking(ctx); return true; }
        const settings = await resolveBtwSettings(ctx);
        const source = settings.thinkingSource === "override" ? "override" : "inherits main thread";
        notify(ctx, settings.model ? describeResolvedThinking(settings)
          : `BTW thinking: ${settings.thinkingLevel} (${source}).`, "info");
        return true;
      }

      await setBtwThinkingOverride(ctx, parsed.action === "clear" ? null : parsed.thinkingLevel);
      return true;
    }

    if (name === "btw:inject") {
      await btwSubmissionQueue;
      if (pendingThread.length === 0) {
        notify(ctx, "No BTW thread to inject.", "warning");
        return true;
      }

      await ensureOverlay(ctx);

      try {
        const { thread } = await getBtwHandoffThread(ctx);
        const instructions = trimmedArgs;
        const content = instructions
          ? `Here is a side conversation I had. ${instructions}\n\n${formatThread(thread)}`
          : `Here is a side conversation I had for additional context:\n\n${formatThread(thread)}`;

        sendThreadToMain(ctx, content);
        const count = thread.length;
        await resetThread(ctx);
        dismissOverlay();
        notify(ctx, `Injected BTW thread (${count} exchange${count === 1 ? "" : "s"}).`, "info");
      } catch (error) {

        notify(ctx, error instanceof Error ? error.message : String(error), "error");
      }
      return true;
    }

    if (name === "btw:summarize") {
      await btwSubmissionQueue;
      if (pendingThread.length === 0) {
        notify(ctx, "No BTW thread to summarize.", "warning");
        return true;
      }

      await ensureOverlay(ctx);

      try {
        const { thread } = await getBtwHandoffThread(ctx);
        const summary = await summarizeThread(ctx, thread);
        const instructions = trimmedArgs;
        const content = instructions
          ? `Here is a summary of a side conversation I had. ${instructions}\n\n${summary}`
          : `Here is a summary of a side conversation I had:\n\n${summary}`;

        sendThreadToMain(ctx, content);
        const count = thread.length;
        await resetThread(ctx);
        dismissOverlay();
        notify(ctx, `Injected BTW summary (${count} exchange${count === 1 ? "" : "s"}).`, "info");
      } catch (error) {

        notify(ctx, error instanceof Error ? error.message : String(error), "error");
      }
      return true;
    }

    return false;
  }

  function parseOverlayBtwCommand(value: string): { name: string; args: string } | null {
    const trimmed = value.trim();
    const match = trimmed.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
    if (!match || !BTW_COMMANDS.some((command) => command.name === match[1])) {
      return null;
    }

    return {
      name: match[1] === "side" ? "btw" : match[1],
      args: match[2]?.trim() ?? "",
    };
  }

  async function submitFromOverlay(ctx: ExtensionCommandContext | ExtensionContext, value: string): Promise<void> {
    const question = value.trim();
    if (!question) {
      return;
    }

    if (!("getSystemPrompt" in ctx)) {
      notify(ctx, "Reopen BTW from a command to submit a prompt.", "warning");
      return;
    }

    const cmdCtx = ctx as ExtensionCommandContext;
    const btwCommand = parseOverlayBtwCommand(question);
    if (btwCommand) {
      setOverlayDraft("");
      await dispatchBtwCommand(btwCommand.name, btwCommand.args, cmdCtx);
      return;
    }

    setOverlayDraft("");
    viewport.reset();

    syncUi(ctx);
    await runBtw(cmdCtx, question, false, pendingMode);
  }

  async function resetThread(
    ctx: ExtensionContext | ExtensionCommandContext,
    persist = true,
    mode: BtwThreadMode = "contextual",
  ): Promise<void> {
    invalidateBtwLifecycle();
    await disposeBtwSession();
    pendingThread = [];
    pendingMode = mode;
    transcriptState = createEmptyTranscriptState();
    viewport.reset();
    setOverlayDraft("");

    if (persist) {
      const details: BtwResetDetails = { timestamp: Date.now(), mode };
      pi.appendEntry(BTW_RESET_TYPE, details);
    }
    syncUi(ctx);
  }

  async function restoreThread(ctx: ExtensionContext): Promise<void> {
    invalidateBtwLifecycle();
    await disposeBtwSession();
    pendingThread = [];
    pendingMode = "contextual";
    btwModelOverride = null;
    btwThinkingOverride = null;
    transcriptState = createEmptyTranscriptState();
    viewport.reset();
    overlayDraft = "";
    lastUiContext = ctx;

    const branch = ctx.sessionManager.getBranch();
    let lastResetIndex = -1;

    for (let i = 0; i < branch.length; i++) {
      if (isCustomEntry(branch[i], BTW_MODEL_OVERRIDE_TYPE)) {
        const details = (branch[i] as unknown as { data?: BtwModelOverrideDetails }).data;
        if (details?.action === "set") {
          const resolved = ctx.modelRegistry.find(details.provider, details.id);
          if (resolved) {
            btwModelOverride = resolved;
          } else {
            // Configured override is no longer in the registry; drop it on restore.
            btwModelOverride = null;
          }
        } else if (details?.action === "clear") {
          btwModelOverride = null;
        }
      }

      if (isCustomEntry(branch[i], BTW_THINKING_OVERRIDE_TYPE)) {
        const details = (branch[i] as unknown as { data?: BtwThinkingOverrideDetails }).data;
        btwThinkingOverride =
          details?.action === "set"
            ? details.thinkingLevel
            : details?.action === "clear"
              ? null
              : btwThinkingOverride;
      }

      if (isCustomEntry(branch[i], BTW_RESET_TYPE)) {
        lastResetIndex = i;
        const details = (branch[i] as unknown as { data?: BtwResetDetails }).data;
        pendingMode = details?.mode ?? "contextual";
      }
    }

    for (const entry of branch.slice(lastResetIndex + 1)) {
      if (!isCustomEntry(entry, BTW_ENTRY_TYPE)) {
        continue;
      }

      const details = (entry as unknown as { data?: BtwDetails }).data;
      if (!details?.question || !details.answer) {
        continue;
      }

      const normalizedDetails: BtwDetails = {
        ...details,
        api: details.api || ctx.model?.api || "openai-responses",
      };

      pendingThread.push(normalizedDetails);
      appendPersistedTranscriptTurn(transcriptState, normalizedDetails);
    }

    syncUi(ctx);
  }

  // Pi's interactive loop awaits command handlers, so waiting for the answer here
  // would hold every main-editor submit until BTW finishes. The overlay shows the
  // turn in the TUI; other modes deliver the answer as a session note, so a one-shot
  // run has to wait for it.
  function startBtw(
    ctx: ExtensionCommandContext,
    question: string,
    saveRequested: boolean,
    mode: BtwThreadMode,
  ): Promise<void> {
    const turn = runBtw(ctx, question, saveRequested, mode);
    if (!canRenderBtwOverlay(ctx)) {
      return turn;
    }
    turn.catch((error) => notify(ctx, error instanceof Error ? error.message : String(error), "error"));
    return Promise.resolve();
  }

  async function runBtw(
    ctx: ExtensionCommandContext,
    question: string,
    saveRequested: boolean,
    mode: BtwThreadMode,
  ): Promise<void> {
    const generation = btwLifecycleGeneration;
    pendingRequests++;
    const submission = btwSubmissionQueue.then(async () => {
      if (generation !== btwLifecycleGeneration) {
        return;
      }
      await executeBtw(ctx, question, saveRequested, mode, generation);
    });
    btwSubmissionQueue = submission.catch(() => {});
    try { await submission; } finally { pendingRequests--; }
  }

  async function executeBtw(
    ctx: ExtensionCommandContext,
    question: string,
    saveRequested: boolean,
    mode: BtwThreadMode,
    generation: number,
  ): Promise<void> {
    const isCurrentGeneration = () => generation === btwLifecycleGeneration;
    lastUiContext = ctx;
    const settings = await resolveBtwSettings(ctx);
    if (!isCurrentGeneration()) {
      return;
    }
    let model = settings.model;
    if (!model) {
      const message = settings.fallbackReason || "No active model selected.";

      notify(ctx, message, "error");
      return;
    }

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!isCurrentGeneration()) {
      return;
    }
    if (!hasUsableModelAuth(ctx, model, auth)) {
      const message = auth.ok ? `No credentials available for ${model.provider}/${model.id}.` : auth.error;

      notify(ctx, message, "error");
      await ensureOverlay(ctx);
      return;
    }

    const sessionRuntime = await ensureBtwSession(ctx, mode);
    if (!isCurrentGeneration()) {
      if (sessionRuntime && activeBtwSession === sessionRuntime) {
        await disposeBtwSession();
      }
      return;
    }
    if (!sessionRuntime) {
      return;
    }

    const session = sessionRuntime.session;
    const wasBusy = !ctx.isIdle();
    const overlayAvailable = canRenderBtwOverlay(ctx);
    pendingMode = mode;
    let thinkingLevel = settings.thinkingLevel;

    let releasePromptTurn!: () => void;
    const previousPromptTurns = sessionRuntime.promptQueue;
    const currentPromptTurn = new Promise<void>((resolve) => {
      releasePromptTurn = resolve;
    });
    sessionRuntime.promptQueue = previousPromptTurns.then(() => currentPromptTurn);

    await previousPromptTurns;
    if (activeBtwSession !== sessionRuntime) {
      releasePromptTurn();
      return;
    }

    if (sessionRuntime.abortPromise) {

      await sessionRuntime.abortPromise;
      if (activeBtwSession !== sessionRuntime) {
        releasePromptTurn();
        return;
      }
    }

    // pi rejects prompt() while a manual compaction is in progress.
    await sessionRuntime.compactionPromise;
    if (activeBtwSession !== sessionRuntime) {
      releasePromptTurn();
      return;
    }

    if (!isCurrentGeneration()) {
      releasePromptTurn();
      return;
    }

    sessionRuntime.abortPromise = undefined;

    await ensureOverlay(ctx);

    const displayState = transcriptState;
    const displayRun = new OverlayRun();
    displayState.displayRun = displayRun;
    displayState.toolCalls.clear();
    displayState.assistantBlocks = undefined;
    let displayOutcome: BtwTurnOutcome = "aborted";
    syncUi(ctx);
    try {
      sessionRuntime.workspace?.assertCurrent();
      const effective = await resolveBtwSettings(ctx, true);
      if (!effective.model) throw new Error("No active BTW model.");
      model = effective.model;
      const current = session.model;
      if (!current || current.provider !== model.provider || current.id !== model.id || current.api !== model.api) {
        await createBtwModelRuntimeOptions(ctx, model, session.modelRuntime);
        if (!isCurrentGeneration()) return;
        await session.setModel(model, { persist: false });
      }
      if (!isCurrentGeneration()) return;
      session.setThinkingLevel(effective.thinkingLevel);
      thinkingLevel = session.thinkingLevel as SessionThinkingLevel;
      requestModel = { model: session.model ?? model, thinking: thinkingLevel };
      syncUi(ctx);
      const previousLastAssistant = getLastAssistantMessage(session);
      await session.prompt(question, { source: "extension" });
      if (!isCurrentGeneration()) {
        return;
      }

      const response = getLastAssistantMessage(session);
      if (!response || response === previousLastAssistant) {
        throw new Error("BTW request finished without a new response.");
      }
      if (response.stopReason === "aborted") {
        const abortedTurnId = transcriptState.currentTurnId ?? transcriptState.lastTurnId;
        finishTranscriptTurn(transcriptState, abortedTurnId, "aborted");

        return;
      }
      if (response.stopReason === "error") {
        throw new Error(response.errorMessage || "BTW request failed.");
      }

      const completedTurnId = transcriptState.lastTurnId ?? transcriptState.currentTurnId;
      const streamedThinking =
        completedTurnId !== null ? findLatestTranscriptEntry(transcriptState, completedTurnId, "thinking")?.text : "";
      const answer = extractAnswer(response);
      const thinking = extractThinking(response) || streamedThinking || "";

      const details: BtwDetails = {
        question,
        thinking,
        answer,
        provider: model.provider,
        model: model.id,
        api: model.api,
        thinkingLevel,
        timestamp: Date.now(),
        usage: response.usage,
        workspaceIdentity: sessionRuntime.workspaceIdentity,
      };

      displayOutcome = "completed";
      pendingThread.push(details);
      pi.appendEntry(BTW_ENTRY_TYPE, details);

      const saveState = saveVisibleBtwNote(pi, details, saveRequested || !overlayAvailable, wasBusy);
      if (!overlayAvailable) {
        const message =
          saveState === "queued"
            ? "BTW response queued to display after the current turn finishes."
            : "Displayed BTW response in the session.";
        notify(ctx, message, "info");

      } else if (saveState === "saved") {
        notify(ctx, "Saved BTW note to the session.", "info");

      } else if (saveState === "queued") {
        notify(ctx, "BTW note queued to save after the current turn finishes.", "info");

      }
    } catch (error) {
      if (!isCurrentGeneration()) {
        return;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      displayOutcome = "failed";
      setTranscriptFailure(transcriptState, errorMessage);

      notify(ctx, errorMessage, "error");
      await disposeBtwSession();
    } finally {
      displayRun.settle(displayOutcome);
      displayState.displayRun = undefined;
      requestModel = undefined;
      void refreshFooterModel(ctx).catch(() => {});
      releasePromptTurn();
      syncUi(ctx);
    }
  }

  function getPendingThreadForHandoff(): BtwHandoffExchange[] {
    return pendingThread.map((entry) => ({ user: entry.question, assistant: entry.answer }));
  }

  async function getBtwHandoffThread(
    ctx: ExtensionCommandContext,
  ): Promise<{ sessionRuntime: BtwSessionRuntime | null; thread: BtwHandoffExchange[] }> {
    const pendingSubmissions = btwSubmissionQueue;
    await pendingSubmissions;

    const sessionRuntime = activeBtwSession ?? (await ensureBtwSession(ctx, pendingMode));
    if (sessionRuntime) {
      const pendingPromptTurns = sessionRuntime.promptQueue;
      const pendingAbort = sessionRuntime.abortPromise;
      const pendingCompaction = sessionRuntime.compactionPromise;
      await pendingPromptTurns;
      await pendingAbort;
      await pendingCompaction;
      if (activeBtwSession !== sessionRuntime) {
        throw new Error("BTW session closed before handoff completed.");
      }
    }

    const thread = sessionRuntime && !sessionRuntime.compacted ? extractBtwHandoffThread(sessionRuntime) : [];
    const resolvedThread = thread.length > 0 ? thread : getPendingThreadForHandoff();

    if (resolvedThread.length === 0) {
      throw new Error("No BTW thread available for handoff.");
    }

    return { sessionRuntime, thread: resolvedThread };
  }

  async function summarizeThread(ctx: ExtensionCommandContext, thread: BtwHandoffExchange[]): Promise<string> {
    const settings = await resolveBtwSettings(ctx, true);
    const model = settings.model;
    if (!model) {
      throw new Error(settings.fallbackReason || "No active model selected.");
    }

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!hasUsableModelAuth(ctx, model, auth)) {
      throw new Error(auth.ok ? `No credentials available for ${model.provider}/${model.id}.` : auth.error);
    }

    const modelRuntimeOptions = await createBtwModelRuntimeOptions(ctx, model);

    const sessionOptions: CreateAgentSessionOptions = {
      sessionManager: SessionManager.inMemory(),
      model,
      ...modelRuntimeOptions,
      thinkingLevel: "off",
      tools: [],
      resourceLoader: createBtwResourceLoader(ctx, parentSystemPrompt(ctx), [], [BTW_SUMMARIZE_SYSTEM_PROMPT]),
    };
    const { session } = await createAgentSession(sessionOptions);

    try {
      await session.prompt(formatThread(thread), { source: "extension" });

      const response = getLastAssistantMessage(session);
      if (!response) {
        throw new Error("BTW summarize finished without a response.");
      }
      if (response.stopReason === "error") {
        throw new Error(response.errorMessage || "Failed to summarize BTW thread.");
      }
      if (response.stopReason === "aborted") {
        throw new Error("BTW summarize aborted.");
      }

      return extractAnswer(response);
    } finally {
      try {
        await session.abort();
      } catch {
        // Ignore abort errors during summarize session shutdown.
      }
      session.dispose();
    }
  }

  function sendThreadToMain(ctx: ExtensionCommandContext, content: string): void {
    if (ctx.isIdle()) {
      pi.sendUserMessage(content);
    } else {
      pi.sendUserMessage(content, { deliverAs: "followUp" });
    }
  }

  pi.registerMessageRenderer(BTW_MESSAGE_TYPE, (message, { expanded }, theme) => {
    const details = message.details as BtwDetails | undefined;
    const content = details
      ? buildBtwMessageContent(details.question, details.answer)
      : typeof message.content === "string"
        ? message.content
        : "[non-text btw message]";

    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.fg("accent", theme.bold("[BTW]")), 0, 0));
    box.addChild(
      new Markdown(content, 0, 0, getMarkdownTheme(), {
        color: (text: string) => theme.fg("customMessageText", text),
      }),
    );

    if (expanded && details) {
      box.addChild(
        new Text(
          theme.fg(
            "dim",
            `model: ${details.provider}/${details.model} (${details.api ?? "openai-responses"}) · thinking: ${details.thinkingLevel}`,
          ),
          0,
          0,
        ),
      );

      if (details.usage) {
        box.addChild(
          new Text(
            theme.fg(
              "dim",
              `tokens: in ${details.usage.input} · out ${details.usage.output} · total ${details.usage.totalTokens}`,
            ),
            0,
            0,
          ),
        );
      }
    }

    return box;
  });

  pi.on("context", async (event) => {
    return {
      messages: event.messages.filter((message) => !isVisibleBtwMessage(message)),
    };
  });

  pi.on("turn_start", (_event, ctx) => {
    lastTurnSystemPrompt = ctx.getSystemPrompt();
  });

  pi.on("model_select", async () => {
    if (overlayRuntime && lastUiContext && "getSystemPrompt" in lastUiContext) {
      await refreshFooterModel(lastUiContext as ExtensionCommandContext);
    }
  });
  pi.on("thinking_level_select", (_event, ctx) => syncUi(ctx));
  pi.on("session_start", async (_event, ctx) => {
    lastTurnSystemPrompt = undefined;
    await restoreThread(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    await restoreThread(ctx);
  });

  pi.on("session_shutdown", async () => {
    invalidateBtwLifecycle();
    await disposeBtwSession();
    dismissOverlay();
  });

  for (const shortcut of BTW_FOCUS_SHORTCUTS) {
    pi.registerShortcut(shortcut, {
      description: "Toggle BTW overlay focus while leaving it open.",
      handler: async (_ctx) => {
        toggleOverlayFocus();
      },
    });
  }

  for (const command of BTW_COMMANDS) {
    pi.registerCommand(command.name, {
      description: command.description,
      handler: async (args, ctx) => {
        await dispatchBtwCommand(command.name === "side" ? "btw" : command.name, args, ctx);
      },
    });
  }

}
