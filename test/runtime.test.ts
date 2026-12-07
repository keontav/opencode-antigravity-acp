import { describe, expect, it } from "bun:test"
import { AntigravityRuntime, openCodeToolCall, sanitizeAcpToolHistory } from "../src/runtime"

function runtimeWith(client: unknown): AntigravityRuntime {
  return new AntigravityRuntime({ location: { directory: "/tmp" } } as any, client as any, {
    bridgeSkills: false,
    bridgeTools: false,
    autoApprove: false,
    configuredMcpServers: [],
  })
}

const state = {
  key: "session",
  openCodeSessionId: "session",
  acpSessionId: "acp",
  canSetModel: true,
  modelConfigId: "model",
  thoughtConfigId: "thought_level",
  ephemeral: false,
  turns: 0,
}

describe("ACP tool call rendering", () => {
  it("renders view_file as a native read", () => {
    expect(openCodeToolCall({
      title: "Running view_file",
      kind: "read",
      rawInput: { file_path: "/tmp/a.ts", start_line: 10, end_line: 20 },
    })).toEqual({ name: "read", input: { path: "/tmp/a.ts", offset: 10, limit: 11 } })
  })

  it("renders run_command as a native shell", () => {
    expect(openCodeToolCall({
      title: "find src -maxdepth 3 -type f",
      kind: "execute",
      rawInput: { CommandLine: "find src -maxdepth 3 -type f", Cwd: "/tmp/project" },
    })).toEqual({ name: "shell", input: { command: "find src -maxdepth 3 -type f", workdir: "/tmp/project" } })
  })

  it("does not put a command title in the fallback tool name", () => {
    expect(openCodeToolCall({
      title: "find src -maxdepth 3 -type f",
      kind: "execute",
      rawInput: {},
    })).toEqual({ name: "acp_run_command", input: {} })
  })

  it("renders search_directory as a native grep", () => {
    expect(openCodeToolCall({
      title: "Running search_directory",
      kind: "search",
      rawInput: { SearchDirectory: "/tmp", Query: "needle", IsRegex: false },
    })).toEqual({ name: "grep", input: { pattern: "needle", path: "/tmp", literal: true } })
  })

  it("recognizes common title verbs", () => {
    expect(openCodeToolCall({
      title: "Reading view_file",
      kind: "other",
      rawInput: { file_path: "/tmp/a.ts" },
    })).toEqual({ name: "read", input: { path: "/tmp/a.ts" } })
    expect(openCodeToolCall({
      title: "Fetching read_url_content",
      kind: "other",
      rawInput: { Url: "https://example.com" },
    })).toEqual({ name: "webfetch", input: { url: "https://example.com", format: "markdown" } })
  })

  it("uses MCP tool metadata and keeps bridged OpenCode names", () => {
    expect(openCodeToolCall({
      title: "Load caveman skill",
      kind: "other",
      rawInput: { arguments: { id: "caveman" }, id: "caveman" },
      mcp: { server: "opencode-acp", tool: "skill" },
    })).toEqual({ name: "skill", input: { id: "caveman" } })
    expect(openCodeToolCall({
      title: "Loading oc_read",
      kind: "other",
      rawInput: { arguments: { path: "/tmp/a.ts" }, path: "/tmp/a.ts" },
      mcp: { server: "opencode-acp", tool: "oc_read" },
    })).toEqual({ name: "oc_read", input: { path: "/tmp/a.ts" } })
    expect(openCodeToolCall({
      title: "Load all skills",
      kind: "other",
      rawInput: { arguments: {} },
      mcp: { server: "opencode-acp", tool: "skills_list" },
    })).toEqual({ name: "skills_list", input: {} })
  })

  it("emits native tool parts from ACP updates", () => {
    const parts: any[] = []
    const runtime = runtimeWith({})
    const io = {
      closeText: () => {},
      closeReasoning: () => {},
      startText: () => "text",
      startReasoning: () => "reasoning",
      setUsage: () => {},
    }
    ;(runtime as any).handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "Running view_file",
      kind: "read",
      status: "in_progress",
      rawInput: { file_path: "/tmp/a.ts" },
    }, (part: unknown) => parts.push(part), new Map(), io)

    const call = parts.find((part) => part.type === "tool-call")
    expect(call?.toolName).toBe("read")
    expect(JSON.parse(call?.input)).toEqual({ path: "/tmp/a.ts" })
  })

  it("emits MCP skill calls with their real name, arguments, and output", () => {
    const parts: any[] = []
    const tools = new Map()
    const closed: string[] = []
    const runtime = runtimeWith({})
    const io = {
      closeText: () => closed.push("text"),
      closeReasoning: () => closed.push("reasoning"),
      startText: () => "text",
      startReasoning: () => "reasoning",
      setUsage: () => {},
    }
    const emit = (part: unknown) => parts.push(part)

    ;(runtime as any).handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call-skill",
      title: "Load caveman skill",
      kind: "other",
      status: "pending",
      rawInput: { arguments: { id: "caveman" }, id: "caveman" },
      _meta: { mcp: { server: "opencode-acp", tool: "skill" } },
    }, emit, tools, io)
    ;(runtime as any).handleUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-skill",
      status: "completed",
      rawOutput: "Caveman skill instructions",
      content: [{ type: "content", content: { type: "text", text: "Caveman skill instructions" } }],
    }, emit, tools, io)

    const call = parts.find((part) => part.type === "tool-call")
    expect(call?.toolName).toBe("skill")
    expect(JSON.parse(call?.input)).toEqual({ id: "caveman" })
    const result = parts.find((part) => part.type === "tool-result")
    expect(result?.result).toBe("Caveman skill instructions")
    expect(result?.isError).toBe(false)
    expect(closed.slice(0, 2)).toEqual(["text", "reasoning"])
  })

  it("treats cancelled tool calls as terminal errors", () => {
    const parts: any[] = []
    const tools = new Map()
    const runtime = runtimeWith({})
    const io = {
      closeText: () => {},
      closeReasoning: () => {},
      startText: () => "text",
      startReasoning: () => "reasoning",
      setUsage: () => {},
    }
    const emit = (part: unknown) => parts.push(part)

    ;(runtime as any).handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call-cancel",
      title: "Running view_file",
      kind: "read",
      status: "in_progress",
      rawInput: { file_path: "/tmp/a.ts" },
    }, emit, tools, io)
    ;(runtime as any).handleUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-cancel",
      status: "cancelled",
    }, emit, tools, io)

    const result = parts.find((part) => part.type === "tool-result")
    expect(typeof result?.result).toBe("string")
    expect(result?.isError).toBe(true)
  })

  it("starts a new text block after a tool call", () => {
    const parts: any[] = []
    const tools = new Map()
    const runtime = runtimeWith({})
    let textId: string | undefined
    let reasoningId: string | undefined
    let counter = 0
    const io = {
      closeText: () => {
        if (textId) parts.push({ type: "text-end", id: textId })
        textId = undefined
      },
      closeReasoning: () => {
        if (reasoningId) parts.push({ type: "reasoning-end", id: reasoningId })
        reasoningId = undefined
      },
      startText: () => {
        if (!textId) {
          textId = `text_${++counter}`
          parts.push({ type: "text-start", id: textId })
        }
        return textId
      },
      startReasoning: () => {
        if (!reasoningId) {
          reasoningId = `reasoning_${++counter}`
          parts.push({ type: "reasoning-start", id: reasoningId })
        }
        return reasoningId
      },
      setUsage: () => {},
    }
    const emit = (part: unknown) => parts.push(part)

    ;(runtime as any).handleUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "before" },
    }, emit, tools, io)
    ;(runtime as any).handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "Running view_file",
      kind: "read",
      status: "in_progress",
      rawInput: { file_path: "/tmp/a.ts" },
    }, emit, tools, io)
    ;(runtime as any).handleUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "after" },
    }, emit, tools, io)

    expect(parts.filter((part) => part.type === "text-start").map((part) => part.id)).toEqual(["text_1", "text_2"])
    expect(parts.filter((part) => part.type === "text-delta").map((part) => part.id)).toEqual(["text_1", "text_2"])
  })
})

