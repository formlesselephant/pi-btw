import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters as plain } from "node:util";
import { getMarkdownTheme, getPackageDir, initTheme, UserMessageComponent, type AgentSessionEvent, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { compositeTuiLine, CURSOR_MARKER, getKeybindings, matchesKey, renderFakeCursor, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { applyTranscriptEvent, BTW_COMMANDS, BtwOverlayComponent, createEmptyTranscriptState, displayBtwKey } from "../extensions/btw.js";
import { type DisplayEntry, frameOverlayContent, OverlayRun, renderTranscript, TranscriptViewport } from "../extensions/overlay-transcript.js";

initTheme("dark", false);
// Test-only access to the initialized host theme; production receives it from ctx.ui.
const { theme }: { theme: Theme } = await import(`${getPackageDir()}/dist/modes/interactive/theme/theme.js`);
const text = (role: "user" | "assistant", value: string) => ({ role, content: [{ type: "text", text: value }] });
const result = (value: string) => ({ content: [{ type: "text", text: value }] });
function fixture() {
  const state = createEmptyTranscriptState();
  const emit = (event: { type: string; [key: string]: unknown }) => applyTranscriptEvent(state, event as AgentSessionEvent);
  const user = (value: string) => {
    state.toolCalls.clear();
    state.displayRun = new OverlayRun();
    emit({ type: "message_start", message: text("user", value) });
    emit({ type: "message_end", message: text("user", value) });
    return state.displayRun;
  };
  const body = (value: string) => emit({ type: "message_update", message: text("assistant", value) });
  const tool = (id: string, toolName: string, args: object) => emit({ type: "tool_execution_start", toolCallId: id, toolName, args });
  const end = (id: string, toolName: string, message: string, isError = false) => emit({ type: "tool_execution_end", toolCallId: id, toolName, result: result(message), isError });
  const rows = (width = 80) => renderTranscript(state.entries, theme, width);
  const draw = (width = 80) => rows(width).map(({ line }) => plain(line)).join("\n");
  const turnEnd = () => emit({ type: "turn_end", message: { role: "assistant", stopReason: "stop" } });
  return { user, body, tool, end, draw, rows, turnEnd, emit, entries: () => state.entries };
}

for (const failed of [false, true]) test(`question → Bash → Write → answer (${failed ? "failure" : "success"}) at 40/80/120`, () => {
  const f = fixture();
  const run = f.user("请运行 Bash 和 Write。");
  f.tool("b", "bash", { command: "echo " + "宽参数".repeat(40) });
  f.end("b", "bash", "bash-result");
  f.turnEnd();
  f.tool("w", "write", { path: "临时文件.txt" });
  f.end("w", "write", failed ? "write-error" : "write-result", failed);
  f.turnEnd();
  assert.match(f.draw(), /▾.*Run 1 · Working/);
  f.body("最终回答");
  run.settle("completed");
  for (const width of [40, 80, 120]) {
    const collapsed = f.draw(width);
    assert.equal((collapsed.match(/Run 1/g) ?? []).length, 1);
    assert.match(collapsed, /2 tools/);
    assert.equal(collapsed.includes("1 error"), failed);
    assert.match(collapsed, /Completed[\s\S]*最终回答/);
    assert.doesNotMatch(collapsed, /bash-result|write-result|write-error/);
    run.cascade(true);
    const expanded = f.draw(width);
    assert.match(expanded, /│.*Bash[\s\S]*bash-result[\s\S]*Write/);
    assert.match(expanded, failed ? /write-error/ : /write-result/);
    assert.match(expanded, /Collapse · Run 1[\s\S]*最终回答/);
    assert.ok(f.rows(width).every(({ line }) => visibleWidth(line) <= width));
    run.cascade(false);
  }
});

test("follow-ups, out-of-order results, cascade, no empty or stuck Runs", () => {
  const f = fixture();
  const first = f.user("第一问");
  f.tool("same", "bash", {});
  f.tool("w", "write", {});
  f.end("w", "write", "second-call-result");
  f.end("same", "bash", "first-call-result");
  first.cascade(true);
  f.emit({ type: "tool_execution_update", toolName: "bash", toolCallId: "same", partialResult: result("late update") });
  f.body("第一答");
  assert.match(f.draw(), /Bash[\s\S]*first-call-result[\s\S]*Write[\s\S]*second-call-result/);
  assert.doesNotMatch(f.draw(), /late update/);
  assert.equal(first.view.layer, true);
  first.toggle();
  f.tool("l", "ls", {});
  assert.equal(first.view.layer, false);
  first.toggle();
  f.turnEnd();
  first.settle("aborted");
  assert.match(f.draw(), /Cancelled[\s\S]*Cancelled/);
  const second = f.user("第二问");
  f.tool("same", "bash", {});
  f.end("same", "bash", "followup-result");
  second.cascade(true);
  f.turnEnd();
  second.settle("completed");
  const third = f.user("第三问");
  f.body("第三答");
  third.settle("completed");
  assert.match(f.draw(), /first-call-result[\s\S]*第二问[\s\S]*Run 2[\s\S]*followup-result[\s\S]*第三答/);
  assert.doesNotMatch(f.draw(), /Run 3|Working/);
});

test("per-tool click preserves siblings and reports preview truncation across two themes", () => {
  const f = fixture();
  const run = f.user("Theme check");
  f.tool("b", "bash", {});
  f.tool("w", "write", {});
  f.end("b", "bash", "error-body " + "宽".repeat(500), true);
  f.end("w", "write", "write-body");
  const title = f.rows().find(({ line }) => plain(line).includes("Bash"));
  assert.ok(title?.toggle);
  title.toggle();
  f.body("Answer");
  run.settle("completed");
  const dark = f.rows().map(({ line }) => line);
  try {
    initTheme("light", false);
    const light = f.rows().map(({ line }) => line);
    assert.notDeepEqual(light, dark);
    assert.deepEqual(light.map(plain), dark.map(plain));
    assert.match(f.draw(), /1 error[\s\S]*\(truncated\)[\s\S]*error-body/);
    assert.doesNotMatch(f.draw(), /write-body/);
  } finally {
    initTheme("dark", false);
  }
});

test("a later tool reopens automatic body collapse, but more deltas from that body do not collapse again", () => {
  const f = fixture();
  const run = f.user("继续吗？");
  f.tool("a", "bash", {});
  f.body("正文");
  assert.equal(run.view.layer, false);
  f.tool("b", "write", {});
  assert.equal(run.view.layer, true);
  f.body("正文更新");
  assert.equal(run.view.layer, true);
  f.emit({ type: "message_start", message: text("assistant", "") });
  f.body("最终正文");
  assert.equal(run.view.layer, false);
});


test("one replay: thinking, two commentary rounds, tools, first answer frame and anchored long stream", () => {
  const f = fixture();
  const run = f.user("请比较两个文件。\n这是第二行。");
  const message = (type: string, content: object[], stopReason = "stop", assistantMessageEvent?: object) =>
    f.emit({ type, message: { role: "assistant", content, stopReason }, assistantMessageEvent });
  const column = (marker: string, expected: number) => {
    for (const width of [40, 80]) {
      const row = f.rows(width).map(({ line }) => plain(line)).find((line) => line.includes(marker));
      assert.ok(row, marker);
      assert.equal(visibleWidth(row.slice(0, row.indexOf(marker))), expected, marker);
      assert.ok(visibleWidth(row) <= width, row);
    }
  };
  const txt = (text: string) => ({ type: "text", text });
  const thought = { type: "thinking", thinking: "推理原文，不翻译。" };
  const call = (id: string) => ({ type: "toolCall", id, name: "bash", arguments: {} });
  message("message_start", []);
  message("message_update", [{ ...thought, thinking: "" }], "stop", { type: "thinking_start", contentIndex: 0 });
  assert.doesNotMatch(f.draw(), /Thinking|Thought/);
  message("message_update", [thought], "stop", { type: "thinking_delta", contentIndex: 0 });
  column("请比较", 2);
  column("这是第二行", 2);
  column("● Thinking", 2);
  const thinkingRow = f.rows().find((r) => plain(r.line).includes("● Thinking"))!;
  thinkingRow.toggle!();
  message("message_update", [thought], "stop", { type: "thinking_end", contentIndex: 0 });
  column("● Thought", 2);
  message("message_update", [thought, txt("正在检查。")], "stop", { type: "text_delta", contentIndex: 1 });
  column("正在检查", 2); // No tool intent yet: never hide provisional prose.
  column("推理原文，不翻译。", 2); // Manual expansion survives the transition.
  assert.doesNotMatch(f.draw(), /● Thinking/);
  const finishedRow = f.rows().find((r) => plain(r.line).includes("● Thought"))!;
  assert.equal(finishedRow.key, thinkingRow.key);
  finishedRow.toggle!();
  message("message_end", [thought, txt("正在检查。"), call("a")], "toolUse");
  f.tool("a", "bash", {});
  assert.match(f.draw(), /Thought[\s\S]*Commentary[\s\S]*▾.*Working/);
  column("▾", 0);
  column("│", 0);
  column("● Bash", 2);
  assert.doesNotMatch(f.draw(), /推理原文|正在检查/);
  f.end("a", "bash", "中文输出");
  f.turnEnd();
  message("message_start", [txt("继续核对。"), call("b")], "toolUse");
  f.tool("b", "bash", {});
  f.end("b", "bash", "外部错误正文", true);
  f.turnEnd();
  message("message_start", [thought]);
  message("message_update", [thought, txt("最终回答首帧。")]);
  assert.equal(run.working, true);
  assert.match(f.draw(), /▸.*Working[\s\S]*1 error[\s\S]*最终回答首帧/);
  column("最终回答首帧", 2);
  f.rows().find((r) => plain(r.line).includes("● Thought"))?.toggle?.();
  assert.match(f.draw(), /推理原文/);
  assert.doesNotMatch(f.draw(), /正在检查|中文输出/);
  f.rows().find((r) => plain(r.line).includes("Commentary"))?.toggle?.();
  assert.match(f.draw(), /推理原文[\s\S]*正在检查[\s\S]*最终回答首帧/);
  assert.doesNotMatch(f.draw(), /继续核对|中文输出/);
  run.cascade(true);
  assert.match(f.draw(), /中文输出[\s\S]*外部错误正文[\s\S]*最终回答首帧/);
  const long = Array.from({ length: 45 }, (_, i) => `段落 ${i} ${"长中文".repeat(20)}`).join("\n\n");
  message("message_update", [thought, txt("最终回答首帧。\n\n" + long)]);
  const vp = new TranscriptViewport();
  const followed = vp.select(f.rows(40), 8);
  assert.equal(followed.start, followed.max);
  vp.scroll(f.rows(40), 8, -15);
  const anchor = vp.select(f.rows(40), 8).visible[0];
  message("message_update", [thought, txt("最终回答首帧。\n\n" + long + "\n\n新末尾")]);
  run.cascade(false);
  const back = vp.select(f.rows(80), 8);
  assert.equal(back.visible[0].key, anchor.key);
  assert.ok(Math.abs(back.visible[0].position! - anchor.position!) < 80);
  assert.ok(back.start < back.max);
  vp.scroll(f.rows(80), 8, 1000);
  assert.match(vp.select(f.rows(80), 8).visible.map(x => plain(x.line)).join("\n"), /新末尾/);
  message("message_update", [thought, txt("最终回答首帧。"), thought], "stop", { type: "thinking_delta", contentIndex: 2 });
  assert.equal(f.draw().match(/● Thinking/g)?.length, 1);
  message("turn_end", [], "aborted");
  run.settle("aborted");
  assert.equal(run.working, false);
  assert.match(f.draw(), /Cancelled[\s\S]*最终回答首帧/);
  assert.doesNotMatch(f.draw(), /● Thinking/);
  f.user("再问一次。");
  column("再问一次", 2);
  message("message_start", []);
  message("message_update", [thought], "stop", { type: "thinking_start", contentIndex: 0 });
  assert.equal(f.draw().match(/● Thinking/g)?.length, 1);
  message("message_end", [thought], "error"); // No thinking_end on this path.
  assert.doesNotMatch(f.draw(), /● Thinking/);
  const history = renderTranscript([{ type: "thinking", text: thought.thinking, fold: { kind: "thinking", expanded: false } }], theme, 40);
  assert.equal(plain(history[0].line), "  ● Thought");
  assert.equal(history.length, 1);
});

test("thinking boundaries are compact without removing component or turn spacing", () => {
  const run = new OverlayRun();
  run.start("read", "read", "");
  run.result("read", "read", { content: "工具输出", streaming: false, isError: false, truncated: false });
  run.settle("completed");
  const fold = () => ({ kind: "thinking" as const, expanded: false });
  const first = { type: "thinking", id: 5, text: "思考段一\n\n思考段二", fold: fold() } as const;
  const second = { type: "thinking", id: 8, text: "另一块原文", fold: fold(), streaming: true } as const;
  const entries: (DisplayEntry & { id?: number })[] = [
    { type: "user-message", text: "用户问题" },
    { type: "thinking", text: "首块思考", fold: fold() },
    { type: "tool-call", run }, { type: "tool-result" }, { type: "turn-boundary" },
    first, { type: "tool-call", run }, { type: "tool-call", run: new OverlayRun() }, second,
    { type: "assistant-text", text: "回答首行\n\n回答第二段" },
    { type: "user-message", text: "再问一次" },
    { type: "assistant-text", text: "无思考的回答" },
  ];
  for (const width of [40, 80]) {
    const rows = (items = entries) => renderTranscript(items, theme, width);
    const line = (marker: string, rendered = rows()) => {
      const index = rendered.findIndex(({ line }) => plain(line).includes(marker));
      assert.ok(index >= 0, marker);
      return index + 1;
    };
    const at = (number: number, rendered = rows()) => rendered[number - 1];
    const layout = [line("用户问题"), line("● Thought"), line("1 tool"), line("● Thinking"), line("回答首行")];
    assert.deepEqual(layout, [2, 4, 6, 8, 9], "visible 1-based rows: user, first thought, Run summary, active thought, answer");
    assert.equal(plain(at(7).line), "  ● Thought");
    assert.equal(at(1).line, at(3).line);
    assert.match(at(3).line, /\x1b\[/); // The card's padding still carries its theme.
    assert.equal(plain(at(line("回答首行") + 1).line).trim(), "");
    assert.equal(line("回答第二段"), line("回答首行") + 2);
    assert.equal(at(line("再问一次") - 2).line, "");
    assert.equal(at(line("无思考的回答") - 1).line, "");
    const endsInThought = rows(entries.filter((_, i) => i !== 9));
    assert.equal(at(line("再问一次", endsInThought) - 2, endsInThought).line, "");
    assert.equal(plain(at(line("再问一次", endsInThought) - 3, endsInThought).line), "  ● Thinking");

    at(line("Run 1")).toggle!();
    assert.equal(line("Collapse · Run") + 1, rows().findIndex(({ key }) => key === "5") + 1);
    at(line("Collapse · Run")).toggle!();
    assert.equal(line("1 tool"), 6);

    const viewport = new TranscriptViewport();
    const original = rows();
    viewport.scroll(original, 2, line("● Thinking") - 1 - (original.length - 2));
    const anchor = viewport.select(original, 2).visible[0];
    assert.equal(anchor.key, "8");
    at(7).toggle!();
    assert.equal(line("思考段二"), line("思考段一") + 2);
    assert.equal(plain(at(line("思考段一") + 1).line).trim(), "");
    assert.equal(line("● Thinking"), line("思考段二") + 1);
    const finished = renderTranscript(entries.map((entry) => entry === second ? { ...second, streaming: false } : entry), theme, width === 40 ? 80 : 40);
    assert.equal(finished.length, rows().length);
    assert.equal(viewport.select(finished, 2).visible[0].key, anchor.key);
    assert.equal(plain(viewport.select(finished, 2).visible[0].line), "  ● Thought");
    at(line("● Thinking")).toggle!();
    assert.equal(line("另一块原文"), line("● Thinking") + 1);
    assert.equal(line("回答首行"), line("另一块原文") + 1);
    at(line("● Thinking")).toggle!();
    at(7).toggle!();
  }
});

test("mixed assistant message leaves post-call prose visible through message_end without folding the Run", () => {
  const f = fixture();
  const run = f.user("混合消息");
  f.tool("previous", "bash", {});
  f.end("previous", "bash", "上一轮输出");
  f.turnEnd();
  const before = { type: "text", text: "下一步查阅。" };
  const after = { type: "text", text: "工具后正文原样可见。" };
  const call = { type: "toolCall", id: "next", name: "read", arguments: { path: "中文.txt" } };
  f.emit({ type: "message_start", message: { role: "assistant", content: [], stopReason: "stop" } });
  // A tool-use stop reason without a call block does not locate the prose.
  f.emit({ type: "message_update", message: { role: "assistant", content: [before], stopReason: "toolUse" } });
  assert.match(f.draw(), /下一步查阅/);
  assert.equal(run.view.layer, true);
  for (const type of ["message_update", "message_end"]) {
    f.emit({ type, message: { role: "assistant", content: [before, call, after], stopReason: "toolUse" } });
    assert.match(f.draw(), /Commentary[\s\S]*工具后正文原样可见。/);
    assert.doesNotMatch(f.draw(), /下一步查阅/);
    assert.equal(run.view.layer, true);
    assert.equal(run.working, true);
  }
  f.rows().find((r) => plain(r.line).includes("Commentary"))?.toggle?.();
  assert.match(f.draw(), /下一步查阅。[\s\S]*工具后正文原样可见。/);
  f.tool("next", "read", { path: "中文.txt" });
  f.end("next", "read", "下一轮输出");
  f.turnEnd();
  f.body("最终正文首帧。");
  assert.equal(run.working, true);
  assert.equal(run.view.layer, false);
  assert.match(f.draw(), /工具后正文原样可见。[\s\S]*最终正文首帧。/);
});

test("native gray padding survives overlay framing and composition, without main prompt zones", () => {
  for (const text of ["一行中文", "第一行\n第二行"]) for (const width of [40, 80, 120]) {
    const native = new UserMessageComponent(text, getMarkdownTheme()).render(width);
    assert.match(native[0], /\x1b\]133;A/);
    const body = renderTranscript([{ type: "user-message", text }], theme, width);
    assert.equal(body.length, native.length);
    assert.equal(plain(body[0].line).trim(), "");
    assert.equal(plain(body.at(-1)!.line).trim(), "");
    assert.equal(body[0].line, body.at(-1)!.line);
    for (const { line } of body) {
      assert.doesNotMatch(line, /\x1b\]133;/);
      const framed = frameOverlayContent(line, width, "│", false);
      const composed = compositeTuiLine(" ".repeat(width + 6), framed, 2, width + 2, width + 6);
      const content = plain(composed);
      assert.equal(visibleWidth(content.slice(0, content.indexOf("│", 3))), width + 3);
      assert.ok(composed.includes(theme.bg("userMessageBg", " ").split(" ")[0]));
    }
  }
});

test("focused native cursor markers do not consume a border column", () => {
  for (const width of [40, 80, 120]) {
    const draft = "中".repeat((width - 2) / 2) + CURSOR_MARKER + renderFakeCursor("文");
    const frame = frameOverlayContent(draft, width, "│", true);
    assert.ok(frame.includes(CURSOR_MARKER));
    assert.equal(visibleWidth(plain(frame)), width + 2);
    const composed = compositeTuiLine(" ".repeat(width + 6), frame, 2, width + 2, width + 6);
    assert.ok(composed.includes(CURSOR_MARKER));
    assert.equal(visibleWidth(plain(composed).slice(0, -2)), width + 4);
    assert.doesNotMatch(frameOverlayContent(draft, width, "│", false), /\x1b_pi:/);
  }
});


test("native multiline composer, role colors, focus badge and continuous text-only frame", () => {
  const f = fixture();
  const run = f.user("中文问题\n\n" + "宽字符".repeat(20));
  f.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "原始思考内容" }], stopReason: "stop" } });
  f.tool("b", "bash", { command: "echo 中文" });
  f.body("示例：\n\n```sh\nprintf '输出不翻译'\n```");
  const tui = { terminal: { rows: 50, columns: 120 }, requestRender() {} } as unknown as TUI;
  let owner: "BTW" | "Main" | undefined = "BTW";
  let mode: "medium" | "full" = "medium";
  let level: "off" | "high" = "high";
  const noOp = () => {};
  const keys = Object.create(getKeybindings()) as KeybindingsManager;
  keys.matches = (data, action) => action === "app.thinking.toggle" ? matchesKey(data, "ctrl+t") : getKeybindings().matches(data, action);
  const overlay = new BtwOverlayComponent(tui, theme, keys,
    f.entries, () => "readonly", () => mode, noOp, noOp, noOp,
    () => run.working, () => level, () => owner, new TranscriptViewport());
  try {
    overlay.focused = true;
    overlay.setDraft("第一行草稿\n" + "多行中文".repeat(12));
    assert.doesNotMatch(overlay.render(82).map(plain).join("\n"), /原始思考内容/);
    overlay.handleInput("\x14");
    assert.match(overlay.render(82).map(plain).join("\n"), /^│  原始思考内容/m);
    overlay.handleInput("\x14");
    assert.doesNotMatch(overlay.render(82).map(plain).join("\n"), /原始思考内容/);
    for (const inner of [40, 80, 120]) {
      const rows = overlay.render(inner + 2);
      assert.ok(rows.every((row) => visibleWidth(plain(row)) === inner + 2));
      assert.ok(rows.slice(3, -1).every((row) => plain(row).startsWith("│") && plain(row).endsWith("│")));
      assert.ok(rows[0].startsWith(theme.fg("borderMuted", "┌" + "─".repeat(inner) + "┐")));
      assert.match(plain(rows[1]), /^│● BTW.*Read-only│$/);
      assert.match(rows.map(plain).join("\n"), /^│  中文问题.*│$/m);
      assert.match(rows.map(plain).join("\n"), /^│  ● Thought.*│$/m);
      assert.match(rows.map(plain).join("\n"), /^│  示例：.*│$/m);
      assert.ok(rows.some((row) => row.includes(CURSOR_MARKER)));
      assert.ok(rows.some((row) => plain(row).includes("Working") && row.includes(theme.getThinkingBorderColor("high")("─").split("─")[0] + "─")));
      assert.doesNotMatch(rows.map(plain).join("\n"), /streaming\.\.\.|Ready for|idle|│>/);
    }
    overlay.focused = false;
    owner = "Main";
    level = "off";
    assert.match(plain(overlay.render(42)[1]), /^│● Main.*Read-only│$/);
    assert.ok(overlay.render(42).every((row) => !row.includes(CURSOR_MARKER)));
    owner = undefined;
    assert.doesNotMatch(plain(overlay.render(42)[1]), /● (BTW|Main)/);
    run.settle("failed");
    overlay.refresh();
    assert.doesNotMatch(overlay.render(42).map(plain).join("\n"), /Working/);
    assert.match(overlay.render(42).map(plain).join("\n"), /Failed/);
    mode = "full";
    const full = overlay.render(42);
    assert.ok(full.every((row) => visibleWidth(plain(row)) === 42));
    assert.doesNotMatch(plain(full[0]), /[┌┐│]/);
    const fullText = full.map(plain).join("\n");
    for (const marker of ["中文问题", "● Thought", "示例："]) assert.match(fullText, new RegExp(`^  ${marker}.* $`, "m"));
    assert.equal(overlay.getDraft(), "第一行草稿\n" + "多行中文".repeat(12));
  } finally {
    overlay.dispose();
  }
});

