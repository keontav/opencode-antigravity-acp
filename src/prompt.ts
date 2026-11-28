import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { SkillInfo, OpenCodeToolSpec } from "./mcp"

export interface AcpPromptContent {
  text: string
  blocks: Array<{ type: "text"; text: string } | { type: "image" | "audio"; data: string; mimeType: string }>
}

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

function fileBlock(part: any): { type: "image" | "audio"; data: string; mimeType: string } | undefined {
  const mediaType = String(part.mediaType || "")
  if (!mediaType.startsWith("image/") && !mediaType.startsWith("audio/")) return undefined
  let data: string
  if (part.data instanceof Uint8Array) {
    data = Buffer.from(part.data).toString("base64")
  } else if (typeof part.data === "string") {
    const comma = part.data.indexOf(",")
    data = part.data.startsWith("data:") && comma >= 0 ? part.data.slice(comma + 1) : part.data
  } else {
    return undefined
  }
  return { type: mediaType.startsWith("audio/") ? "audio" : "image", data, mimeType: mediaType }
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
      const file = fileBlock(part)
      if (file) {
        blocks.push(file)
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

export function deriveTitle(prompt: LanguageModelV3Prompt): string {
  for (const message of prompt) {
    if (message.role !== "user") continue
    const text = messageText(message).replace(/\s+/g, " ").trim()
    if (!text) continue
    return text.length > 64 ? `${text.slice(0, 61)}...` : text
  }
  return "Google ACP session"
}