describe("ACP model application", () => {
  it("uses set_model when the server accepts the full model id", async () => {
    const calls: string[] = []
    const runtime = runtimeWith({
      setModel: async (_sessionId: string, modelId: string) => { calls.push(`model:${modelId}`) },
      setConfigOption: async (_sessionId: string, configId: string, value: string) => { calls.push(`config:${configId}:${value}`) },
    })
    await (runtime as any).applyModel("acp", "gemini-4-hydrogen-xhigh", state)
    expect(calls).toEqual(["model:gemini-4-hydrogen-xhigh"])
  })

  it("falls back to the session config ids when set_model rejects the model", async () => {
    const calls: string[] = []
    const runtime = runtimeWith({
      setModel: async () => { throw new Error("Unknown model ID: gemini-4-hydrogen-xhigh (ACP code -32602)") },
      setConfigOption: async (_sessionId: string, configId: string, value: string) => { calls.push(`${configId}:${value}`) },
    })
    await (runtime as any).applyModel("acp", "gemini-4-hydrogen-xhigh", state)
    expect(calls).toEqual(["model:gemini-4-hydrogen", "thought_level:xhigh"])
  })
})

describe("ACP mode changes", () => {
  it("recreates the ACP session when the OpenCode agent changes", async () => {
    const calls: string[] = []
    let created = 0
    const client = {
      isClosed: false,
      newSession: async () => ({ sessionId: `acp-${++created}`, configOptions: [{ id: "model" }] }),
      closeSession: async (sessionId: string) => { calls.push(`close:${sessionId}`) },
      setModel: async () => {},
      setConfigOption: async () => {},
    }
    const runtime = runtimeWith(client)
    ;(runtime as any).contexts.set("session", { system: [], tools: [], agent: "plan" })
    const first = await (runtime as any).ensureSession({
      sessionId: "session", kind: "primary", modelId: "model", agent: "plan", prompt: [],
    })
    expect(first.fresh).toBe(true)
    const second = await (runtime as any).ensureSession({
      sessionId: "session", kind: "primary", modelId: "model", agent: "build", prompt: [],
    })
    expect(second.fresh).toBe(true)
    expect(created).toBe(2)
    expect(calls).toContain("close:acp-1")
  })

  it("keeps the ACP session when the agent is unchanged", async () => {
    let created = 0
    const client = {
      isClosed: false,
      newSession: async () => ({ sessionId: `acp-${++created}`, configOptions: [{ id: "model" }] }),
      closeSession: async () => {},
      setModel: async () => {},
      setConfigOption: async () => {},
    }
    const runtime = runtimeWith(client)
    ;(runtime as any).contexts.set("session", { system: [], tools: [], agent: "build" })
    await (runtime as any).ensureSession({ sessionId: "session", kind: "primary", modelId: "model", agent: "build", prompt: [] })
    const again = await (runtime as any).ensureSession({ sessionId: "session", kind: "primary", modelId: "model", agent: "build", prompt: [] })
    expect(again.fresh).toBe(false)
    expect(created).toBe(1)
  })
})