test("image compositor limitation is separate from text framing", () => {
  for (const anchor of ["\x1b_Ga=p,i=42,r=4,c=8\x1b\\", "\x1b]1337;File=inline=1;height=4:AA==\x07"]) {
    // Anchor inside the window: the compositor bypasses the entire image row.
    assert.equal(compositeTuiLine(anchor, "│ BTW │", 5, 7, 30), anchor);
    // Anchor on a row above the window: compositing the adjacent text row has no image state.
    assert.match(plain(compositeTuiLine(" ".repeat(30), "│ BTW │", 5, 7, 30)), /│ BTW │/);
  }
});


test("compact blank composer and macOS shortcut labels", () => {
  assert.equal(displayBtwKey("alt+/", "darwin"), "⌥/");
  assert.equal(displayBtwKey("ctrl+l", "darwin"), "⌃L");
  assert.equal(displayBtwKey("ctrl+alt+b", "darwin"), "⌃⌥B");
  const tui = { terminal: { rows: 50, columns: 120 }, requestRender() {} } as unknown as TUI;
  const noOp = () => {};
  for (const padding of [0, 2]) {
    const overlay = new BtwOverlayComponent(tui, theme, getKeybindings() as KeybindingsManager,
      () => [], () => "contextual", () => "medium", noOp, noOp, noOp,
      () => true, () => "off", () => "BTW", new TranscriptViewport(), () => padding);
    try {
      overlay.focused = true;
      overlay.setDraft("probe");
      const rows = overlay.render(52).map(plain);
      assert.equal(rows.length, 9);
      assert.match(rows[1], /^│● BTW.*Side chat│$/);
      assert.match(rows[3], /Ask a side question\./);
      const position = rows.find((row) => row.includes("probe"))!.indexOf("probe");
      assert.equal(rows.find((row) => row.includes("Working"))!.search(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/), position);
      assert.equal(position, 1 + padding);
      assert.match(rows.at(-2)!, /No model│$/);
    } finally { overlay.dispose(); }
  }
});


