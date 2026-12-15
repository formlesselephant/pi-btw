// From pi-visor 0.2.3; MIT, see ../../LICENSE.visor.
import { homedir } from "node:os";
import { truncateArg } from "./format.js";

const DISPLAY_NAMES: Record<string, string> = {
  bash: "Bash",
  run_command: "Bash",
  execute_command: "Bash",
  powershell: "PowerShell",
  interactive_bash: "InteractiveBash",
  read: "Read",
  read_file: "Read",
  view_file: "Read",
  write: "Write",
  write_file: "Write",
  write_to_file: "Write",
  edit: "Edit",
  edit_file: "Edit",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  ls: "Ls",
  list_dir: "Ls",
  find: "Find",
  find_by_name: "Find",
  grep: "Grep",
  grep_search: "Grep",
  glob: "Glob",
  web_search: "WebSearch",
  search_web: "WebSearch",
  google_search: "GoogleSearch",
  web_fetch: "WebFetch",
  read_url_content: "WebFetch",
  fetch_content: "FetchContent",
  get_search_content: "GetSearchContent",
  source_check: "SourceCheck",
  look_at: "LookAt",
  codemode: "Codemode",
  ask_user_question: "AskUser",
  ask_question: "AskUser",
};

/** Normalize built-in lowercase tool names into PascalCase; keep custom/MCP names as-is. */
export function formatToolDisplayName(name: string): string {
  return DISPLAY_NAMES[name] ?? name;
}

/** Replace home directory with `~` and preserve trailing path segments when truncating. */
export function compactPath(raw: unknown, max = 54): string {
  const input = String(raw ?? "").trim();
  if (!input) return "";
  const home = homedir();
  const s = home && (input === home || input.startsWith(`${home}/`))
    ? `~${input.slice(home.length)}`
    : input;
  if (s.length <= max) return s;

  const prefix = s.startsWith("~/") ? "~/…/" : s.startsWith("/") ? "/…/" : "…/";
  const parts = s.split("/").filter(Boolean);
  if (parts.length === 0) return truncateArg(s, max);

  let tail = parts[parts.length - 1];
  for (let i = parts.length - 2; i >= 0; i--) {
    const candidate = `${parts[i]}/${tail}`;
    if (prefix.length + candidate.length > max) break;
    tail = candidate;
  }
  const result = prefix + tail;
  return result.length <= max ? result : truncateArg(result, max);
}

function compactCommand(raw: unknown, max = 96): string {
  const lines = String(raw ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const first = lines[0].replace(/\s+/g, " ");
  const hasMore = lines.length > 1;
  const suffix = hasMore && first.length < max - 2 ? " …" : "";
  return truncateArg(first, max - suffix.length) + suffix;
}

const GENERIC_ARG_KEYS = [
  "command",
  "CommandLine",
  "path",
  "file_path",
  "file",
  "AbsolutePath",
  "TargetFile",
  "DirectoryPath",
  "Path",
  "url",
  "Url",
  "query",
  "Query",
  "pattern",
  "Pattern",
  "title",
  "subject",
  "name",
  "id",
];

// ── Tool display: arg summaries ──────────────────────────────────────────────
export function toolArgSummary(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "google_search":
    case "web_search":
    case "search_web": {
      const q = (args.query ?? args.Query) as string | undefined;
      return q ? `"${truncateArg(q, 50)}"` : "";
    }
    case "web_fetch":
    case "read_url_content":
      return truncateArg(args.url ?? args.Url ?? args.URL, 50);
    case "fetch_content": {
      if (Array.isArray(args.urls) && args.urls.length > 0) {
        const first = String(args.urls[0] ?? "");
        const more = args.urls.length > 1 ? ` (+${args.urls.length - 1})` : "";
        return truncateArg(first, Math.max(12, 50 - more.length)) + more;
      }
      return truncateArg((args.url as string) ?? (args.urls as string) ?? "", 50);
    }
    case "ask_user_question":
    case "ask_question": {
      if (!Array.isArray(args.questions) || args.questions.length === 0) return "";
      const labels = args.questions
        .map((q) => (q && typeof q === "object" ? String((q as { header?: unknown; question?: unknown }).header ?? (q as { question?: unknown }).question ?? "").trim() : ""))
        .filter(Boolean);
      return labels.length ? truncateArg(labels.join(" · "), 50) : `${args.questions.length} questions`;
    }
    case "get_search_content":
      return String(args.responseId ?? args.url ?? "");
    case "source_check":
      return truncateArg(args.claim ?? "", 50);
    case "ticket_get":
    case "ticket_dispatch":
    case "ticket_update":
      return String(args.id ?? args.ticket ?? "");
    case "ticket_create":
      return truncateArg(args.title ?? args.kind ?? "", 40);
    case "ticket_list":
      return args.project ? String(args.project) : "";
    case "ticket_comment":
    case "ticket_comment_reply":
      return String(args.id ?? "");
    case "TaskList":
    case "web_enable":
    case "project_context":
    case "sessions_dispatchable":
      return "";
    case "session_notify":
      return truncateArg(args.text ?? "", 40);
    case "session_role":
      return String(args.role ?? "");
    case "ack":
      return String(args.kind ?? "");
    case "respond":
      return truncateArg(args.text ?? "", 40);
    case "bash":
    case "run_command":
    case "execute_command":
    case "powershell":
    case "interactive_bash":
      return compactCommand(args.command ?? args.CommandLine ?? args.cmd ?? "", 96);
    case "codemode":
      return compactCommand(args.code ?? "", 96);
    case "TaskCreate":
      return truncateArg(args.subject ?? "", 60);
    case "TaskUpdate":
      return [args.taskId, args.status, args.subject ? truncateArg(args.subject, 60) : ""].filter(Boolean).join(" ");
    case "read":
    case "read_file":
    case "view_file":
    case "write":
    case "write_file":
    case "write_to_file":
    case "edit":
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
    case "ls":
    case "list_dir":
    case "look_at":
      return compactPath(args.path ?? args.file_path ?? args.file ?? args.AbsolutePath ?? args.TargetFile ?? args.DirectoryPath ?? args.Path ?? "");
    case "grep":
    case "grep_search":
      return truncateArg(args.pattern ?? args.Pattern ?? args.query ?? args.Query ?? "", 60);
    case "glob":
    case "find":
    case "find_by_name":
      return compactPath(args.pattern ?? args.Pattern ?? args.path ?? args.SearchDirectory ?? "", 54);
    default: {
      for (const key of GENERIC_ARG_KEYS) {
        const val = args[key];
        if (typeof val === "string" && val.trim()) {
          return key === "path" || key === "file_path" || key === "file" || key === "AbsolutePath" || key === "TargetFile" || key === "DirectoryPath" || key === "Path"
            ? compactPath(val)
            : key === "command" || key === "CommandLine"
              ? compactCommand(val, 60)
              : truncateArg(val.trim(), 50);
        }
      }
      return Object.keys(args).length ? `${Object.keys(args).length} args` : "";
    }
  }
}