describe("cross-provider history replay", () => {
  it("rewrites only ACP-origin tool parts", () => {
    const messages: any[] = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "checking" },
          { type: "tool-call", id: "1", name: "read", providerExecuted: true, input: { path: "/a" } },
          { type: "tool-result", id: "1", name: "read", providerExecuted: true, result: { type: "text", value: "ok" } },
          { type: "tool-call", id: "2", name: "read", providerExecuted: true, providerMetadata: { "google-acp": { acp: true } }, input: { path: "/b" } },
          { type: "tool-result", id: "2", name: "read", providerExecuted: true, providerMetadata: { "google-acp": { acp: true } }, result: { type: "text", value: "bee" } },
          { type: "tool-call", id: "3", name: "acp_legacy", providerExecuted: true, input: {} },
          { type: "tool-call", id: "4", name: "local_tool", providerExecuted: false, input: {} },
          { type: "tool-call", id: "5", name: "native_tool", providerExecuted: true, native: { acp: true }, input: {} },
        ],
      },
    ]
    sanitizeAcpToolHistory(messages)
    const content = messages[1].content
    expect(content[0]).toEqual({ type: "text", text: "checking" })
    expect(content[1]).toEqual({ type: "tool-call", id: "1", name: "read", providerExecuted: true, input: { path: "/a" } })
    expect(content[2]).toEqual({ type: "tool-result", id: "1", name: "read", providerExecuted: true, result: { type: "text", value: "ok" } })
    expect(content[3]).toEqual({ type: "text", text: '[Antigravity tool call read: {"path":"/b"}]' })
    expect(content[4]).toEqual({ type: "text", text: "[Antigravity tool read result: bee]" })
    expect(content[5]).toEqual({ type: "text", text: '[Antigravity tool call acp_legacy: {}]' })
    expect(content[6]).toEqual({ type: "tool-call", id: "4", name: "local_tool", providerExecuted: false, input: {} })
    expect(content[7]).toEqual({ type: "text", text: '[Antigravity tool call native_tool: {}]' })
    expect(messages[0].content).toEqual([{ type: "text", text: "hi" }])
  })

  it("normalizes compaction, effort, and ACP media parts", () => {
    const messages: any[] = [
      {
        role: "user",
        content: [
          { type: "compaction", provider: "google-acp", text: "Summary of earlier work." },
          { type: "text", text: "after" },
          { type: "effort", effort: "high" },
          { type: "media", media: { source: { type: "ref", provider: "google-acp", id: "img-1", mediaType: "image/png" } } },
          { type: "media", media: { source: { type: "ref", provider: "openai", id: "img-2" } } },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "compaction", provider: "google-acp", encrypted: "opaque" }],
      },
    ]
    sanitizeAcpToolHistory(messages)
    expect(messages[0].content).toEqual([
      { type: "text", text: "Summary of earlier work." },
      { type: "text", text: "after" },
      { type: "text", text: "[Antigravity media reference: img-1]" },
      { type: "media", media: { source: { type: "ref", provider: "openai", id: "img-2" } } },
    ])
    expect(messages[1].content).toEqual([{ type: "text", text: "[Antigravity context compaction summary unavailable]" }])
  })

  it("keeps compaction parts that belong to the target provider", () => {
    const messages: any[] = [
      { role: "assistant", content: [{ type: "compaction", provider: "anthropic", text: "keep me" }] },
      { role: "assistant", content: [{ type: "compaction", provider: "google-acp", text: "rewrite me" }] },
    ]
    sanitizeAcpToolHistory(messages, "anthropic")
    expect(messages[0].content).toEqual([{ type: "compaction", provider: "anthropic", text: "keep me" }])
    expect(messages[1].content).toEqual([{ type: "text", text: "rewrite me" }])
  })
})
