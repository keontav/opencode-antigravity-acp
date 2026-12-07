import { randomBytes } from "node:crypto"
import http from "node:http"

export interface SkillInfo {
  id: string
  name: string
  description?: string
  path?: string
  content?: string
}

export interface OpenCodeToolSpec {
  id: string
  name: string
  description: string
  input?: unknown
}

export interface OpenCodeToolResult {
  output?: unknown
  content?: string | ReadonlyArray<{ type: string; text?: string; uri?: string; mime?: string; name?: string }>
  metadata?: Record<string, unknown>
}

export interface McpBridgeOptions {
  getSkills: () => Promise<SkillInfo[]>
  getTools: (sessionId: string) => OpenCodeToolSpec[] | Promise<OpenCodeToolSpec[]>
  executeTool: (sessionId: string, toolName: string, input: unknown, signal: AbortSignal) => Promise<OpenCodeToolResult>
  skills?: boolean
  tools?: boolean
  debug?: boolean
}

function mcpError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } }
}

function toolName(name: string): string {
  return `oc_${name.replace(/[^a-zA-Z0-9_-]/g, "_")}`
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text", text }], isError }
}

function toolResultText(result: OpenCodeToolResult): string {
  const parts: string[] = []
  if (typeof result.content === "string") {
    parts.push(result.content)
  } else if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item.type === "text" && typeof item.text === "string") parts.push(item.text)
      else if (item.type === "file") parts.push(`[file: ${item.uri || item.name || "attachment"}]`)
      else parts.push(JSON.stringify(item))
    }
  }
  if (result.output !== undefined) {
    const output = typeof result.output === "string" ? result.output : JSON.stringify(result.output)
    if (output && output !== parts.join("\n")) parts.push(output)
  }
  return parts.join("\n") || "(tool completed with no textual output)"
}

export class OpenCodeMcpBridge {
  readonly token = randomBytes(24).toString("hex")
  private server?: http.Server
  private readonly options: McpBridgeOptions

  constructor(options: McpBridgeOptions) {
    this.options = options
  }

