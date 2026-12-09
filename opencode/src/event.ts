import type {
  EnforceSection,
  ErrorHookPayload,
  HookEventName,
  PayloadAnnotations,
  ObserveSection,
  PostToolSection,
  PromptHookPayload,
  Section,
  SessionStartHookPayload,
  Signal,
  StopHookPayload,
  TelemetrySection,
  ToolHookPayload,
  UsageHookPayload,
  UsageRow,
} from "./types.ts"
import { type McpResolution, isRecord, resolveMcpTool, scanPatch, toAbsolute } from "./normalize.ts"

// ---------------------------------------------------------------------------
// Routing a tool call to a policy section
// ---------------------------------------------------------------------------
// Per-API tool tables; routing V1 names under V2 would silently unenforce command exec.
export interface ToolTables {
  readonly enforce: Readonly<Record<string, EnforceSection>>
  readonly telemetry: Readonly<Record<string, PostToolSection>>
  // Recorded before the call runs, never enforced.
  readonly observe: Readonly<Record<string, ObserveSection>>
}

// Reads have no post section: nothing changed to report.
export const V1_TOOLS: ToolTables = {
  enforce: {
    bash: "command_execution",
    read: "file_access_read",
    grep: "file_access_read",
    glob: "file_access_read",
    write: "file_access_write",
    edit: "file_access_write",
    apply_patch: "file_access_write",
    webfetch: "network_access",
    websearch: "network_access",
  },
  telemetry: {
    bash: "post_shell_execution",
    write: "post_write_file",
    edit: "post_write_file",
    apply_patch: "post_write_file",
    webfetch: "post_network_access",
    websearch: "post_network_access",
  },
  observe: {
    skill: "skill_invocation",
    task: "subagent_start",
  },
}

// `execute` runs model-authored TypeScript in a sandbox with no fs, process or network, and
// every tool it calls goes through the tool hooks itself, so it is only recorded.
export const V2_TOOLS: ToolTables = {
  enforce: {
    shell: "command_execution",
    read: "file_access_read",
    grep: "file_access_read",
    glob: "file_access_read",
    write: "file_access_write",
    edit: "file_access_write",
    // V2's name for apply_patch. Same patchText envelope; the only write tool GPT models
    // get, so missing it means no write coverage.
    apply_patch: "file_access_write",
    patch: "file_access_write",
    webfetch: "network_access",
    websearch: "network_access",
  },
  telemetry: {
    shell: "post_shell_execution",
    execute: "post_shell_execution",
    write: "post_write_file",
    edit: "post_write_file",
    apply_patch: "post_write_file",
    patch: "post_write_file",
    webfetch: "post_network_access",
    websearch: "post_network_access",
  },
  observe: {
    skill: "skill_invocation",
    subagent: "subagent_start",
  },
}

export type Classification =
  | { readonly kind: "none" }
  | { readonly kind: "builtin"; readonly section: EnforceSection }
  | { readonly kind: "mcp"; readonly section: "mcp"; readonly resolution: McpResolution }

export function classify(
  toolId: string,
  mcpServers: readonly string[],
  tools: ToolTables = V1_TOOLS,
): Classification {
  const builtin = tools.enforce[toolId]
  if (builtin !== undefined) return { kind: "builtin", section: builtin }

  const resolution = resolveMcpTool(toolId, mcpServers)
  if (resolution.kind === "none") return { kind: "none" }

  return { kind: "mcp", section: "mcp", resolution }
}

export type AfterClassification =
  | { readonly kind: "none" }
  | { readonly kind: "builtin"; readonly section: PostToolSection }
  | { readonly kind: "mcp"; readonly section: "post_mcp"; readonly resolution: McpResolution }

export function classifyAfter(
  toolId: string,
  mcpServers: readonly string[],
  tools: ToolTables = V1_TOOLS,
): AfterClassification {
  const builtin = tools.telemetry[toolId]
  if (builtin !== undefined) return { kind: "builtin", section: builtin }

  const resolution = resolveMcpTool(toolId, mcpServers)
  if (resolution.kind === "none") return { kind: "none" }

  return { kind: "mcp", section: "post_mcp", resolution }
}

