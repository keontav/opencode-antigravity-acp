import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"

type Context = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import { AcpClient, type AcpMcpServer, type AcpPermissionOutcome, type AcpPermissionRequest, type AcpPromptResult, type AcpSessionResult, type AcpSessionUpdate, type AcpUsage } from "./acp"
import { buildModelCatalog, FALLBACK_MODELS, resolveAcpModelTarget, type AcpDiscoveredModel } from "./models"
import { OpenCodeMcpBridge, type OpenCodeToolSpec, type SkillInfo } from "./mcp"
import {
  assistantResponseSignature,
  buildSystemAppend,
  configurationSignature,
  conversationHandoff,
  historySignature,
  latestUserContent,
  messageHasCompaction,
  promptHistory,
} from "./prompt"

export type AcpMode = "default" | "auto_edit" | "yolo"

export interface RuntimeConfig {
  bridgeSkills: boolean
  bridgeTools: boolean
  autoApprove: boolean
  mode: AcpMode
  extraSystemPrompt?: string
  configuredMcpServers: AcpMcpServer[]
  debug?: boolean
  /** Called once per observed model context window, for provider metadata updates. */
  onContextSize?: (modelId: string, size: number) => void
}

interface CapturedContext {
  system: Array<{ type: "text"; text: string }>
  tools: OpenCodeToolSpec[]
  agent?: string
}

interface SessionState {
  key: string
  openCodeSessionId: string
  acpSessionId: string
  modelId?: string
  agent?: string
  canSetModel: boolean
  modelConfigId?: string
  thoughtConfigId?: string
  ephemeral: boolean
  turns: number
  cwd?: string
  systemSignature?: string
  /** Non-system prompt messages the ACP session has already seen. */
  historyLength?: number
  historyHash?: string
  /** Digest of the assistant content streamed for those messages. */
  responseHash?: string
  /** A compaction finished; recreate before the next primary turn. */
  compactionPending?: boolean
}

interface PersistedSession {
  acpSessionId: string
  modelId?: string
  agent?: string
  cwd?: string
  systemSignature?: string
  historyLength?: number
  historyHash?: string
  responseHash?: string
}

interface HistoryMarker {
  historyLength?: number
  historyHash?: string
  responseHash?: string
}

interface StreamControl {
  cancelled: boolean
  closed: boolean
  openCodeSessionId?: string
  cancel?: () => void
  abort?: () => void
}

interface AcpToolStreamState {
  name: string
  title?: string
  kind?: string
  sourceName?: string
  mcp?: { server?: string; tool?: string }
  emitted: boolean
  completed: boolean
  input?: unknown
  output?: unknown
}

type StreamEmit = (part: LanguageModelV3StreamPart) => void

type ToolArgs = Record<string, unknown>

const FILE_PATH_KEYS = ["TargetFile", "target_file", "FilePath", "file_path", "AbsolutePath", "absolute_path", "path"]
const DIRECTORY_PATH_KEYS = ["DirectoryPath", "directory_path", "SearchDirectory", "search_directory", "SearchPath", "search_path", "path"]
const OLD_CONTENT_KEYS = ["TargetContent", "target_content", "old_content", "old_text"]
const NEW_CONTENT_KEYS = ["ReplacementContent", "replacement_content", "CodeContent", "code_content", "new_text", "newText", "content", "Content", "text"]
const QUERY_KEYS = ["Query", "query", "Pattern", "pattern"]
const EXEC_COMMAND_KEYS = ["CommandLine", "command_line", "command"]
const EXEC_CWD_KEYS = ["Cwd", "cwd", "working_dir", "workingDir", "Workdir", "workdir"]

const ACP_METADATA = { "google-acp": { acp: true } }

/**
 * Every canonical Antigravity built-in tool (the `BuiltinTools` values in
 * `google.antigravity.types`). Ephemeral requests disable all of them so a
 * title/compaction/generate turn cannot run tools.
 */
const ACP_BUILTIN_TOOLS = [
  "list_directory",
  "search_directory",
  "find_file",
  "view_file",
  "create_file",
  "edit_file",
  "run_command",
  "ask_question",
  "invoke_subagent",
  "start_subagent", // legacy alias of invoke_subagent; kept so older servers disable it too
  "run_workflow",
  "generate_image",
  "search_web",
  "read_url_content",
  "schedule",
  "finish",
] as const

function isAcpToolPart(part: any): boolean {
  if (part?.type !== "tool-call" && part?.type !== "tool-result") return false
  if (part.providerMetadata?.["google-acp"]) return true
  if (part.native?.acp === true) return true
  return typeof part.name === "string" && part.name.startsWith("acp_")
}

function isAcpMediaPart(part: any): boolean {
  const source = part?.media?.source
  return part?.type === "media" && source?.type === "ref" && source.provider === "google-acp"
}

function summarizeToolResult(part: any): string {
  const result = part?.result
  const value = result && typeof result === "object" && "value" in result ? result.value : result
  let text: string
  if (Array.isArray(value)) {
    text = value.map((item: any) => item?.type === "text" ? String(item.text ?? "") : `[file ${item?.mime ?? ""}]`).join("\n")
  } else if (value && typeof value === "object" && typeof value.text === "string") {
    text = value.text
  } else {
    text = typeof value === "string" ? value : safeJson(value)
  }
  return text.length > 6_000 ? `${text.slice(0, 6_000)}\n[output truncated]` : text
}

/**
 * Other provider protocols cannot serialize Antigravity's provider-executed
 * tool calls/results, so replay them as text when a non-ACP model runs next.
 */
export function sanitizeAcpToolHistory(messages: any[], targetProviderID?: string): void {
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (!Array.isArray(message?.content)) continue
    const assistant = message.role === "assistant"
    let changed = false
    const content: any[] = []
    for (const part of message.content) {
      if (part?.type === "compaction") {
        if (targetProviderID && part.provider === targetProviderID) {
          content.push(part)
          continue
        }
        changed = true
        const text = typeof part.text === "string" && part.text.trim()
          ? part.text
          : "[Antigravity context compaction summary unavailable]"
        content.push({ type: "text", text })
        continue
      }
      if (isAcpMediaPart(part)) {
        changed = true
        content.push({ type: "text", text: `[Antigravity media reference: ${part.media.source.id || "unknown"}]` })
        continue
      }
      if (!assistant || !isAcpToolPart(part)) {
        content.push(part)
        continue
      }
      changed = true
      content.push(part.type === "tool-call"
        ? { type: "text", text: `[Antigravity tool call ${part.name}: ${safeJson(part.input).slice(0, 2_000)}]` }
        : { type: "text", text: `[Antigravity tool ${part.name} result: ${summarizeToolResult(part)}]` })
    }
    if (changed) {
      messages[i] = content.length ? { ...message, content } : { ...message, content: [{ type: "text", text: "[Antigravity turn completed]" }] }
    }
  }
}

function safeJson(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return String(value)
  }
}

function compactToolOutput(value: unknown): string {
  const text = safeJson(value)
  return text.length > 20_000 ? `${text.slice(0, 20_000)}\n[output truncated]` : text
}

function toolInputJson(value: unknown): string {
  if (typeof value === "string") {
    try {
      JSON.parse(value)
      return value
    } catch {
      return JSON.stringify(value)
    }
  }
  return safeJson(value)
}

function splitModelVariant(modelId: string): { base: string; thoughtLevel?: string } {
  const match = /^(.*)-(minimal|low|medium|high|xhigh|extra_high|max)$/.exec(modelId)
  return match ? { base: match[1], thoughtLevel: match[2] } : { base: modelId }
}

function hasToolInput(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false
  if (typeof value === "object" && !Array.isArray(value)) return Object.keys(value as Record<string, unknown>).length > 0
  return true
}

function updateOutput(update: AcpSessionUpdate): unknown {
  if (update.rawOutput !== undefined && update.rawOutput !== null) return update.rawOutput
  const content = update.content
  if (Array.isArray(content)) {
    const text = content.map((part: any) => {
      if (typeof part === "string") return part
      if (part?.type === "text" && typeof part.text === "string") return part.text
      if (part?.type === "content" && typeof part.content?.text === "string") return part.content.text
      return safeJson(part)
    }).filter(Boolean).join("\n")
    if (text) return text
  } else if (content && typeof content === "object") {
    const block = content as { type?: string; text?: string; content?: { text?: string } }
    if (typeof block.text === "string" && block.text) return block.text
    if (typeof block.content?.text === "string" && block.content.text) return block.content.text
  }
  return undefined
}