  async start(): Promise<void> {
    if (this.server) return
    this.server = http.createServer((request, response) => void this.handle(request, response))
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject)
      this.server!.listen(0, "127.0.0.1", () => {
        this.server!.removeListener("error", reject)
        resolve()
      })
    })
  }

  get baseUrl(): string {
    if (!this.server) throw new Error("MCP bridge is not running")
    const address = this.server.address()
    if (!address || typeof address === "string") throw new Error("MCP bridge has no TCP address")
    return `http://127.0.0.1:${address.port}`
  }

  urlForSession(sessionId: string): string {
    return `${this.baseUrl}/mcp/${encodeURIComponent(sessionId)}`
  }

  authHeaders(): Array<{ name: string; value: string }> {
    return [{ name: "Authorization", value: `Bearer ${this.token}` }]
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (!server) return
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = request.url || ""
    if (request.method === "GET") {
      response.writeHead(405, { "Content-Type": "application/json" })
      response.end("{}")
      return
    }
    if (request.method === "DELETE") {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end("{}")
      return
    }
    if (request.method !== "POST" || !url.startsWith("/mcp")) {
      response.writeHead(404, { "Content-Type": "application/json" })
      response.end("{}")
      return
    }
    if (request.headers.origin) {
      try {
        const origin = new URL(request.headers.origin)
        if (origin.hostname !== "127.0.0.1" && origin.hostname !== "localhost") throw new Error("Invalid origin")
      } catch {
        response.writeHead(403, { "Content-Type": "application/json" })
        response.end(JSON.stringify(mcpError(null, -32001, "Invalid origin")))
        return
      }
    }
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      response.writeHead(401, { "Content-Type": "application/json" })
      response.end(JSON.stringify(mcpError(null, -32001, "Unauthorized")))
      return
    }

    const match = /^\/mcp(?:\/([^?]+))?/.exec(url)
    let sessionId = ""
    try {
      sessionId = match?.[1] ? decodeURIComponent(match[1]) : ""
    } catch {
      response.writeHead(400, { "Content-Type": "application/json" })
      response.end(JSON.stringify(mcpError(null, -32600, "Invalid session path")))
      return
    }
    let raw = ""
    try {
      request.setEncoding("utf8")
      for await (const chunk of request) {
        raw += chunk
        if (raw.length > 12_000_000) {
          response.writeHead(413, { "Content-Type": "application/json" })
          response.end(JSON.stringify(mcpError(null, -32600, "Request too large")))
          return
        }
      }
    } catch (error) {
      response.writeHead(400, { "Content-Type": "application/json" })
      response.end(JSON.stringify(mcpError(null, -32600, String(error))))
      return
    }

    let message: any
    try {
      message = JSON.parse(raw)
    } catch {
      response.writeHead(400, { "Content-Type": "application/json" })
      response.end(JSON.stringify(mcpError(null, -32700, "Parse error")))
      return
    }

    if (message.id === undefined || message.id === null) {
      response.writeHead(202)
      response.end()
      return
    }

    let result: unknown
    try {
      switch (message.method) {
        case "initialize": {
          const requested = String(message.params?.protocolVersion || "")
          const supported = ["2025-11-25", "2025-06-18", "2025-03-26"]
          result = {
            protocolVersion: supported.includes(requested) ? requested : "2025-11-25",
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "opencode-google", title: "OpenCode Tools", version: "0.1.0" },
          }
          break
        }
        case "server/discover":
        case "ping":
          result = {}
          break
        case "tools/list":
          result = { tools: await this.tools(sessionId) }
          break
        case "tools/call":
          result = await this.callTool(sessionId, message.params || {}, request)
          break
        default:
          response.writeHead(200, { "Content-Type": "application/json" })
          response.end(JSON.stringify(mcpError(message.id, -32601, `Unsupported method: ${message.method}`)))
          return
      }
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      if (this.options.debug) console.error("[antigravity-acp] MCP error:", text)
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: textResult(text, true) }))
    }
  }

  private async tools(sessionId: string): Promise<Array<Record<string, unknown>>> {
    const tools: Array<Record<string, unknown>> = []
    if (this.options.skills !== false) {
      tools.push(
        {
          name: "skill",
          description: "Load an OpenCode skill by id. Returns the full skill instructions. Use this before applying a skill.",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string", description: "Exact skill id from the system prompt" } },
            required: ["id"],
            additionalProperties: false,
          },
        },
        {
          name: "skills_list",
          description: "List OpenCode skills with their ids, names, and descriptions.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
      )
    }
    if (this.options.tools !== false) {
      for (const tool of await this.options.getTools(sessionId)) {
        const name = toolName(tool.id)
        if (tool.id === "skill" || tool.id === "skills_list") continue
        tools.push({
          name,
          description: `OpenCode tool ${tool.id}: ${tool.description}`,
          inputSchema: tool.input && typeof tool.input === "object" ? tool.input : { type: "object" },
        })
      }
    }
    return tools
  }

  private async callTool(sessionId: string, params: any, request: http.IncomingMessage): Promise<unknown> {
    const name = String(params.name || "")
    const input = params.arguments ?? {}
    if (name === "skill") {
      if (this.options.skills === false) return textResult("OpenCode skills are disabled.", true)
      const id = String((input as any)?.id || "")
      const skills = await this.options.getSkills()
      const skill = skills.find((item) => item.id === id)
      if (!skill) {
        return textResult(`Skill not found: ${id}. Available ids: ${skills.map((item) => item.id).join(", ") || "(none)"}`, true)
      }
      return textResult(skill.content || `Skill ${id} has no content.`)
    }
    if (name === "skills_list") {
      if (this.options.skills === false) return textResult("OpenCode skills are disabled.", true)
      const skills = await this.options.getSkills()
      return textResult(
        skills
          .map((skill) => `- ${skill.id}: ${skill.name}${skill.description ? ` — ${skill.description}` : ""}`)
          .join("\n") || "(no skills installed)",
      )
    }
    if (name.startsWith("oc_")) {
      if (this.options.tools === false) return textResult("OpenCode tool bridging is disabled.", true)
      const requested = name.slice(3)
      const tool = (await this.options.getTools(sessionId)).find((item) => item.id === requested || toolName(item.id) === name)
      if (!tool) return textResult(`Unknown OpenCode tool: ${name}`, true)
      const controller = new AbortController()
      request.once("aborted", () => controller.abort())
      const result = await this.options.executeTool(sessionId, tool.name, input, controller.signal)
      return textResult(toolResultText(result))
    }
    return textResult(`Unknown tool: ${name}`, true)
  }
}
