import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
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

const ATTACHMENT_DIR = join(tmpdir(), "opencode-antigravity-attachments")

function partText(part: any): string {
  if (!part) return ""
  if (part.type === "text" && typeof part.text === "string") return part.text
  if (part.type === "reasoning" && typeof part.text === "string") return part.text
  if (part.type === "file") return `[attachment: ${part.filename || part.mediaType || "file"}]`
  if (part.type === "tool-call") return `[tool call ${part.toolName}: ${safeStringify(part.input)}]`
  if (part.type === "tool-result") return `[tool result ${part.toolName}: ${safeStringify(part.output)}]`
  if (part.type === "tool-approval-response") return `[tool approval: ${part.approved ? "approved" : "denied"}]`
  return safeStringify(part)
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

// shortcut: attachment temp files are not cleaned up; add disposal cleanup if this grows.
function writeAttachment(bytes: Uint8Array, filename: string): string {
  const safeName = basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_") || "attachment"
  const hash = createHash("sha256").update(bytes).update(safeName).digest("hex").slice(0, 16)
  const path = join(ATTACHMENT_DIR, `${hash}-${safeName}`)
  mkdirSync(ATTACHMENT_DIR, { recursive: true })
  if (!existsSync(path)) writeFileSync(path, bytes)
  return path
}

function fileBlock(part: any): AcpPromptBlock | undefined {
  if (part.type !== "file") return undefined
  const mediaType = String(part.mediaType || "")
  const filename = String(part.filename || "attachment")
  const data = attachmentData(part.data)

  if (data?.kind === "url") {
    return { type: "resource_link", uri: data.url.href, name: filename, mimeType: mediaType || undefined }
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

  if (data?.kind !== "bytes") return undefined
  return { type: "resource_link", uri: pathToFileURL(writeAttachment(data.bytes, filename)).href, name: filename, mimeType: mediaType || undefined }
}

export function latestUserContent(prompt: LanguageModelV3Prompt): AcpPromptContent {
  let index = -1
  for (let i = prompt.length - 1; i >= 0; i--) {
    if (prompt[i].role === "user") {
      index = i
      break
    }
  }
  if (index < 0) {
    const text = prompt.map(messageText).filter(Boolean).join("\n\n") || "Continue."
    return { text, blocks: [{ type: "text", text }] }
  }

  const message = prompt[index] as any
  const blocks: AcpPromptContent["blocks"] = []
  const textParts: string[] = []
  for (const part of message.content || []) {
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
  if (!blocks.length) blocks.push({ type: "text", text: "Continue." })
  return { text: textParts.join("\n\n"), blocks }
}

export function conversationHandoff(prompt: LanguageModelV3Prompt, limit = 32_000): string {
  let lastUser = -1
  for (let i = prompt.length - 1; i >= 0; i--) {
    if (prompt[i].role === "user") {
      lastUser = i
      break
    }
  }
  const lines: string[] = []
  for (let i = 0; i < prompt.length; i++) {
    if (i === lastUser || prompt[i].role === "system") continue
    const text = messageText(prompt[i]).trim()
    if (!text) continue
    lines.push(`${prompt[i].role === "assistant" ? "Assistant" : prompt[i].role === "tool" ? "Tool" : "User"}: ${text}`)
  }
  const handoff = lines.join("\n\n")
  if (handoff.length <= limit) return handoff
  return `[Earlier conversation truncated]\n\n${handoff.slice(-limit)}`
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
  const user = lines.find((line) => /^user:/i.test(line))
  return user ? user.replace(/^User:\s*/i, "") : lines[0] || ""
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