test("exactly one unpainted gap before the next user card", () => {
  for (const width of [28, 80]) {
    const entries = [{ type: "user-message", text: "第一问" }, { type: "assistant-text", text: "上一轮回答" },
      { type: "user-message", text: "第二问" }] as const;
    const rows = renderTranscript(entries, theme, width);
    const first = renderTranscript(entries.slice(0, 1), theme, width);
    assert.deepEqual(rows.slice(0, first.length), first);
    const second = rows.findIndex(({ line }) => plain(line).includes("第二问"));
    const answer = rows.findIndex(({ line }) => plain(line).includes("上一轮回答"));
    assert.equal(second - answer, 3);
    assert.equal(rows[answer + 1].line, "");
    assert.equal(rows[answer + 1].toggle, undefined);
    assert.equal(rows[second - 1].line, rows[second + 1].line);
    assert.notEqual(rows[second - 1].line, "");
  }
});

test("wheel events are consumed on overlay borders and new commands are registered", () => {
  const names = new Set(BTW_COMMANDS.map((c) => c.name));
  assert.ok(names.has("btw:copy"));
  assert.ok(names.has("btw:compact"));
  let renders = 0;
  const tui = { terminal: { rows: 30, columns: 80 }, requestRender() { renders++; } } as unknown as TUI;
  const noOp = () => {};
  const viewport = new TranscriptViewport();
  const entries = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, turnId: 1, type: "assistant-text" as const, text: `line ${i}`, streaming: false }));
  const overlay = new BtwOverlayComponent(tui, theme, getKeybindings() as KeybindingsManager,
    () => entries, () => "contextual", () => "medium", noOp, noOp, noOp,
    () => false, () => "off", () => "BTW", viewport);
  try {
    overlay.render(52);
    // Wheel on left border (x=0) and zero-delta wheel must both be consumed without leaking to main session.
    const onBorder = overlay.handleMouse({ type: "wheel", x: 0, y: 3, screenX: 10, screenY: 4, width: 52, height: 20, wheelDelta: -3 } as never);
    assert.equal(onBorder?.handled, true);
    assert.equal(viewport.following, false);
    assert.ok(renders > 0);
    const zeroDelta = overlay.handleMouse({ type: "wheel", x: 51, y: 3, screenX: 61, screenY: 4, width: 52, height: 20, wheelDelta: 0 } as never);
    assert.equal(zeroDelta?.handled, true);
  } finally { overlay.dispose(); }
});