function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "tool"
}

function asRecord(value: unknown): ToolArgs | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ToolArgs : undefined
}

function stringArg(args: ToolArgs | undefined, keys: readonly string[], allowEmpty = false): string | undefined {
  for (const key of keys) {
    const value = args?.[key]
    if (typeof value === "string" && (allowEmpty || value.trim())) return value
  }
  return undefined
}

function numberArg(args: ToolArgs | undefined, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = args?.[key]
    const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
    if (Number.isFinite(number) && number >= 0) return number
  }
  return undefined
}

function booleanArg(args: ToolArgs | undefined, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const value = args?.[key]
    if (typeof value === "boolean") return value
  }
  return undefined
}

function listArg(args: ToolArgs | undefined, keys: readonly string[]): unknown[] {
  for (const key of keys) {
    const value = args?.[key]
    if (Array.isArray(value)) return value
  }
  return []
}

function acpToolName(update: { title?: string; name?: string }): string {
  const title = typeof update.title === "string" ? update.title.trim() : ""
  const match = /^(?:Running|Run|Loading|Load|Reading|Read|Writing|Write|Editing|Edit|Searching|Search|Fetching|Fetch|Calling|Call)\s+(.+?)(?:\?)?$/.exec(title)
  return match?.[1] || String(update.name || "").trim()
}

function acpMcpMeta(update: AcpSessionUpdate): { server?: string; tool?: string } | undefined {
  const mcp = (update as any)._meta?.mcp
  if (!mcp || typeof mcp !== "object") return undefined
  const tool = typeof mcp.tool === "string" ? mcp.tool.trim() : ""
  const server = typeof mcp.server === "string" ? mcp.server.trim() : ""
  if (!tool && !server) return undefined
  return { ...(tool ? { tool } : {}), ...(server ? { server } : {}) }
}

function mcpInput(value: unknown): ToolArgs {
  const args = asRecord(value)
  return asRecord(args?.arguments) ?? args ?? {}
}

function readInput(path: string, args: ToolArgs | undefined): ToolArgs {
  const input: ToolArgs = { path }
  const start = numberArg(args, ["StartLine", "start_line", "offset", "Offset"])
  const end = numberArg(args, ["EndLine", "end_line"])
  if (start !== undefined && start > 1) input.offset = start
  if (end !== undefined && end > 0) input.limit = Math.max(1, end - ((input.offset as number | undefined) ?? 1) + 1)
  return input
}

function grepInput(pattern: string, path: string | undefined, args: ToolArgs | undefined): ToolArgs {
  const input: ToolArgs = { pattern }
  if (path) input.path = path
  const includes = stringArg(args, ["Includes", "includes", "Include", "include", "Glob", "glob"])
  if (includes) input.include = includes
  if (booleanArg(args, ["IsRegex", "is_regex"]) === false) input.literal = true
  if (booleanArg(args, ["CaseInsensitive", "case_insensitive"]) === true) input.caseSensitive = false
  return input
}

function editInput(path: string, args: ToolArgs | undefined): ToolArgs | undefined {
  const oldString = stringArg(args, OLD_CONTENT_KEYS, true)
  const newString = stringArg(args, NEW_CONTENT_KEYS, true)
  if (newString === undefined) return
  const input: ToolArgs = { path, oldString: oldString ?? "", newString }
  const replaceAll = booleanArg(args, ["AllowMultiple", "allow_multiple"])
  if (replaceAll !== undefined) input.replaceAll = replaceAll
  return input
}

/**
 * Maps Antigravity's built-in ACP tools onto the tool names and argument
 * shapes native OpenCode models use, so the timeline reads like a native turn.
 * MCP tool calls use their own tool name and unwrapped arguments; other
 * unknown tools keep an `acp_` name and pass their arguments through.
 */
export function openCodeToolCall(update: { title?: string; name?: string; kind?: string; rawInput?: unknown; mcp?: { server?: string; tool?: string } }): { name: string; input: ToolArgs } {
  const mcpTool = typeof update.mcp?.tool === "string" ? update.mcp.tool.trim() : ""
  if (mcpTool) return { name: sanitizeToolName(mcpTool), input: mcpInput(update.rawInput) }
  const args = asRecord(update.rawInput)
  const kind = String(update.kind || "").toLowerCase()
  const rawName = acpToolName(update).toLowerCase()
  if (rawName === "skill" || rawName === "skills_list" || rawName.startsWith("oc_")) {
    return { name: sanitizeToolName(rawName), input: mcpInput(update.rawInput) }
  }
  const filePath = stringArg(args, FILE_PATH_KEYS)
  const directory = stringArg(args, DIRECTORY_PATH_KEYS)
  const query = stringArg(args, QUERY_KEYS)
  const unknown = (label: string): { name: string; input: ToolArgs } => ({
    name: sanitizeToolName(label.startsWith("acp_") ? label : `acp_${label || "tool"}`),
    input: args ?? {},
  })

  if (kind === "execute" || rawName === "run_command" || rawName === "shell") {
    const command = stringArg(args, EXEC_COMMAND_KEYS)
    if (command) {
      const input: ToolArgs = { command }
      const workdir = stringArg(args, EXEC_CWD_KEYS)
      if (workdir) input.workdir = workdir
      return { name: "shell", input }
    }
    return unknown("run_command")
  }

  switch (rawName) {
    case "view_file":
    case "read_file":
    case "client_view_file": {
      const path = filePath ?? directory
      if (path) return { name: "read", input: readInput(path, args) }
      break
    }
    case "list_directory":
    case "list_dir":
      if (directory ?? filePath) return { name: "read", input: { path: directory ?? filePath! } }
      break
    case "search_directory":
    case "grep_search": {
      const path = directory ?? filePath
      if (query) return { name: "grep", input: grepInput(query, path, args) }
      break
    }
    case "find_file":
    case "find_by_name": {
      const pattern = query ?? "*"
      const input: ToolArgs = { pattern }
      const path = directory ?? filePath
      if (path) input.path = path
      return { name: "glob", input }
    }
    case "create_file":
    case "write_file":
    case "write_to_file":
    case "client_create_file":
      if (filePath) {
        return { name: "write", input: { path: filePath, content: stringArg(args, NEW_CONTENT_KEYS, true) ?? "" } }
      }
      break
    case "edit_file":
    case "client_edit_file":
    case "replace_file_content": {
      if (filePath) {
        const input = editInput(filePath, args)
        const oldString = stringArg(args, OLD_CONTENT_KEYS, true)
        if (input && (rawName === "replace_file_content" || oldString !== undefined)) return { name: "edit", input }
        return { name: "write", input: { path: filePath, content: stringArg(args, NEW_CONTENT_KEYS, true) ?? "" } }
      }
      break
    }
    case "multi_replace_file_content": {
      const chunk = asRecord(listArg(args, ["ReplacementChunks", "replacement_chunks"])[0])
      const path = filePath ?? stringArg(chunk, FILE_PATH_KEYS)
      if (path) {
        const input = editInput(path, chunk)
        if (input) return { name: "edit", input }
      }
      break
    }
    case "read_url_content": {
      const url = stringArg(args, ["Url", "url", "URL"])
      if (url) return { name: "webfetch", input: { url, format: "markdown" } }
      break
    }
    case "search_web": {
      const search = stringArg(args, ["Query", "query"])
      if (search) return { name: "websearch", input: { query: search } }
      break
    }
  }

  if (kind === "read" && (filePath ?? directory)) {
    return { name: "read", input: readInput((filePath ?? directory)!, args) }
  }
  if (kind === "search" && query) {
    return { name: "grep", input: grepInput(query, directory ?? filePath, args) }
  }
  if (kind === "fetch") {
    const url = stringArg(args, ["Url", "url", "URL"])
    if (url) return { name: "webfetch", input: { url, format: "markdown" } }
  }
  if (kind === "edit" && filePath) {
    const input = editInput(filePath, args)
    if (input) return { name: "edit", input }
  }

  return unknown(rawName || kind || "tool")
}

