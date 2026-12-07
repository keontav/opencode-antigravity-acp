import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { SkillInfo, OpenCodeToolSpec } from "./mcp"

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image" | "audio"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name: string; mimeType?: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string; text?: string; blob?: string } }

export interface AcpPromptContent {
  text: string
  blocks: AcpPromptBlock[]
}

const ATTACHMENT_FILES = new Set<string>()
let attachmentDir: string | undefined

function attachmentDirectory(): string {
  if (!attachmentDir) attachmentDir = mkdtempSync(join(tmpdir(), "opencode-antigravity-"))
  return attachmentDir
}

function partText(part: any): string {
  if (!part) return ""
  if (part.type === "text" && typeof part.text === "string") return part.text
  if (part.type === "reasoning" && typeof part.text === "string") return part.text
  if (part.type === "file") return `[attachment: ${part.filename || part.mediaType || "file"}]`
  if (part.type === "tool-call") return `[tool call ${part.toolName || part.name}: ${safeStringify(part.input)}]`
  if (part.type === "tool-result") return `[tool result ${part.toolName || part.name}: ${safeStringify(part.output ?? part.result)}]`
  if (part.type === "tool-approval-response") return `[tool approval: ${part.approved ? "approved" : "denied"}]`
  if (part.type === "compaction") {
    return typeof part.text === "string" && part.text.trim() ? `Checkpoint: ${part.text.trim()}` : "[checkpoint]"
  }
  return safeStringify(part)
}

function messageContent(message: any): any[] {
  if (typeof message?.content === "string") return [{ type: "text", text: message.content }]
  return Array.isArray(message?.content) ? message.content : []
}

function stableValue(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value !== "object") return safeStringify(value)
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stableValue((value as Record<string, unknown>)[key])}`).join(",")}}`
}

function toolInputValue(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function toolInputKey(value: unknown): string {
  return stableValue(toolInputValue(value))
}

function messageHistoryKey(message: any): string {
  const parts = messageContent(message).map((part: any) => {
    switch (part?.type) {
      case "text":
        return `text:${part.text ?? ""}`
      case "reasoning":
        // ACP never saw the stored assistant reasoning, so changes to it are
        // not a reason to discard the session.
        return ""
      case "tool-call":
        return `call:${part.toolName ?? part.name ?? ""}:${toolInputKey(part.input)}`
      case "tool-result":
        return `result:${part.toolName ?? part.name ?? ""}:${stableValue(part.output ?? part.result)}`
      case "compaction":
        return `compaction:${part.text ?? part.encrypted ?? part.provider ?? ""}`
      case "file":
        return `file:${part.filename ?? ""}:${part.mediaType ?? ""}`
      default:
        return `${part?.type ?? "unknown"}`
    }
  })
  return `${message?.role ?? "unknown"}:${parts.join("|")}`
}

/** Non-system prompt messages. Their order is the OpenCode conversation order. */
export function promptHistory(prompt: LanguageModelV3Prompt): any[] {
  return prompt.filter((message) => message.role !== "system")
}

/** Stable digest of a prompt-prefix, used to notice edits, reverts and compaction. */
export function historySignature(messages: readonly any[]): string {
  return createHash("sha256").update(messages.map(messageHistoryKey).join("\n")).digest("hex")
}

/**
 * Digest of the assistant content this provider streamed. Text grouping is
 * ignored so a block split on the wire still matches the stored message.
 */
export function assistantResponseSignature(messageOrContent: any): string {
  const content = Array.isArray(messageOrContent) ? messageOrContent : messageContent(messageOrContent)
  const texts: string[] = []
  const calls: string[] = []
  for (const part of content) {
    if (part?.type === "text" && typeof part.text === "string") texts.push(part.text)
    else if (part?.type === "tool-call") calls.push(`${part.toolName ?? part.name ?? ""}:${toolInputKey(part.input)}`)
  }
  return createHash("sha256").update(`text:${texts.join("").trim()}\ntools:${calls.join("\n")}`).digest("hex")
}

export function messageHasCompaction(message: any): boolean {
  return messageContent(message).some((part: any) => part?.type === "compaction")
}

/**
 * Date, time and environment lines change between turns without changing what
 * the agent was told to do. Replace them before comparing system prompts.
 */
export function normalizeSystemPrompt(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:today(?:'s date)?|current date(?: and time)?|date|time|timestamp|datetime|environment|platform|operating system|os|arch(?:itecture)?|cwd|current working directory|working directory|workspace(?: root)?|project root|shell|locale|timezone|time zone|user|username|home(?: directory)?|host(?:name)?)\s*[:=]/i.test(line))
    .map((line) => line
      .replace(/\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day)?\b,?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b/gi, "<date>")
      .replace(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b/gi, "<date>")
      .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g, "<date>")
      .replace(/\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b/g, "<date>")
      .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\s*(?:am|pm)?\b/gi, "<time>"))
    .join("\n")
}