// ---------------------------------------------------------------------------
// Shaping the event
// ---------------------------------------------------------------------------

export interface BuildContext {
  readonly tool: string
  readonly sessionID: string
  readonly turnID: string
  readonly callID: string
  readonly cwd: string
}

// Prompt, session and usage events fire outside any tool call: no tool or call id.
export type SessionContext = Omit<BuildContext, "tool" | "callID">

export interface BuildResult<S> {
  readonly section: S
  readonly payloads: readonly ToolHookPayload[]
  readonly signals: readonly Signal[]
}

function str(args: Readonly<Record<string, unknown>>, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === "string" && value !== "") return value
  }
  return undefined
}

// Accept every spelling, so an argument rename does not silently stop matching.
const FILE_PATH_KEYS = ["filePath", "file_path", "path", "file"] as const
const PATCH_KEYS = ["patchText", "patch", "diff"] as const
// `code` is the execute tool's argument (a TS program). Without it the policy sees an
// empty command and every code-mode call passes unexamined.
const COMMAND_KEYS = ["command", "cmd", "code"] as const
const OLD_STRING_KEYS = ["oldString", "old_string"] as const
const NEW_STRING_KEYS = ["newString", "new_string"] as const
const URL_KEYS = ["url"] as const
const QUERY_KEYS = ["query", "q"] as const
// V1 names the skill `name` and the agent `subagent_type`; V2 uses `id` and `agent`.
const SKILL_KEYS = ["id", "name"] as const
const AGENT_KEYS = ["agent", "subagent_type"] as const

// A shell call runs in its `workdir` when it names one.
function shellContext(ctx: BuildContext, args: Readonly<Record<string, unknown>>): BuildContext {
  const workdir = str(args, "workdir")
  return workdir === undefined ? ctx : { ...ctx, cwd: toAbsolute(workdir, ctx.cwd) }
}

// Generic so each builder keeps its exact event and section type.
function envelope<E extends HookEventName, S extends Section>(ctx: SessionContext, event: E, section: S) {
  return {
    payload_version: 1 as const,
    client: "opencode" as const,
    hook_event_name: event,
    session_id: ctx.sessionID,
    turn_id: ctx.turnID,
    cwd: ctx.cwd,
    armor1: { section },
  }
}

function toolPayload(
  ctx: BuildContext,
  event: "PreToolUse" | "PostToolUse",
  input: Readonly<Record<string, unknown>>,
  armor1: PayloadAnnotations,
  response?: unknown,
): ToolHookPayload {
  return {
    payload_version: 1,
    client: "opencode",
    hook_event_name: event,
    session_id: ctx.sessionID,
    turn_id: ctx.turnID,
    call_id: ctx.callID,
    cwd: ctx.cwd,
    tool_name: ctx.tool,
    tool_input: input,
    ...(response !== undefined ? { tool_response: response } : {}),
    armor1,
  }
}

// Args go in tool_input (the policy counts their keys and bytes); the full tool id stays
// at the top level.
function mcpAnnotations(ctx: BuildContext, section: "mcp" | "post_mcp", resolution: McpResolution): PayloadAnnotations {
  return {
    section,
    opencode_tool: ctx.tool,
    ...(resolution.kind === "match"
      ? { mcp: { server: resolution.server, tool: resolution.tool } }
      : {}),
  }
}