const PERMISSION_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:shell|execute|command|terminal|run_command)$/, "shell"],
  [/^(?:edit|write|delete|move|create|patch|edit_file|create_file|write_file|multi_replace_file_content|replace_file_content)$/, "edit"],
  [/^(?:grep|search|search_directory|grep_search)$/, "grep"],
  [/^(?:glob|find|find_file|find_by_name)$/, "glob"],
  [/^(?:webfetch|fetch|read_url_content|read_url)$/, "webfetch"],
  [/^(?:websearch|search_web|web_search)$/, "websearch"],
  [/^(?:read|view|list|view_file|read_file|list_directory|list_dir)$/, "read"],
]

function permissionKind(value: string): string | undefined {
  const name = value.trim().toLowerCase().replace(/^oc_/, "").replace(/^acp_/, "")
  if (!name) return undefined
  for (const [pattern, action] of PERMISSION_PATTERNS) {
    if (pattern.test(name)) return action
  }
  // Legacy loose matching for names that are not exact native/built-in names.
  if (/(execute|command|shell|terminal)/.test(name)) return "shell"
  if (/(edit|write|delete|move|create|patch)/.test(name)) return "edit"
  if (/(search_web|websearch)/.test(name)) return "websearch"
  if (/(fetch|read_url_content|url_content)/.test(name)) return "webfetch"
  if (/(search|grep)/.test(name)) return "grep"
  if (/(glob|find)/.test(name)) return "glob"
  if (/(read|view|list)/.test(name)) return "read"
  return undefined
}

/**
 * Maps an ACP permission request onto the OpenCode permission action, using
 * the same native tool name that the timeline shows (via openCodeToolCall).
 */
export function permissionAction(tool: AcpPermissionRequest["toolCall"]): string {
  const mapped = openCodeToolCall({
    title: tool?.title,
    name: tool?.name,
    kind: tool?.kind,
    rawInput: tool?.rawInput,
    mcp: tool?._meta?.mcp as { server?: string; tool?: string } | undefined,
  }).name
  const raw = acpToolName({ title: tool?.title, name: tool?.name })
  for (const candidate of [mapped, raw, String(tool?.name || ""), String(tool?.kind || "")]) {
    const action = permissionKind(candidate)
    if (action) return action
  }
  return String(tool?.kind || tool?.name || mapped || "acp").trim().toLowerCase() || "acp"
}

const RESOURCE_KEYS = new Set([
  "commandline",
  "command_line",
  "command",
  "targetfile",
  "target_file",
  "filepath",
  "file_path",
  "absolutepath",
  "absolute_path",
  "path",
  "cwd",
  "working_dir",
  "workingdir",
  "workdir",
  "directorypath",
  "directory_path",
  "searchdirectory",
  "search_directory",
  "searchpath",
  "search_path",
  "url",
  "query",
  "pattern",
])

export function permissionResources(tool: AcpPermissionRequest["toolCall"]): string[] {
  const resources: string[] = []
  const seen = new Set<string>()
  const add = (value: unknown) => {
    if (typeof value !== "string") return
    const text = value.trim()
    if (!text || seen.has(text)) return
    seen.add(text)
    resources.push(text)
  }
  const visit = (value: unknown, depth: number) => {
    if (depth > 5 || value === null || value === undefined) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value !== "object") return
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (RESOURCE_KEYS.has(key.toLowerCase().replace(/-/g, "_"))) {
        if (typeof item === "string") add(item)
        else visit(item, depth + 1)
      } else if (typeof item === "object") {
        visit(item, depth + 1)
      }
    }
  }
  visit(tool?.rawInput ?? {}, 0)
  for (const location of tool?.locations || []) add(location?.path)
  return resources.length ? resources : [tool?.title || tool?.name || tool?.kind || "ACP tool"]
}

/**
 * ACP 1.5 reports net uncached input tokens and a total that includes cache
 * reads/writes; ACP 1.4 reports gross input tokens. Both shapes share the same
 * field names, so detect 1.5 by checking that the total is the inclusive sum.
 */
export function convertUsage(usage?: AcpUsage, update?: { used?: number; size?: number }): LanguageModelV3Usage {
  const input = Number(usage?.inputTokens || 0)
  const output = Number(usage?.outputTokens || 0)
  const reasoning = Number(usage?.thoughtTokens || 0)
  const cacheRead = Number(usage?.cachedReadTokens || 0)
  const cacheWrite = Number(usage?.cachedWriteTokens || 0)
  const total = Number(usage?.totalTokens || 0)
  const inclusive = cacheRead + cacheWrite > 0
    && total > 0
    && Math.abs(total - (input + cacheRead + cacheWrite + output)) <= 2
  // Usage updates carry context occupancy even when the turn usage is absent.
  const usedFallback = !input && Number(update?.used || 0) > 0 ? Number(update?.used) : 0
  return {
    inputTokens: {
      total: inclusive ? input + cacheRead + cacheWrite : input || usedFallback || undefined,
      noCache: inclusive
        ? input
        : input
          ? Math.max(0, input - cacheRead - cacheWrite)
          : usedFallback || undefined,
      cacheRead: cacheRead || undefined,
      cacheWrite: cacheWrite || undefined,
    },
    outputTokens: {
      total: output || undefined,
      text: output ? Math.max(0, output - reasoning) : undefined,
      reasoning: reasoning || undefined,
    },
    raw: {
      ...(usage || {}),
      ...(update || {}),
    },
  }
}

export interface FinishDecision {
  reason: LanguageModelV3GenerateResult["finishReason"]
  error?: string
}

/**
 * Maps an ACP stop reason exactly. Unknown reasons are a normal stop: mapping
 * them to `error` would surface OpenCode's retry/continue loops for routine
 * provider-specific values.
 */
export function finishReason(raw?: string, usage?: { used?: number; size?: number }): FinishDecision {
  const value = (raw || "").toLowerCase()
  switch (value) {
    case "max_tokens":
      if (usage?.used !== undefined && usage.size !== undefined && usage.size > 0 && usage.used >= 0.98 * usage.size) {
        return { reason: { unified: "error", raw }, error: "Antigravity context window is exhausted" }
      }
      return { reason: { unified: "length", raw } }
    case "max_turn_requests":
    case "cancelled":
    case "canceled":
    case "end_turn":
      return { reason: { unified: "stop", raw } }
    case "refusal":
      return {
        reason: { unified: "error", raw },
        error: "Antigravity quota exhausted: the request was refused because the account's usage quota is exhausted (QUOTA_EXHAUSTED). Wait for the quota to reset or switch accounts/models.",
      }
    default:
      return { reason: { unified: "stop", raw } }
  }
}

const ANSWER_PREFIX = "User has answered your questions: "
const ANSWER_SUFFIX = ". You can now continue with the user's answers in mind."

function dequote(value: string): string {
  return value.replace(/\\"/g, '"').replace(/^"/, "").replace(/"$/, "")
}

/** Reads the answer to one question from OpenCode's question-tool result text. */
function parseQuestionToolAnswer(text: string, question: string): string | undefined {
  const value = text.trim()
  if (!value.startsWith(ANSWER_PREFIX) || !value.endsWith(ANSWER_SUFFIX)) return undefined
  const body = value.slice(ANSWER_PREFIX.length, value.length - ANSWER_SUFFIX.length)
  const exact = `"${question}"="`
  let start: number | undefined
  if (body.startsWith(exact)) start = exact.length
  else {
    const marker = body.indexOf('="')
    if (marker >= 0 && dequote(body.slice(0, marker + 1)) === question) start = marker + 2
  }
  if (start === undefined || !body.endsWith('"') || body.length - 1 < start) return undefined
  const answer = body.slice(start, body.length - 1)
  return answer && answer !== "Unanswered" ? answer : undefined
}

function questionToolAnswer(result: { output?: unknown; content?: unknown }, question: string): string | undefined {
  const output = result?.output
  if (output && typeof output === "object" && Array.isArray((output as { answers?: unknown }).answers)) {
    const first = (output as { answers: unknown[] }).answers[0]
    const label = Array.isArray(first) ? first.find((item) => typeof item === "string" && item.trim()) : first
    if (typeof label === "string" && label.trim()) return label.trim()
  }
  const content = result?.content
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part: any) => part?.type === "text" ? String(part.text ?? "") : "").join("\n")
      : ""
  return parseQuestionToolAnswer(text, question)
}

function exposesModelCatalog(session: AcpSessionResult): boolean {
  if (session.models?.availableModels?.length) return true
  return Boolean(session.configOptions?.find((option) => option.id === "model")?.options?.length)
}