/** Signature of the agent, tools, skills and normalized system prompt. */
export function configurationSignature(input: {
  agent?: string
  tools: readonly string[]
  skills: readonly string[]
  system: string
}): string {
  return createHash("sha256").update(JSON.stringify({
    agent: input.agent || "",
    tools: [...input.tools].sort(),
    skills: [...input.skills].sort(),
    system: normalizeSystemPrompt(input.system),
  })).digest("hex")
}

function messageText(message: any): string {
  if (typeof message.content === "string") return message.content
  if (!Array.isArray(message.content)) return ""
  return message.content.map(partText).filter(Boolean).join("\n")
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

type AttachmentData =
  | { kind: "bytes"; bytes: Uint8Array }
  | { kind: "text"; text: string }
  | { kind: "url"; url: URL }

function decodeBase64(value: string, strict: boolean): Uint8Array | undefined {
  const compact = value.replace(/\s+/g, "")
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return undefined
  if (strict) {
    const bytes = Buffer.from(compact, "base64")
    if (compact.length % 4 !== 0 || bytes.toString("base64").replace(/=+$/, "") !== compact.replace(/=+$/, "")) return undefined
    return new Uint8Array(bytes)
  }
  return new Uint8Array(Buffer.from(compact, "base64"))
}

function parseDataUrl(value: string): Uint8Array | undefined {
  const match = /^data:([^,]*),([\s\S]*)$/i.exec(value)
  if (!match) return undefined
  if (/;base64(?:;|$)/i.test(match[1])) return decodeBase64(match[2], false)
  try {
    return new TextEncoder().encode(decodeURIComponent(match[2]))
  } catch {
    return undefined
  }
}

function attachmentData(data: unknown): AttachmentData | undefined {
  if (data instanceof Uint8Array) return { kind: "bytes", bytes: data }
  if (data instanceof ArrayBuffer) return { kind: "bytes", bytes: new Uint8Array(data) }
  if (typeof data === "string") {
    if (/^data:/i.test(data)) {
      const bytes = parseDataUrl(data)
      return bytes ? { kind: "bytes", bytes } : undefined
    }
    const bytes = decodeBase64(data, true)
    return bytes ? { kind: "bytes", bytes } : { kind: "text", text: data }
  }
  if (data instanceof URL) {
    if (data.protocol !== "data:") return { kind: "url", url: data }
    const bytes = parseDataUrl(data.href)
    return bytes ? { kind: "bytes", bytes } : undefined
  }
  return undefined
}

function isTextual(mediaType: string): boolean {
  return (
    mediaType.startsWith("text/") ||
    ["application/json", "application/xml", "application/javascript", "application/x-javascript", "application/yaml", "application/x-yaml", "application/toml"].includes(mediaType) ||
    mediaType.endsWith("+json") ||
    mediaType.endsWith("+xml")
  )
}

// shortcut: attachment temp files last for the plugin process; cleanupAttachments removes them on dispose.
function writeAttachment(bytes: Uint8Array, filename: string): string {
  const safeName = basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_") || "attachment"
  const hash = createHash("sha256").update(bytes).update(safeName).digest("hex").slice(0, 16)
  const path = join(attachmentDirectory(), `${hash}-${safeName}`)
  if (!ATTACHMENT_FILES.has(path)) {
    try {
      writeFileSync(path, bytes, { mode: 0o600, flag: "wx" })
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error
    }
    ATTACHMENT_FILES.add(path)
  }
  return path
}

export function cleanupAttachments(): void {
  for (const file of ATTACHMENT_FILES) {
    try {
      rmSync(file, { force: true })
    } catch {
      // Already removed.
    }
  }
  ATTACHMENT_FILES.clear()
  if (attachmentDir) {
    try {
      rmSync(attachmentDir, { recursive: true, force: true })
    } catch {
      // Already removed.
    }
    attachmentDir = undefined
  }
}

function fileBlock(part: any): AcpPromptBlock | undefined {
  if (part.type !== "file") return undefined
  const mediaType = String(part.mediaType || "")
  const filename = String(part.filename || "attachment")
  const data = attachmentData(part.data)

  if (data?.kind === "url") {
    // ACP resolves resource_link as a local path; remote URLs become text.
    if (data.url.protocol === "file:") {
      return { type: "resource_link", uri: data.url.href, name: filename, mimeType: mediaType || undefined }
    }
    return { type: "text", text: `[attachment: ${filename} (${data.url.href})]` }
  }

  if (mediaType.startsWith("image/") || mediaType.startsWith("audio/")) {
    if (data?.kind !== "bytes") return undefined
    return {
      type: mediaType.startsWith("audio/") ? "audio" : "image",
      data: Buffer.from(data.bytes).toString("base64"),
      mimeType: mediaType,
    }
  }

  if (isTextual(mediaType)) {
    const text = data?.kind === "text" ? data.text : data?.kind === "bytes" ? Buffer.from(data.bytes).toString("utf8") : undefined
    return text === undefined ? undefined : { type: "text", text: `[file: ${filename}]\n${text}` }
  }

  if (data?.kind !== "bytes" || mediaType !== "application/pdf") return undefined
  return { type: "resource_link", uri: pathToFileURL(writeAttachment(data.bytes, filename)).href, name: filename, mimeType: mediaType }
}

/** User messages that belong to the current request (after the last assistant turn). */
export function currentUserIndices(prompt: LanguageModelV3Prompt): number[] {
  let lastAssistant = -1
  for (let i = 0; i < prompt.length; i++) {
    if (prompt[i].role === "assistant") lastAssistant = i
  }
  const indices: number[] = []
  for (let i = lastAssistant + 1; i < prompt.length; i++) {
    if (prompt[i].role === "user") indices.push(i)
  }
  return indices
}

export function latestUserContent(prompt: LanguageModelV3Prompt): AcpPromptContent {
  const indices = currentUserIndices(prompt)
  // A prompt with no current user turn is not a request to replay old history.
  if (!indices.length) return { text: "Continue.", blocks: [{ type: "text", text: "Continue." }] }

  const blocks: AcpPromptContent["blocks"] = []
  const textParts: string[] = []
  const labelled = indices.length > 1
  for (let n = 0; n < indices.length; n++) {
    const message = prompt[indices[n]] as any
    const before = blocks.length
    const label = `[User message ${n + 1} of ${indices.length}]`
    if (labelled) {
      blocks.push({ type: "text", text: label })
      textParts.push(label)
    }
    for (const part of messageContent(message)) {
      if (part.type === "text") {
        textParts.push(part.text)
        blocks.push({ type: "text", text: part.text })
      } else {
        const block = fileBlock(part)
        if (block) {
          blocks.push(block)
          if (block.type === "text") textParts.push(block.text)
        } else {
          const text = partText(part)
          if (text) {
            textParts.push(text)
            blocks.push({ type: "text", text })
          }
        }
      }
    }
    if (blocks.length === before && labelled) {
      blocks.pop()
      textParts.pop()
    }
  }
  if (!blocks.length) blocks.push({ type: "text", text: "Continue." })
  return { text: textParts.join("\n\n"), blocks }
}

const HANDOFF_HEADER = "Historical conversation context from earlier turns (not a new user request):"
const HANDOFF_TRUNCATED = "[Earlier conversation truncated]"

interface HandoffEntry {
  excluded: boolean
  realUser: boolean
  text: string
}

function handoffEntry(message: any, excluded: boolean): HandoffEntry | undefined {
  const parts = messageContent(message)
  const segments: string[] = []
  let realUser = false
  let checkpoint = false
  for (const part of parts) {
    if (part?.type === "compaction") {
      checkpoint = true
      const text = typeof part.text === "string" ? part.text.trim() : ""
      segments.push(text ? `Checkpoint: ${text}` : "[checkpoint]")
      continue
    }
    const text = partText(part).trim()
    if (!text) continue
    if (message.role === "user") realUser = true
    segments.push(text)
  }
  if (!segments.length) return undefined
  const role = message.role === "assistant" ? "Assistant" : message.role === "tool" ? "Tool" : message.role === "user" ? "User" : "Message"
  const text = checkpoint && !realUser ? segments.join("\n") : `${role}: ${segments.join("\n")}`
  return { excluded, realUser, text }
}

/**
 * Message-boundary handoff. The first real user request and the newest
 * checkpoint are pinned; remaining budget goes to the newest messages first,
 * so the oldest middle messages are dropped. A single oversized message is
 * kept whole rather than cut mid-message.
 */
export function conversationHandoff(
  prompt: LanguageModelV3Prompt,
  limit = 32_000,
  options: { exclude?: Iterable<number> } = {},
): string {
  const excluded = new Set(options.exclude ?? currentUserIndices(prompt))
  const entries: HandoffEntry[] = []
  let latestCheckpoint = -1
  prompt.forEach((message, index) => {
    if (message.role === "system") return
    const entry = handoffEntry(message, excluded.has(index))
    if (!entry) return
    if (entry.text.includes("Checkpoint:")) latestCheckpoint = entries.length
    entries.push(entry)
  })
  if (!entries.length) return ""

  const firstUser = entries.findIndex((entry) => entry.realUser && !entry.excluded)
  const keep = new Set<number>()
  if (firstUser >= 0) keep.add(firstUser)
  if (latestCheckpoint >= 0) keep.add(latestCheckpoint)
  const available = entries.map((_entry, index) => index).filter((index) => !entries[index].excluded || keep.has(index))
  const newest = available[available.length - 1]

  let budget = limit - HANDOFF_HEADER.length - HANDOFF_TRUNCATED.length - 8
  for (const index of keep) budget -= entries[index].text.length + 2
  for (let i = available.length - 1; i >= 0; i--) {
    const index = available[i]
    if (keep.has(index)) continue
    const cost = entries[index].text.length + 2
    if (cost <= budget) {
      keep.add(index)
      budget -= cost
    } else if (index === newest) {
      // Keeping the newest whole is better than cutting it mid-message.
      keep.add(index)
      budget -= cost
    } else {
      break
    }
  }

  const rendered: string[] = []
  let pendingTruncation = false
  entries.forEach((entry, index) => {
    if (keep.has(index)) {
      if (pendingTruncation) {
        rendered.push(HANDOFF_TRUNCATED)
        pendingTruncation = false
      }
      rendered.push(entry.text)
    } else if (!entry.excluded) {
      pendingTruncation = true
    }
  })
  if (!rendered.length) return ""
  return `${HANDOFF_HEADER}\n\n${rendered.join("\n\n")}`
}

export function buildSystemAppend(input: {
  system: Array<{ type: "text"; text: string }>
  skills: SkillInfo[]
  tools: OpenCodeToolSpec[]
  bridgeSkills: boolean
  bridgeTools: boolean
  extra?: string
}): string {
  const sections: string[] = []
  const system = input.system.map((part) => part.text).filter(Boolean).join("\n\n")
  if (system) sections.push(system.slice(0, 90_000))

  sections.push(
    [
      "# OpenCode runtime",
      "You are running as an OpenCode provider through Google's official Antigravity ACP server.",
      input.bridgeTools
        ? "Use the MCP tools prefixed `oc_` when you need OpenCode/plugin tools. Native shell and file tools remain available."
        : "The OpenCode tool bridge is disabled. Native shell and file tools remain available.",
      "Respect permission decisions. Do not claim a tool ran unless its result confirms completion.",
      "If an `oc_` tool is unknown or unavailable, report that error instead of debugging the integration with native shell tools.",
    ].join("\n"),
  )

  if (!input.bridgeSkills) {
    sections.push("# OpenCode skills\nThe OpenCode skill bridge is disabled.")
  } else if (input.skills.length) {
    const catalog = input.skills
      .map((skill) => `- ${skill.id}: ${skill.name}${skill.description ? ` — ${skill.description}` : ""}`)
      .join("\n")
    sections.push(
      [
        "# OpenCode skills",
        "When a skill is relevant, call the `skill` MCP tool with its exact id before following it. `skills_list` is also available.",
        catalog.slice(0, 20_000),
      ].join("\n"),
    )
  } else {
    sections.push("# OpenCode skills\nNo OpenCode skills are currently installed.")
  }

  if (input.bridgeTools && input.tools.length) {
    const names = input.tools.map((tool) => `oc_${tool.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`)
    sections.push(
      [
        "# OpenCode and plugin tools",
        "The following tools are exposed through MCP with the `oc_` prefix:",
        names.join(", "),
        "Call them by their MCP name and provide the JSON arguments described by tools/list.",
      ].join("\n").slice(0, 20_000),
    )
  }

  if (input.extra?.trim()) sections.push(input.extra.trim().slice(0, 20_000))
  return sections.join("\n\n").slice(0, 140_000)
}

export function titleSource(prompt: string): string {
  const framed = /<(message|conversation)>([\s\S]*?)<\/\1>/.exec(prompt)
  if (!framed) return prompt
  if (framed[1] === "message") return framed[2]
  const lines = framed[2]
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    const users = lines.filter((line) => /^user:/i.test(line))
  if (users.length) return users[users.length - 1].replace(/^User:\s*/i, "")
  const original = lines.findIndex((line) => /^Original request:/i.test(line))
  if (original >= 0) {
    const after = lines.slice(original + 1).find((line) => !/^(?:Recent conversation|Current title|Reply with)/i.test(line))
    return after || lines[original].replace(/^Original request:\s*/i, "")
  }
  return lines.find((line) => !/^(?:Original request|Recent conversation|Current title|Reply with|Assistant):/i.test(line)) || ""
}

export function titleFromMessages(messages: LanguageModelV3Prompt, existing?: string): string | undefined {
  if (existing) return undefined
  return deriveTitle(messages)
}

export function deriveTitle(prompt: LanguageModelV3Prompt): string {
  for (const message of prompt) {
    if (message.role !== "user") continue
    const text = titleSource(messageText(message)).replace(/\s+/g, " ").trim()
    if (!text) continue
    return text.length > 64 ? `${text.slice(0, 61)}...` : text
  }
  return "Google ACP session"
}