// One list of paths a write touches, so before and after sections agree.
function writeTargets(
  ctx: BuildContext,
  section: EnforceSection | TelemetrySection,
  args: Readonly<Record<string, unknown>>,
): { inputs: Record<string, unknown>[]; annotations: PayloadAnnotations[]; signals: Signal[] } {
  if (ctx.tool !== "apply_patch" && ctx.tool !== "patch") {
    const filePath = str(args, ...FILE_PATH_KEYS)
    if (filePath === undefined) return { inputs: [], annotations: [], signals: [] }

    const input: Record<string, unknown> = { file_path: toAbsolute(filePath, ctx.cwd) }
    const content = str(args, "content")
    const oldString = str(args, ...OLD_STRING_KEYS)
    const newString = str(args, ...NEW_STRING_KEYS)
    if (content !== undefined) input["content"] = content
    if (oldString !== undefined) input["old_string"] = oldString
    if (newString !== undefined) input["new_string"] = newString

    return { inputs: [input], annotations: [{ section, opencode_tool: ctx.tool }], signals: [] }
  }

  // apply_patch has no file path argument; every target is inside the patch text.
  const scan = scanPatch(str(args, ...PATCH_KEYS) ?? "")
  const inputs: Record<string, unknown>[] = []
  const annotations: PayloadAnnotations[] = []

  const flat: { path: string; op: PayloadAnnotations["patch_op"]; movePath?: string }[] = []
  for (const target of scan.targets) {
    flat.push({ path: target.path, op: target.op })
    if (target.movePath !== undefined) {
      flat.push({ path: target.movePath, op: target.op, movePath: target.movePath })
    }
  }

  flat.forEach((entry, index) => {
    inputs.push({ file_path: toAbsolute(entry.path, ctx.cwd) })
    annotations.push({
      section,
      opencode_tool: ctx.tool,
      ...(entry.op !== undefined ? { patch_op: entry.op } : {}),
      patch_index: index,
      patch_total: flat.length,
      ...(entry.movePath !== undefined
        ? { patch_move_path: toAbsolute(entry.movePath, ctx.cwd) }
        : {}),
    })
  })

  return { inputs, annotations, signals: scan.wellFormed ? [] : ["patch_unparseable"] }
}

function networkInput(
  ctx: BuildContext,
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const url = str(args, ...URL_KEYS)
  return url !== undefined ? { url } : { query: str(args, ...QUERY_KEYS) ?? "" }
}

export function build(
  ctx: BuildContext,
  classification: Classification,
  args: Readonly<Record<string, unknown>>,
): BuildResult<EnforceSection> | undefined {
  if (classification.kind === "none") return undefined

  if (classification.kind === "mcp") {
    const resolution = classification.resolution
    return {
      section: "mcp",
      payloads: [toolPayload(ctx, "PreToolUse", args, mcpAnnotations(ctx, "mcp", resolution))],
      signals: resolution.kind === "ambiguous" ? ["mcp_ambiguous"] : [],
    }
  }

  const section = classification.section

  if (section === "command_execution") {
    return {
      section,
      payloads: [
        toolPayload(shellContext(ctx, args), "PreToolUse", { command: str(args, ...COMMAND_KEYS) ?? "" }, {
          section,
          opencode_tool: ctx.tool,
        }),
      ],
      signals: [],
    }
  }

  if (section === "network_access") {
    return {
      section,
      payloads: [
        toolPayload(ctx, "PreToolUse", networkInput(ctx, args), { section, opencode_tool: ctx.tool }),
      ],
      signals: [],
    }
  }

  if (section === "file_access_read") {
    // grep and glob search the project dir when no path is given.
    const filePath = str(args, ...FILE_PATH_KEYS) ?? (ctx.tool === "grep" || ctx.tool === "glob" ? ctx.cwd : undefined)
    if (filePath === undefined) return { section, payloads: [], signals: [] }
    return {
      section,
      payloads: [
        toolPayload(ctx, "PreToolUse", { file_path: toAbsolute(filePath, ctx.cwd) }, {
          section,
          opencode_tool: ctx.tool,
        }),
      ],
      signals: [],
    }
  }

  const targets = writeTargets(ctx, section, args)
  return {
    section,
    payloads: targets.inputs.map((input, index) =>
      toolPayload(ctx, "PreToolUse", input, targets.annotations[index]!),
    ),
    signals: targets.signals,
  }
}

export function buildAfterMcp(
  ctx: BuildContext,
  resolution: McpResolution,
  args: Readonly<Record<string, unknown>>,
  response: unknown,
): BuildResult<"post_mcp"> {
  return {
    section: "post_mcp",
    payloads: [toolPayload(ctx, "PostToolUse", args, mcpAnnotations(ctx, "post_mcp", resolution), response ?? "")],
    signals: resolution.kind === "ambiguous" ? ["mcp_ambiguous"] : [],
  }
}