const ERROR_NOTICE_PATTERNS: readonly RegExp[] = [
  /^Agent execution error\b/i,
  /^Usage Limit Reached\b/i,
  /^The MCP server '.+' failed to initialize\b/i,
  /^MCP load failed\b/i,
  /^Error \d+, Message:/,
  /\b(?:RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|PERMISSION_DENIED)\b/,
  /API error \(attempt\b/i,
]

const ERROR_NOTICE_LIMIT = 2_000

function isErrorNotice(text: string): boolean {
  const value = text.trimStart()
  return ERROR_NOTICE_PATTERNS.some((pattern) => pattern.test(value))
}

function truncateNotice(text: string): string {
  return text.length > ERROR_NOTICE_LIMIT ? `${text.slice(0, ERROR_NOTICE_LIMIT)}…` : text
}

export class AntigravityRuntime {
  private readonly ctx: Context
  private readonly client: AcpClient
  private readonly bridge: OpenCodeMcpBridge
  private readonly config: RuntimeConfig
  private readonly contexts = new Map<string, CapturedContext>()
  private readonly sessions = new Map<string, SessionState>()
  private readonly toolAllowlists = new Map<string, OpenCodeToolSpec[]>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly activeStreams = new Set<StreamControl>()
  private readonly contextSizes = new Map<string, number>()
  private readonly signatureDirty = new Set<string>()
  private modelCatalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS
  private disposed = false

  constructor(ctx: Context, client: AcpClient, config: RuntimeConfig) {
    this.ctx = ctx
    this.client = client
    this.config = config
    this.bridge = new OpenCodeMcpBridge({
      getSkills: () => this.skills(),
      getTools: (sessionId) => this.toolSpecs(sessionId),
      executeTool: (sessionId, name, input, signal) => this.executeTool(sessionId, name, input, signal),
      skills: config.bridgeSkills,
      tools: config.bridgeTools,
      debug: false,
    })
  }

  private log(message: string, data?: unknown): void {
    if (!this.config.debug) return
    if (data === undefined) console.error(`[google-acp] ${message}`)
    else console.error(`[google-acp] ${message}`, data)
  }

  private recordContextSize(modelId: string, size: number): void {
    if (!(size > 0) || this.contextSizes.get(modelId) === size) return
    this.contextSizes.set(modelId, size)
    try {
      this.config.onContextSize?.(modelId, size)
    } catch (error) {
      this.log("Context size callback failed", error)
    }
  }

  private storageKey(sessionId: string): string {
    return `antigravity-acp.session.${sessionId}`
  }

  private async loadPersisted(sessionId: string): Promise<PersistedSession | undefined> {
    if (typeof this.ctx.storage?.get !== "function") return undefined
    try {
      const value = await this.ctx.storage.get(this.storageKey(sessionId))
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
      const record = value as Record<string, unknown>
      if (typeof record.acpSessionId !== "string" || !record.acpSessionId) return undefined
      return {
        acpSessionId: record.acpSessionId,
        modelId: typeof record.modelId === "string" ? record.modelId : undefined,
        agent: typeof record.agent === "string" ? record.agent : undefined,
        cwd: typeof record.cwd === "string" ? record.cwd : undefined,
        systemSignature: typeof record.systemSignature === "string" ? record.systemSignature : undefined,
        historyLength: typeof record.historyLength === "number" ? record.historyLength : undefined,
        historyHash: typeof record.historyHash === "string" ? record.historyHash : undefined,
        responseHash: typeof record.responseHash === "string" ? record.responseHash : undefined,
      }
    } catch (error) {
      this.log("Could not read persisted ACP session", error)
      return undefined
    }
  }

  private async storePersisted(state: SessionState): Promise<void> {
    if (state.ephemeral || typeof this.ctx.storage?.set !== "function") return
    const record: Record<string, string | number> = {
      acpSessionId: state.acpSessionId,
      ...(state.modelId ? { modelId: state.modelId } : {}),
      ...(state.agent ? { agent: state.agent } : {}),
      ...(state.cwd ? { cwd: state.cwd } : {}),
      ...(state.systemSignature ? { systemSignature: state.systemSignature } : {}),
      ...(state.historyLength !== undefined ? { historyLength: state.historyLength } : {}),
      ...(state.historyHash ? { historyHash: state.historyHash } : {}),
      ...(state.responseHash ? { responseHash: state.responseHash } : {}),
    }
    try {
      await this.ctx.storage.set(this.storageKey(state.openCodeSessionId), record as any)
    } catch (error) {
      this.log("Could not persist ACP session", error)
    }
  }

  private async removePersisted(sessionId: string): Promise<void> {
    if (typeof this.ctx.storage?.remove !== "function") return
    try {
      await this.ctx.storage.remove(this.storageKey(sessionId))
    } catch (error) {
      this.log("Could not remove persisted ACP session", error)
    }
  }

  private async sessionDirectory(sessionId: string): Promise<string> {
    try {
      const info = await this.ctx.session?.get?.({ sessionID: sessionId as any })
      const directory = (info as any)?.location?.directory
      if (typeof directory === "string" && directory) return directory
    } catch (error) {
      this.log("Could not resolve session directory; using the plugin location", error)
    }
    return this.ctx.location.directory
  }

  /**
   * ACP already has its own copy of the conversation. Continue only when the
   * prompt prefix is unchanged and the single new assistant message is exactly
   * the response this provider streamed. Anything else needs a fresh handoff.
   */
  private continuation(marker: HistoryMarker, prompt: LanguageModelV3CallOptions["prompt"]): { ok: boolean; reason?: string } {
    if (marker.historyLength === undefined || !marker.historyHash) return { ok: true }
    const history = promptHistory(prompt)
    if (history.length < marker.historyLength) {
      return { ok: false, reason: "prompt history is shorter than the ACP session" }
    }
    if (historySignature(history.slice(0, marker.historyLength)) !== marker.historyHash) {
      return { ok: false, reason: "prompt history was edited or compacted" }
    }
    const unseen = history.slice(marker.historyLength)
    if (unseen.some(messageHasCompaction)) {
      return { ok: false, reason: "prompt history contains a compaction" }
    }
    const assistants = unseen.filter((message) => message.role === "assistant")
    if (assistants.length > 1) {
      return { ok: false, reason: `${assistants.length} new assistant messages since the ACP turn` }
    }
    if (assistants.length === 1 && marker.responseHash && assistantResponseSignature(assistants[0]) !== marker.responseHash) {
      return { ok: false, reason: "new assistant message was not produced by this ACP session" }
    }
    return { ok: true }
  }

  public markInstructionsChanged(sessionId: string): void {
    // The next turn compares the freshly captured prompt instead of acting now.
    this.signatureDirty.add(sessionId)
  }

  private async recordTurn(state: SessionState | undefined, prompt: LanguageModelV3CallOptions["prompt"], response: any[]): Promise<void> {
    if (!state || state.ephemeral) return
    const history = promptHistory(prompt)
    state.historyLength = history.length
    state.historyHash = historySignature(history)
    state.responseHash = assistantResponseSignature(response)
    await this.storePersisted(state)
  }

  async start(): Promise<void> {
    if (this.config.bridgeSkills || this.config.bridgeTools) await this.bridge.start()
  }

  captureContext(sessionId: string, input: { system: Array<{ type: "text"; text: string }>; tools: Record<string, { description: string; input: unknown }>; agent?: string }): void {
    this.contexts.set(sessionId, {
      system: input.system.map((part) => ({ type: "text" as const, text: part.text })),
      tools: Object.entries(input.tools).map(([name, tool]) => ({ id: name, name, description: tool.description, input: tool.input })),
      agent: input.agent,
    })
  }

  model(modelId: string): LanguageModelV3 {
    return new AntigravityLanguageModel(this, modelId)
  }

  async discoverModels(): Promise<AcpDiscoveredModel[]> {
    const session = await this.client.newSession({ cwd: this.ctx.location.directory, mcpServers: [] })
    try {
      const catalog = buildModelCatalog(session)
      this.modelCatalog = catalog
      return catalog
    } finally {
      await this.client.closeSession(session.sessionId)
    }
  }

  async handlePermission(request: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    const tool = request.toolCall
    // Antigravity sends ask_question as a fake permission with an
    // `interaction_` tool call. Bridge it to OpenCode's question tool before
    // auto-approval could answer it with an arbitrary option.
    if (String(tool?.toolCallId || "").startsWith("interaction_")) return this.askQuestion(request)

    const options = request.options || []
    const allowOnce = options.find((option) => option.kind === "allow_once" || option.optionId === "allow_once")
      || options.find((option) => option.kind === "allow" || option.optionId === "allow")
    const allowAlways = options.find((option) => option.kind === "allow_always" || option.optionId === "allow_always")
    const allow = allowOnce || allowAlways
    const deny = options.find((option) => option.kind === "reject_once" || option.optionId === "reject_once")
      || options.find((option) => option.kind === "reject_always" || option.optionId === "reject_always")
      || options.find((option) => option.kind === "deny" || option.optionId === "deny")

    const meta = tool?._meta?.mcp as { server?: string; tool?: string } | undefined
    const ownMcp = meta?.server === "opencode-acp" || meta?.tool === "skill" || meta?.tool === "skills_list" || String(tool?.name || "").startsWith("oc_")
    if (ownMcp || this.config.autoApprove) {
      return allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" }
    }

    const state = [...this.sessions.values()].find((item) => item.acpSessionId === request.sessionId)
    const context = state ? this.contexts.get(state.openCodeSessionId) : undefined
    if (!state || !context) return { outcome: "cancelled" }

    const callId = tool?.toolCallId || `call_acp_${randomUUID()}`
    try {
      await this.ctx.permission.assert({
        sessionID: state.openCodeSessionId as any,
        agent: (context.agent || "build") as any,
        action: permissionAction(tool),
        resources: permissionResources(tool),
        metadata: { provider: "google-acp", toolCall: tool },
        source: { type: "tool", messageID: `msg_acp_${callId}`, id: callId },
      })
      // OpenCode's assert has no "always" result, so a successful check grants
      // one ACP action only; an always rule is used only when it is the sole allow option.
      return allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" }
    } catch {
      return deny ? { outcome: "selected", optionId: deny.optionId } : { outcome: "cancelled" }
    }
  }

  private async askQuestion(request: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    const state = [...this.sessions.values()].find((item) => item.acpSessionId === request.sessionId)
    const context = state ? this.contexts.get(state.openCodeSessionId) : undefined
    if (!state || !context) return { outcome: "cancelled" }
    const question = String(request.toolCall?.title || "").trim() || "Question"
    const options = request.options || []
    try {
      const tools = await this.ctx.tool.list()
      const tool = tools.find((item) => item.id === "question")
      if (!tool) return { outcome: "cancelled" }
      const callId = `call_acp_${randomUUID()}`
      const result = await tool.execute({
        questions: [{
          header: "Question",
          question,
          options: options.map((option) => ({ label: String(option.name || option.optionId), description: "" })),
        }],
      } as any, {
        sessionID: state.openCodeSessionId as any,
        agent: (context.agent || "build") as any,
        messageID: `msg_acp_${callId}` as any,
        id: callId as any,
        progress: async () => {},
        signal: new AbortController().signal,
      })
      const answer = questionToolAnswer(result, question)
      const selected = answer
        ? options.find((option) => String(option.name || option.optionId || "").trim() === answer)
        : undefined
      return selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" }
    } catch (error) {
      this.log("Question bridge failed; cancelling", error)
      return { outcome: "cancelled" }
    }
  }

  /** The next primary turn recreates the ACP session from the compacted prompt. */
  private markCompactionPending(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (state) state.compactionPending = true
  }

  async forgetSession(sessionId: string): Promise<void> {
    for (const control of this.activeStreams) {
      if (control.openCodeSessionId !== sessionId) continue
      control.cancelled = true
      control.abort?.()
      control.cancel?.()
    }
    const states = [...this.sessions.values()].filter((state) => state.openCodeSessionId === sessionId)
    for (const state of states) this.sessions.delete(state.key)
    this.contexts.delete(sessionId)
    this.signatureDirty.delete(sessionId)
    this.toolAllowlists.delete(sessionId)
    await this.removePersisted(sessionId)
    await Promise.allSettled(states.map((state) => this.client.closeSession(state.acpSessionId)))
  }

  async dispose(): Promise<void> {
    this.disposed = true
    // Abort even streams still waiting on the session lock, before their
    // runStream can create or prompt a session.
    for (const control of this.activeStreams) {
      control.cancelled = true
      control.abort?.()
      control.cancel?.()
    }
    const pending = [...this.queues.values()]
    if (pending.length) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000) }),
      ])
      if (timer) clearTimeout(timer)
    }
    await Promise.allSettled([...this.sessions.values()].map((state) => this.client.closeSession(state.acpSessionId)))
    this.sessions.clear()
    this.contexts.clear()
    this.toolAllowlists.clear()
    this.activeStreams.clear()
    this.signatureDirty.clear()
    await this.bridge.stop()
  }

  private async skills(): Promise<SkillInfo[]> {
    try {
      const result = await this.ctx.skill.list()
      return result.data.map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        path: skill.path,
        content: skill.content,
      }))
    } catch {
      return []
    }
  }

  /** Current request's authoritative tool allowlist, seeded from captured context. */
  private toolSpecs(sessionId: string): OpenCodeToolSpec[] {
    return this.toolAllowlists.get(sessionId) ?? this.contexts.get(sessionId)?.tools ?? []
  }

  /** Converts AI SDK function tools into bridge tool specs; provider tools are not executable here. */
  private requestTools(sessionId: string, tools: LanguageModelV3CallOptions["tools"]): OpenCodeToolSpec[] {
    if (tools === undefined) return this.contexts.get(sessionId)?.tools ?? []
    return tools
      .filter((tool) => tool.type === "function")
      .map((tool) => ({
        id: tool.name,
        name: tool.name,
        description: tool.description ?? "",
        input: tool.inputSchema,
      }))
  }

  private mcpServers(sessionId: string): AcpMcpServer[] {
    const servers: AcpMcpServer[] = this.config.configuredMcpServers.filter((server) => server.name !== "opencode-acp")
    if (this.config.bridgeSkills || this.config.bridgeTools) {
      servers.unshift({
        type: "http",
        name: "opencode-acp",
        url: this.bridge.urlForSession(sessionId),
        headers: this.bridge.authHeaders(),
      })
    }
    return servers
  }

  private async ensureSession(input: {
    sessionId: string
    kind: string
    modelId: string
    agent?: string
    prompt: LanguageModelV3CallOptions["prompt"]
    tools?: OpenCodeToolSpec[]
  }): Promise<{ state: SessionState; fresh: boolean; handoff: string }> {
    if (this.disposed) throw new Error("Antigravity ACP runtime is disposed")
    if (this.client.isClosed) {
      this.sessions.clear()
      await this.client.start()
    }
    this.log("Ensuring ACP session", { sessionId: input.sessionId, kind: input.kind, modelId: input.modelId, agent: input.agent })
    const primary = input.kind === "primary"
    const key = primary ? input.sessionId : `${input.sessionId}:${input.kind}:${Date.now()}:${Math.random().toString(36).slice(2)}`
    const directory = await this.sessionDirectory(input.sessionId)
    const context = this.contexts.get(input.sessionId)
    const agent = input.agent || context?.agent
    const system = context?.system || input.prompt.filter((message) => message.role === "system").map((message) => ({ type: "text" as const, text: message.content }))
    const tools = primary ? (input.tools ?? this.requestTools(input.sessionId, undefined)) : []
    if (primary) this.toolAllowlists.set(input.sessionId, tools)
    const skills = primary && this.config.bridgeSkills ? await this.skills() : []
    const append = primary
      ? buildSystemAppend({
        system,
        skills,
        tools,
        bridgeSkills: this.config.bridgeSkills,
        bridgeTools: this.config.bridgeTools,
        extra: this.config.extraSystemPrompt,
      })
      // Ephemeral requests get no skills/tools catalog: they must not act as the agent.
      : system.map((part) => part.text).filter(Boolean).join("\n\n").slice(0, 90_000)
    const mcpServers = primary ? this.mcpServers(input.sessionId) : []
    const disabledTools = primary ? undefined : [...ACP_BUILTIN_TOOLS]
    const signature = configurationSignature({
      agent,
      tools: tools.map((tool) => tool.id),
      skills: skills.map((skill) => skill.id),
      system: [...system.map((part) => part.text), this.config.extraSystemPrompt].filter(Boolean).join("\n\n"),
    })
    const dirty = this.signatureDirty.delete(input.sessionId)
    if (dirty) this.log("Instructions changed; rechecking the ACP session signature", { sessionId: input.sessionId })

    let state = primary ? this.sessions.get(key) : undefined
    let recreate: string | undefined
    if (state && !this.client.isClosed) {
      if (state.compactionPending) {
        recreate = "context was compacted"
      } else if (agent && state.agent !== agent) {
        // ACP only accepts instructions when a session is created, so a stale
        // agent prompt keeps the old mode (e.g. plan) active after a mode switch.
        recreate = `agent changed from ${state.agent || "none"} to ${agent}`
      } else if (state.systemSignature !== undefined && state.systemSignature !== signature) {
        recreate = "system prompt, tools or skills changed"
      } else if (dirty && state.systemSignature === undefined) {
        recreate = "instructions changed on an unverified session"
      } else {
        const continued = this.continuation(state, input.prompt)
        if (!continued.ok) recreate = continued.reason
      }
    }
    if (state && recreate) {
      this.log("Recreating ACP session", { reason: recreate, acpSessionId: state.acpSessionId })
      this.sessions.delete(key)
      await this.client.closeSession(state.acpSessionId)
      await this.removePersisted(input.sessionId)
      state = undefined
    }
    if (state && !this.client.isClosed) {
      if (state.canSetModel && state.modelId !== input.modelId) {
        await this.applyModel(state.acpSessionId, input.modelId, state)
        state.modelId = input.modelId
      }
      if (agent) state.agent = agent
      state.systemSignature = signature
      state.turns++
      await this.storePersisted(state)
      return { state, fresh: false, handoff: "" }
    }

    if (primary && !this.client.isClosed) {
      const persisted = await this.loadPersisted(input.sessionId)
      if (persisted) {
        const resumed = await this.resumeSession({
          key,
          sessionId: input.sessionId,
          modelId: input.modelId,
          agent,
          prompt: input.prompt,
          directory,
          append,
          signature,
          mcpServers,
          disabledTools,
          persisted,
        })
        if (resumed) {
          await this.applyMode(resumed.acpSessionId)
          return { state: resumed, fresh: false, handoff: "" }
        }
      }
    }

    if (this.disposed) throw new Error("Antigravity ACP runtime is disposed")
    this.log("Creating ACP session", { mcpServers: mcpServers.map((server) => server.name), disabledTools: disabledTools?.length })
    const created = await this.client.newSession({
      cwd: directory,
      mcpServers,
      systemPromptAppend: append,
      disabledTools,
    })
    if (this.disposed) {
      await this.client.closeSession(created.sessionId)
      throw new Error("Antigravity ACP runtime is disposed")
    }
    if (exposesModelCatalog(created)) this.modelCatalog = buildModelCatalog(created)
    const modelConfigId = created.configOptions?.find((option) => option.id === "model")?.id
    const thoughtConfigId = created.configOptions?.find((option) => option.id === "thought_level" || option.id === "thinking_level")?.id
    const canSetModel = Boolean(modelConfigId || created.models?.availableModels?.length)
    this.log("ACP session created", { acpSessionId: created.sessionId, modelConfigId, thoughtConfigId })
    const newState: SessionState = {
      key,
      openCodeSessionId: input.sessionId,
      acpSessionId: created.sessionId,
      modelId: canSetModel ? input.modelId : undefined,
      agent,
      canSetModel,
      modelConfigId,
      thoughtConfigId,
      ephemeral: !primary,
      turns: 1,
      cwd: directory,
      systemSignature: signature,
    }
    if (canSetModel) {
      try {
        await this.applyModel(newState.acpSessionId, input.modelId, newState)
      } catch (error) {
        // The model could not be applied; the new ACP session must not leak.
        await this.client.closeSession(created.sessionId)
        throw error
      }
    } else {
      this.log("ACP session exposes no model options; using the server default")
    }
    await this.applyMode(newState.acpSessionId)
    this.sessions.set(key, newState)
    await this.storePersisted(newState)
    return { state: newState, fresh: true, handoff: conversationHandoff(input.prompt) }
  }

  private async applyMode(sessionId: string): Promise<void> {
    if (typeof this.client.setMode !== "function") return
    try {
      await this.client.setMode(sessionId, this.config.mode)
    } catch (error) {
      this.log("Could not set ACP session mode; keeping the server default", error)
    }
  }

  private async resumeSession(input: {
    key: string
    sessionId: string
    modelId: string
    agent?: string
    prompt: LanguageModelV3CallOptions["prompt"]
    directory: string
    append: string
    signature: string
    mcpServers: AcpMcpServer[]
    disabledTools?: string[]
    persisted: PersistedSession
  }): Promise<SessionState | undefined> {
    const { persisted } = input
    if (typeof this.client.resumeSession !== "function") {
      await this.removePersisted(input.sessionId)
      return undefined
    }
    if (persisted.systemSignature && persisted.systemSignature !== input.signature) {
      this.log("ACP session configuration changed; creating a new one", { acpSessionId: persisted.acpSessionId })
      await this.removePersisted(input.sessionId)
      return undefined
    }
    const continued = this.continuation(persisted, input.prompt)
    if (!continued.ok) {
      this.log("ACP session history no longer matches the prompt; creating a new one", { reason: continued.reason })
      await this.removePersisted(input.sessionId)
      return undefined
    }
    let resumed: AcpSessionResult | undefined
    try {
      resumed = await this.client.resumeSession({
        sessionId: persisted.acpSessionId,
        cwd: input.directory,
        mcpServers: input.mcpServers,
        systemPromptAppend: input.append,
        disabledTools: input.disabledTools,
      })
      if (this.disposed) {
        await this.client.closeSession(resumed.sessionId)
        return undefined
      }
      if (exposesModelCatalog(resumed)) this.modelCatalog = buildModelCatalog(resumed)
      const modelConfigId = resumed.configOptions?.find((option) => option.id === "model")?.id
      const thoughtConfigId = resumed.configOptions?.find((option) => option.id === "thought_level" || option.id === "thinking_level")?.id
      const canSetModel = Boolean(modelConfigId || resumed.models?.availableModels?.length)
      const currentModel = typeof resumed.models?.currentModelId === "string" ? resumed.models.currentModelId : persisted.modelId
      const state: SessionState = {
        key: input.key,
        openCodeSessionId: input.sessionId,
        acpSessionId: resumed.sessionId || persisted.acpSessionId,
        modelId: canSetModel ? currentModel : undefined,
        agent: input.agent,
        canSetModel,
        modelConfigId,
        thoughtConfigId,
        ephemeral: false,
        turns: 1,
        cwd: input.directory,
        systemSignature: input.signature,
        historyLength: persisted.historyLength,
        historyHash: persisted.historyHash,
        responseHash: persisted.responseHash,
      }
      this.log("ACP session resumed", { acpSessionId: state.acpSessionId })
      if (canSetModel && state.modelId !== input.modelId) {
        await this.applyModel(state.acpSessionId, input.modelId, state)
        state.modelId = input.modelId
      } else if (!canSetModel) {
        this.log("Resumed ACP session exposes no model options; using the server default")
      }
      this.sessions.set(input.key, state)
      await this.storePersisted(state)
      return state
    } catch (error) {
      if (resumed) await this.client.closeSession(resumed.sessionId).catch(() => undefined)
      this.log("ACP session resume failed; creating a new one", error)
      await this.removePersisted(input.sessionId)
      return undefined
    }
  }

  private async applyModel(sessionId: string, modelId: string, state?: SessionState): Promise<void> {
    let original: unknown
    try {
      await this.client.setModel(sessionId, modelId)
      return
    } catch (error) {
      original = error
      const message = error instanceof Error ? error.message : String(error)
      if (!/unsupported|unknown method|method not found|-32601|unknown model|-32602/i.test(message)) throw error
    }
    const target = splitModelVariant(modelId)
    try {
      await this.client.setConfigOption(sessionId, state?.modelConfigId || "model", target.base)
      if (target.thoughtLevel) {
        await this.client.setConfigOption(sessionId, state?.thoughtConfigId || "thought_level", target.thoughtLevel)
      }
    } catch {
      // The set_model error is more useful than a follow-up unknown config id error.
      throw original instanceof Error ? original : new Error(String(original))
    }
  }

  private async withSessionLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(sessionId) || Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.catch(() => undefined).then(() => gate)
    this.queues.set(sessionId, tail)
    await previous.catch(() => undefined)
    try {
      return await operation()
    } finally {
      release()
      if (this.queues.get(sessionId) === tail) this.queues.delete(sessionId)
    }
  }

  async stream(modelId: string, options: LanguageModelV3CallOptions) {
    if (this.disposed) throw new Error("Antigravity ACP runtime is disposed")
    const headers = options.headers || {}
    const sessionId = String(headers["x-opencode-session-id"] || `standalone-${Date.now()}`)
    const kind = String(headers["x-opencode-request-kind"] || "primary")
    if (kind === "generate") {
      const forced = options.toolChoice?.type === "tool" || options.toolChoice?.type === "required"
      const structured = options.responseFormat?.type === "json"
      if (forced || structured) {
        const unsupported = [forced ? "forced tools" : "", structured ? "structured output" : ""].filter(Boolean).join(" and ")
        throw new Error(
          `google-acp does not support forced tools or structured output yet (${unsupported}; request kind: generate). Use toolChoice "auto" and a text response format.`,
        )
      }
    }
    const agent = String(headers["x-opencode-agent"] || "").trim() || this.contexts.get(sessionId)?.agent
    const variant = String(headers["x-opencode-model-variant"] || "").trim() || undefined
    const target = resolveAcpModelTarget(this.modelCatalog, modelId, variant)
    this.log("Resolved model target", { modelId, variant, acpModelId: target.acpModelId, agent })
    const control: StreamControl = { cancelled: false, closed: false, openCodeSessionId: sessionId }
    this.activeStreams.add(control)
    const turnAbort = new AbortController()
    control.abort = () => turnAbort.abort(new Error("Stream disposed"))
    const forwardAbort = () => turnAbort.abort(options.abortSignal?.reason || new Error("Aborted"))
    if (options.abortSignal?.aborted) forwardAbort()
    else options.abortSignal?.addEventListener("abort", forwardAbort, { once: true })
    // Ephemeral requests must not queue behind (or block) the primary turn.
    const lockKey = kind === "primary" ? sessionId : `${sessionId}:${kind}:${randomUUID()}`
    const self = this

    return {
      stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          const emit: StreamEmit = (part) => {
            if (control.closed || control.cancelled) return
            try {
              controller.enqueue(part)
            } catch (error) {
              self.log("Stream enqueue failed", error)
              control.closed = true
            }
          }
          const close = () => {
            if (control.closed) return
            self.log("Closing model stream")
            control.closed = true
            try {
              controller.close()
            } catch {
              // The consumer may already have cancelled the stream.
            }
          }
          emit({ type: "stream-start", warnings: [] })
          void self.withSessionLock(lockKey, () => self.runStream(emit, close, target.acpModelId, options, sessionId, kind, agent, turnAbort.signal, control)).catch((error) => {
            if (control.closed || control.cancelled) return
            emit({ type: "error", error: error instanceof Error ? error : new Error(String(error)) })
            emit({ type: "finish", finishReason: { unified: "error", raw: String(error) }, usage: convertUsage() })
            close()
          })
        },
        cancel() {
          self.log("Model stream cancelled by consumer")
          control.cancelled = true
          control.closed = true
          turnAbort.abort(new Error("Cancelled"))
          control.cancel?.()
        },
      }),
    }
  }

  private async runStream(
    emit: StreamEmit,
    close: () => void,
    modelId: string,
    options: LanguageModelV3CallOptions,
    sessionId: string,
    kind: string,
    agent: string | undefined,
    signal: AbortSignal,
    control: StreamControl,
  ): Promise<void> {
    let state: SessionState | undefined
    let unsubscribe: (() => void) | undefined
    let textId: string | undefined
    let reasoningId: string | undefined
    let counter = 0
    let usageUpdate: { used?: number; size?: number } | undefined
    let errorNotice: string | undefined
    let cancelSent = false
    const tools = new Map<string, AcpToolStreamState>()
    const responseParts: any[] = []
    const send: StreamEmit = (part) => {
      if (part.type === "text-delta") {
        const last = responseParts[responseParts.length - 1]
        if (last?.type === "text") last.text += part.delta
        else responseParts.push({ type: "text", text: part.delta })
      } else if (part.type === "tool-call") {
        responseParts.push({ type: "tool-call", toolName: part.toolName, input: part.input })
      }
      emit(part)
    }

    const closeText = () => {
      if (textId) emit({ type: "text-end", id: textId })
      textId = undefined
    }
    const closeReasoning = () => {
      if (reasoningId) emit({ type: "reasoning-end", id: reasoningId })
      reasoningId = undefined
    }
    const cancel = () => {
      if (cancelSent) return
      cancelSent = true
      if (state) this.client.cancel(state.acpSessionId)
    }
    const finishTools = () => {
      for (const [callId, tool] of tools) {
        if (!tool.emitted || tool.completed) continue
        tool.completed = true
        closeText()
        closeReasoning()
        emit({
          type: "tool-result",
          toolCallId: callId,
          toolName: tool.name,
          result: signal.aborted ? "Tool call cancelled." : "Tool call ended before completion.",
          isError: true,
          dynamic: true,
          providerMetadata: ACP_METADATA,
        })
      }
    }
    control.cancel = cancel
    signal.addEventListener("abort", cancel, { once: true })

    try {
      if (signal.aborted) throw signal.reason || new Error("Aborted")
      const requestTools = kind === "primary" ? this.requestTools(sessionId, options.tools) : []
      const prepared = await this.ensureSession({ sessionId, kind, modelId, agent, prompt: options.prompt, tools: requestTools })
      state = prepared.state
      unsubscribe = this.client.subscribe(state.acpSessionId, (update) => this.handleUpdate(update, send, tools, {
        closeText,
        closeReasoning,
        startText: () => {
          closeReasoning()
          if (!textId) {
            textId = `text_${++counter}`
            emit({ type: "text-start", id: textId })
          }
          return textId
        },
        startReasoning: () => {
          closeText()
          if (!reasoningId) {
            reasoningId = `reasoning_${++counter}`
            emit({ type: "reasoning-start", id: reasoningId })
          }
          return reasoningId
        },
        setUsage: (value) => {
          usageUpdate = value
          if (value.size !== undefined) this.recordContextSize(modelId, value.size)
        },
        noteError: (text) => { errorNotice = errorNotice || text },
      }))

      const latest = latestUserContent(options.prompt)
      const blocks: unknown[] = []
      if (prepared.fresh && prepared.handoff) {
        blocks.push({ type: "text", text: prepared.handoff })
      }
      blocks.push(...latest.blocks)
      this.log("Sending ACP prompt", { acpSessionId: state.acpSessionId, modelId, blocks: blocks.length })
      const result = await this.client.prompt(state.acpSessionId, blocks, signal)
      this.log("ACP prompt completed", { acpSessionId: state.acpSessionId, stopReason: result.stopReason })
      closeText()
      closeReasoning()
      finishTools()
      const usage = convertUsage(result.usage, usageUpdate)
      const decision = finishReason(result.stopReason, usageUpdate)
      if (errorNotice) {
        // The ACP server reports execution failures as assistant text; strip
        // that prose and surface it as a real error while keeping any text
        // already streamed before the failure.
        const notice = decision.error && !/quota/i.test(errorNotice) && (result.stopReason || "").toLowerCase() === "refusal"
          ? `${errorNotice}\n\n${decision.error}`
          : errorNotice
        emit({ type: "error", error: new Error(notice) })
        emit({ type: "finish", finishReason: { unified: "error", raw: result.stopReason || "error" }, usage })
        return
      }
      if (decision.error) emit({ type: "error", error: new Error(decision.error) })
      else {
        await this.recordTurn(state, options.prompt, responseParts)
        const cancelled = ["cancelled", "canceled"].includes((result.stopReason || "").toLowerCase())
        if (kind === "compaction" && !cancelled && !signal.aborted && !control.cancelled) {
          // The primary turn may still be in flight; mark it instead of
          // closing its session. The next ensureSession recreates it.
          this.markCompactionPending(sessionId)
        }
      }
      emit({ type: "finish", finishReason: decision.reason, usage })
    } catch (error) {
      this.log("ACP turn failed", error)
      closeText()
      closeReasoning()
      finishTools()
      const aborted = signal.aborted || control.cancelled
      if (!aborted) {
        const normalized = error instanceof Error ? error : new Error(String(error))
        emit({ type: "error", error: normalized })
      }
      emit({
        type: "finish",
        finishReason: aborted ? { unified: "stop", raw: "cancelled" } : { unified: "error", raw: error instanceof Error ? error.message : String(error) },
        usage: convertUsage(undefined, usageUpdate),
      })
    } finally {
      signal.removeEventListener("abort", cancel)
      control.cancel = undefined
      unsubscribe?.()
      if (state?.ephemeral) {
        await this.client.closeSession(state.acpSessionId)
        this.sessions.delete(state.key)
      }
      this.activeStreams.delete(control)
      close()
    }
  }

  private handleUpdate(
    update: AcpSessionUpdate,
    emit: StreamEmit,
    tools: Map<string, AcpToolStreamState>,
    io: {
      closeText: () => void
      closeReasoning: () => void
      startText: () => string
      startReasoning: () => string
      setUsage: (value: { used?: number; size?: number }) => void
      noteError?: (text: string) => void
    },
  ): void {
    this.log("ACP update", { type: update.sessionUpdate, toolCallId: update.toolCallId, status: update.status })
    if (update.sessionUpdate === "agent_message_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined
      const text = content?.text
      if (typeof text !== "string" || !text) return
      if (isErrorNotice(text)) {
        io.noteError?.(truncateNotice(text.trim()))
        return
      }
      io.closeReasoning()
      const id = io.startText()
      emit({ type: "text-delta", id, delta: text })
      return
    }
    if (update.sessionUpdate === "agent_thought_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined
      const text = content?.text
      if (typeof text !== "string" || !text) return
      io.closeText()
      const id = io.startReasoning()
      emit({ type: "reasoning-delta", id, delta: text })
      return
    }
    if (update.sessionUpdate === "usage_update") {
      io.setUsage({ used: update.used, size: update.size })
      return
    }
    if (update.sessionUpdate === "config_option_update") {
      const options = (update as any).configOptions ?? (update as any).config_options
      const model = Array.isArray(options) ? options.find((option: any) => option?.id === "model") : undefined
      if (model?.currentValue) this.log("ACP changed its model selection", { model: model.currentValue })
      return
    }
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return

    const callId = String(update.toolCallId || `acp_${Date.now()}_${Math.random().toString(36).slice(2)}`)
    let tool = tools.get(callId)
    if (!tool) {
      const meta = acpMcpMeta(update)
      const original = String(update.name || update.title || update.kind || meta?.tool || "tool")
      tool = {
        name: sanitizeToolName(original.startsWith("acp_") ? original : `acp_${original}`),
        title: typeof update.title === "string" ? update.title : undefined,
        kind: typeof update.kind === "string" ? update.kind : undefined,
        sourceName: typeof update.name === "string" ? update.name : undefined,
        mcp: meta,
        emitted: false,
        completed: false,
      }
      tools.set(callId, tool)
    } else {
      const meta = acpMcpMeta(update)
      if (meta) tool.mcp = meta
      if (typeof update.title === "string") tool.title = update.title
      if (typeof update.kind === "string") tool.kind = update.kind
      if (typeof update.name === "string") tool.sourceName = update.name
    }
    const incomingInput = update.rawInput !== undefined ? update.rawInput : (update as any).args
    if (incomingInput !== undefined) tool.input = incomingInput
    const output = updateOutput(update)
    if (output !== undefined) tool.output = output
    const status = String(update.status || "").toLowerCase()
    const terminal = status === "completed" || status === "failed" || status === "error" || status === "cancelled" || status === "canceled"
    const failed = status === "failed" || status === "error" || status === "cancelled" || status === "canceled"
    if (!tool.emitted && (hasToolInput(tool.input) || terminal)) {
      io.closeText()
      io.closeReasoning()
      const call = openCodeToolCall({
        title: tool.title ?? update.title,
        name: tool.sourceName ?? update.name,
        kind: tool.kind ?? update.kind,
        rawInput: tool.input,
        mcp: tool.mcp,
      })
      tool.name = call.name
      const input = toolInputJson(call.input)
      emit({ type: "tool-input-start", id: callId, toolName: tool.name, providerExecuted: true, dynamic: true })
      emit({ type: "tool-input-delta", id: callId, delta: input })
      emit({ type: "tool-input-end", id: callId })
      emit({ type: "tool-call", toolCallId: callId, toolName: tool.name, input, providerExecuted: true, dynamic: true, providerMetadata: ACP_METADATA })
      tool.emitted = true
    }
    if (tool.emitted && !tool.completed && terminal) {
      tool.completed = true
      io.closeText()
      io.closeReasoning()
      emit({
        type: "tool-result",
        toolCallId: callId,
        toolName: tool.name,
        result: compactToolOutput(tool.output !== undefined ? tool.output : (tool.title ?? "")),
        isError: failed,
        dynamic: true,
        providerMetadata: ACP_METADATA,
      })
    }
  }

  private async executeTool(sessionId: string, name: string, input: unknown, signal: AbortSignal) {
    // Only a tool the current request advertised may execute, even if the
    // global registry has more implementations.
    const allowed = this.toolSpecs(sessionId)
    if (!allowed.some((item) => item.id === name)) throw new Error(`OpenCode tool is not available to this agent: ${name}`)
    const all = await this.ctx.tool.list()
    const tool = all.find((item) => item.id === name)
    if (!tool) throw new Error(`OpenCode tool not found: ${name}`)
    const context = this.contexts.get(sessionId)
    if (!context) throw new Error(`No OpenCode context for session ${sessionId}`)
    const callId = `call_acp_${randomUUID()}`
    if (!this.config.autoApprove) {
      const resources = permissionResources({ name, rawInput: input })
      await this.ctx.permission.assert({
        sessionID: sessionId as any,
        agent: (context.agent || "build") as any,
        action: tool.id,
        resources,
        metadata: { provider: "google-acp", input },
        source: { type: "tool", messageID: `msg_acp_${callId}`, id: callId },
      })
    }
    return tool.execute(input, {
      sessionID: sessionId as any,
      agent: (context.agent || "build") as any,
      messageID: `msg_acp_${callId}` as any,
      id: callId as any,
      progress: async () => {},
      signal,
    })
  }
}

class AntigravityLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const
  readonly provider = "google-acp"
  readonly modelId: string
  readonly supportedUrls: Record<string, RegExp[]> = {}
  private readonly runtime: AntigravityRuntime

  constructor(runtime: AntigravityRuntime, modelId: string) {
    this.runtime = runtime
    this.modelId = modelId
  }

  async doStream(options: LanguageModelV3CallOptions) {
    return this.runtime.stream(this.modelId, options)
  }

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const { stream } = await this.doStream(options)
    const reader = stream.getReader()
    const content: LanguageModelV3GenerateResult["content"] = []
    let finishReason: LanguageModelV3GenerateResult["finishReason"] = { unified: "stop", raw: undefined }
    let usage: LanguageModelV3Usage = convertUsage()
    const warnings: LanguageModelV3GenerateResult["warnings"] = []
    let error: unknown
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      const part = value
      if (part.type === "text-delta") {
        const last = content[content.length - 1]
        if (last?.type === "text") last.text += part.delta
        else content.push({ type: "text", text: part.delta })
      } else if (part.type === "reasoning-delta") {
        const last = content[content.length - 1]
        if (last?.type === "reasoning") last.text += part.delta
        else content.push({ type: "reasoning", text: part.delta })
      } else if (part.type === "tool-call") {
        content.push({
          type: "tool-call",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: part.input,
          providerExecuted: part.providerExecuted,
          dynamic: part.dynamic,
          providerMetadata: part.providerMetadata,
        })
      } else if (part.type === "tool-result") {
        content.push({
          type: "tool-result",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          result: part.result,
          isError: part.isError,
          dynamic: part.dynamic,
          providerMetadata: part.providerMetadata,
        })
      } else if (part.type === "stream-start") {
        warnings.push(...part.warnings)
      } else if (part.type === "finish") {
        finishReason = part.finishReason
        usage = part.usage
      } else if (part.type === "error") error = part.error
    }
    if (error) throw error
    return { content, finishReason, usage, warnings }
  }
}