export function shellExitCode(result: unknown): number | null {
  if (!isRecord(result)) return null
  const metadata = result["metadata"]
  if (!isRecord(metadata) || metadata["status"] !== "completed") return null
  if (metadata["timeout"] === true || metadata["signal"]) return null
  const exit = metadata["exit"]
  return typeof exit === "number" && Number.isSafeInteger(exit) && exit >= 0 && exit <= 4294967295 ? exit : null
}

export function buildAfter(
  ctx: BuildContext,
  section: PostToolSection,
  args: Readonly<Record<string, unknown>>,
  exitCode: number | null = null,
  toolUseFailed: boolean | null = null,
): BuildResult<TelemetrySection> {
  if (section === "post_shell_execution") {
    return {
      section,
      payloads: [
        toolPayload(shellContext(ctx, args), "PostToolUse", { command: str(args, ...COMMAND_KEYS) ?? "" }, {
          section,
          opencode_tool: ctx.tool,
        }, { exit_code: exitCode, tool_use_failed: toolUseFailed }),
      ],
      signals: [],
    }
  }

  if (section === "post_network_access") {
    return {
      section,
      payloads: [
        toolPayload(ctx, "PostToolUse", networkInput(ctx, args), { section, opencode_tool: ctx.tool }),
      ],
      signals: [],
    }
  }

  const targets = writeTargets(ctx, section, args)
  return {
    section,
    payloads: targets.inputs.map((input, index) =>
      toolPayload(ctx, "PostToolUse", input, targets.annotations[index]!),
    ),
    signals: targets.signals,
  }
}

export function buildObserve(
  ctx: BuildContext,
  section: ObserveSection,
  args: Readonly<Record<string, unknown>>,
): ToolHookPayload {
  const input = section === "skill_invocation"
    ? { skill: str(args, ...SKILL_KEYS) ?? "" }
    : { agent_type: str(args, ...AGENT_KEYS) ?? "" }
  return toolPayload(ctx, "PreToolUse", input, { section, opencode_tool: ctx.tool })
}

export function buildPrompt(
  ctx: SessionContext,
  prompt: string,
): PromptHookPayload {
  return {
    ...envelope(ctx, "UserPromptSubmit", "before_submit_prompt"),
    prompt,
  }
}

export function buildError(
  ctx: SessionContext,
  error: string,
  details: string,
): ErrorHookPayload {
  return {
    ...envelope(ctx, "StopFailure", "stop_failure"),
    error,
    error_details: details,
  }
}

// Flat text, one segment per model, parsed by the policy's regex_findall + fold (the Codex
// layout). A JSON array here would be collapsed to an object by the Windows interpreter when
// it holds one row; text built into rows inside the program keeps its array shape.
export function usageRecord(rows: readonly UsageRow[]): string {
  return rows
    .map(
      (r) =>
        `model=${r.model};input=${r.input_tokens};output=${r.output_tokens};` +
        `cache_read=${r.cache_read_input_tokens};cache_creation=${r.cache_creation_input_tokens}`,
    )
    .join("|")
}

export function buildUsage(
  ctx: SessionContext,
  scope: "session" | "subagent",
  rows: readonly UsageRow[],
  agentID?: string,
): UsageHookPayload {
  const section = scope === "subagent" ? "model_token_usage_subagent" : "model_token_usage"
  return {
    ...envelope(ctx, "TokenUsage", section),
    usage_record: usageRecord(rows),
    ...(agentID !== undefined ? { agent_id: agentID } : {}),
    armor1: { section, scope },
  }
}

export function buildSessionStart(
  ctx: SessionContext,
  model: string,
  agent: string,
): SessionStartHookPayload {
  return {
    ...envelope(ctx, "SessionStart", "session_start"),
    model,
    // OpenCode cannot tell a fresh start from a resume, so mode is always empty.
    mode: "",
    agent,
  }
}

export function buildStop(ctx: SessionContext): StopHookPayload {
  return {
    ...envelope(ctx, "Stop", "stop"),
    // Always "completed". A failed turn is reported by stop_failure, not by this field.
    status: "completed",
  }
}
