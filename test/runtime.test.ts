import { describe, expect, it } from "bun:test"
import { AntigravityRuntime, convertUsage, finishReason, openCodeToolCall, sanitizeAcpToolHistory } from "../src/runtime"

function runtimeWith(client: unknown, ctx: Record<string, unknown> = {}): AntigravityRuntime {
  return new AntigravityRuntime({ location: { directory: "/tmp" }, ...ctx } as any, client as any, {
    bridgeSkills: false,
    bridgeTools: false,
    autoApprove: false,
    configuredMcpServers: [],
  })
}

function storageStub(entries: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(entries))
  return {
    data,
    storage: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => { data.set(key, value) },
      remove: async (key: string) => { data.delete(key) },
    },
  }
}

async function turn(runtime: AntigravityRuntime, prompt: any[], parts: any[] = []): Promise<void> {
  await (runtime as any).runStream(
    (part: unknown) => parts.push(part),
    () => {},
    "model",
    { prompt },
    "session",
    "primary",
    "build",
    new AbortController().signal,
    { cancelled: false, closed: false },
  )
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

describe("ACP usage conversion", () => {
  it("reconstructs gross input for the ACP 1.5 shape", () => {
    const usage = convertUsage({
      inputTokens: 200,
      outputTokens: 150,
      thoughtTokens: 50,
      cachedReadTokens: 800,
      cachedWriteTokens: 100,
      totalTokens: 1250,
    })
    expect(usage.inputTokens).toEqual({ total: 1100, noCache: 200, cacheRead: 800, cacheWrite: 100 })
    expect(usage.outputTokens).toEqual({ total: 150, text: 100, reasoning: 50 })
  })

  it("keeps the subtractive handling for the ACP 1.4 shape", () => {
    const usage = convertUsage({
      inputTokens: 1000,
      outputTokens: 150,
      thoughtTokens: 50,
      cachedReadTokens: 800,
      totalTokens: 1050,
    })
    expect(usage.inputTokens).toEqual({ total: 1000, noCache: 200, cacheRead: 800, cacheWrite: undefined })
  })

  it("falls back to the usage_update reading when turn usage is missing", () => {
    const usage = convertUsage(undefined, { used: 1234, size: 2_000_000 })
    expect(usage.inputTokens).toEqual({ total: 1234, noCache: 1234, cacheRead: undefined, cacheWrite: undefined })
    expect(usage.raw).toEqual({ used: 1234, size: 2_000_000 })
  })
})

describe("ACP stop reasons", () => {
  it("maps max_tokens to length unless the context window is exhausted", () => {
    expect(finishReason("max_tokens")).toEqual({ reason: { unified: "length", raw: "max_tokens" } })
    const full = finishReason("max_tokens", { used: 990_000, size: 1_000_000 })
    expect(full.reason.unified).toBe("error")
    expect(full.error).toContain("context window is exhausted")
  })

  it("does not turn max_turn_requests into length", () => {
    expect(finishReason("max_turn_requests")).toEqual({ reason: { unified: "stop", raw: "max_turn_requests" } })
  })

  it("turns refusal into a quota error", () => {
    const refusal = finishReason("refusal")
    expect(refusal.reason.unified).toBe("error")
    expect(refusal.error?.toLowerCase()).toContain("quota")
  })

  it("treats unknown reasons as a normal stop", () => {
    expect(finishReason("something_else")).toEqual({ reason: { unified: "stop", raw: "something_else" } })
  })
})

function fakeClient(overrides: Record<string, unknown> = {}) {
  return {
    isClosed: false,
    newSession: async () => ({ sessionId: "acp", configOptions: [{ id: "model" }] }),
    closeSession: async () => {},
    setModel: async () => {},
    setConfigOption: async () => {},
    subscribe: () => () => {},
    prompt: async () => ({ stopReason: "end_turn" }),
    ...overrides,
  }
}

async function runTurn(client: Record<string, unknown>, parts: any[]): Promise<void> {
  const runtime = runtimeWith(client)
  ;(runtime as any).contexts.set("session", { system: [], tools: [], agent: "build" })
  await (runtime as any).runStream(
    (part: unknown) => parts.push(part),
    () => {},
    "model",
    { prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
    "session",
    "primary",
    "build",
    new AbortController().signal,
    { cancelled: false, closed: false },
  )
}

describe("ACP upstream error notices", () => {
  it("suppresses execution error chunks and records them", () => {
    const parts: any[] = []
    const notices: string[] = []
    const runtime = runtimeWith({})
    ;(runtime as any).handleUpdate(
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Agent execution error: backend blew up" } },
      (part: unknown) => parts.push(part),
      new Map(),
      {
        closeText: () => {},
        closeReasoning: () => {},
        startText: () => "text",
        startReasoning: () => "reasoning",
        setUsage: () => {},
        noteError: (text: string) => notices.push(text),
      },
    )
    expect(parts).toEqual([])
    expect(notices).toEqual(["Agent execution error: backend blew up"])
  })

  it("recognizes backend API errors and truncates long notices", () => {
    const notices: string[] = []
    const runtime = runtimeWith({})
    ;(runtime as any).handleUpdate(
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Error 429, Message: ${"x".repeat(4_000)}, Status: RESOURCE_EXHAUSTED` },
      },
      () => {},
      new Map(),
      {
        closeText: () => {},
        closeReasoning: () => {},
        startText: () => "text",
        startReasoning: () => "reasoning",
        setUsage: () => {},
        noteError: (text: string) => notices.push(text),
      },
    )
    expect(notices).toHaveLength(1)
    expect(notices[0].length).toBeLessThanOrEqual(2_001)
  })

  it("surfaces a noticed error as an error part with a single error finish", async () => {
    const parts: any[] = []
    await runTurn(fakeClient({
      subscribe: (_sessionId: string, callback: (update: unknown) => void) => {
        callback({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Agent execution error: boom" } })
        return () => {}
      },
      prompt: async () => ({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }),
    }), parts)
    expect(parts.filter((part) => part.type === "text-delta")).toEqual([])
    const finishes = parts.filter((part) => part.type === "finish")
    expect(finishes).toHaveLength(1)
    expect(finishes[0].finishReason.unified).toBe("error")
    expect(parts.find((part) => part.type === "error")?.error.message).toBe("Agent execution error: boom")
  })

  it("returns exactly one error finish for a refusal and mentions quota", async () => {
    const parts: any[] = []
    await runTurn(fakeClient({
      prompt: async () => ({ stopReason: "refusal", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }),
    }), parts)
    const finishes = parts.filter((part) => part.type === "finish")
    expect(finishes).toHaveLength(1)
    expect(finishes[0].finishReason).toEqual({ unified: "error", raw: "refusal" })
    const error = parts.find((part) => part.type === "error")?.error
    expect(error?.message.toLowerCase()).toContain("quota")
  })

  it("adds the quota explanation when a terse usage notice accompanies a refusal", async () => {
    const parts: any[] = []
    await runTurn(fakeClient({
      subscribe: (_sessionId: string, callback: (update: unknown) => void) => {
        callback({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Usage Limit Reached" } })
        return () => {}
      },
      prompt: async () => ({ stopReason: "refusal" }),
    }), parts)
    const error = parts.find((part) => part.type === "error")?.error
    expect(error?.message.toLowerCase()).toContain("quota")
    expect(parts.filter((part) => part.type === "finish")).toHaveLength(1)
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

  it("normalizes compaction and ACP media parts, keeping effort updates", () => {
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
      { type: "effort", effort: "high" },
      { type: "text", text: "[Antigravity media reference: img-1]" },
      { type: "media", media: { source: { type: "ref", provider: "openai", id: "img-2" } } },
    ])
    expect(messages[1].content).toEqual([{ type: "text", text: "[Antigravity context compaction summary unavailable]" }])
  })

  it("leaves tool-role messages untouched", () => {
    const messages: any[] = [
      { role: "tool", content: [{ type: "tool-result", id: "1", name: "acp_legacy", providerExecuted: true, result: { type: "text", value: "ok" } }] },
    ]
    sanitizeAcpToolHistory(messages)
    expect(messages[0].content).toEqual([{ type: "tool-result", id: "1", name: "acp_legacy", providerExecuted: true, result: { type: "text", value: "ok" } }])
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

function continuationClient(response = "acp answer") {
  const prompts: any[][] = []
  const closed: string[] = []
  let created = 0
  const client = {
    isClosed: false,
    newSession: async () => ({ sessionId: `acp-${++created}`, configOptions: [{ id: "model" }] }),
    closeSession: async (sessionId: string) => { closed.push(sessionId) },
    setModel: async () => {},
    setConfigOption: async () => {},
    subscribe: (_sessionId: string, callback: (update: unknown) => void) => {
      callback({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: response } })
      return () => {}
    },
    prompt: async (_sessionId: string, blocks: any[]) => {
      prompts.push(blocks)
      return { stopReason: "end_turn" }
    },
  }
  return { client, prompts, closed, created: () => created }
}

const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] })
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })

describe("ACP prompt continuity", () => {
  it("sends only the new user messages after a matching ACP response", async () => {
    const fake = continuationClient()
    const runtime = runtimeWith(fake.client)
    ;(runtime as any).contexts.set("session", { system: [], tools: [], agent: "build" })
    await turn(runtime, [user("first request")])
    const state = (runtime as any).sessions.get("session")
    expect(state.historyLength).toBe(1)
    expect(state.responseHash).toBeTruthy()

    await turn(runtime, [user("first request"), assistant("acp answer"), user("steer")])
    expect(fake.prompts).toHaveLength(2)
    const sent = fake.prompts[1].map((block: any) => block.text).join("\n")
    expect(sent).toContain("steer")
    expect(sent).not.toContain("first request")
    expect(sent).not.toContain("Historical conversation context")
    expect(fake.created()).toBe(1)
  })

  it("recreates the ACP session and sends a handoff when a foreign assistant turn appears", async () => {
    const fake = continuationClient()
    const runtime = runtimeWith(fake.client)
    ;(runtime as any).contexts.set("session", { system: [], tools: [], agent: "build" })
    await turn(runtime, [user("first request")])

    await turn(runtime, [user("first request"), assistant("foreign answer"), user("steer")])
    expect(fake.created()).toBe(2)
    expect(fake.closed).toContain("acp-1")
    const sent = fake.prompts[1].map((block: any) => block.text).join("\n")
    expect(sent).toContain("Historical conversation context")
    expect(sent).toContain("first request")
    expect(sent).toContain("foreign answer")
    expect(sent).toContain("steer")
  })

  it("recreates when the prompt prefix was edited", async () => {
    const fake = continuationClient()
    const runtime = runtimeWith(fake.client)
    ;(runtime as any).contexts.set("session", { system: [], tools: [], agent: "build" })
    await turn(runtime, [user("first request")])

    await turn(runtime, [user("edited request"), assistant("acp answer"), user("steer")])
    expect(fake.created()).toBe(2)
  })
})

describe("ACP session persistence", () => {
  it("prefers resuming a persisted session and does not create a new one", async () => {
    const { storage } = storageStub({
      "antigravity-acp.session.session": { acpSessionId: "acp-old", modelId: "model", agent: "build", cwd: "/old" },
    })
    const resumes: any[] = []
    let created = 0
    const client = {
      isClosed: false,
      newSession: async () => { created++; return { sessionId: `acp-${created}`, configOptions: [{ id: "model" }] } },
      resumeSession: async (params: any) => {
        resumes.push(params)
        return { sessionId: params.sessionId, configOptions: [{ id: "model" }], models: { currentModelId: "model" } }
      },
      closeSession: async () => {},
      setModel: async () => {},
      setConfigOption: async () => {},
    }
    const runtime = runtimeWith(client, { storage })
    ;(runtime as any).contexts.set("session", { system: [], tools: [], agent: "build" })
    const prepared = await (runtime as any).ensureSession({
      sessionId: "session", kind: "primary", modelId: "model", agent: "build", prompt: [user("next")],
    })
    expect(prepared.fresh).toBe(false)
    expect(resumes).toHaveLength(1)
    expect(resumes[0].sessionId).toBe("acp-old")
    expect(resumes[0].cwd).toBe("/tmp")
    expect(created).toBe(0)
    expect(prepared.state.acpSessionId).toBe("acp-old")
  })

  it("removes the stored session when resume fails and creates one with a handoff", async () => {
    const { storage, data } = storageStub({
      "antigravity-acp.session.session": { acpSessionId: "acp-gone", modelId: "model", agent: "build", cwd: "/tmp" },
    })
    let created = 0
    const client = {
      isClosed: false,
      newSession: async () => { created++; return { sessionId: `acp-${created}`, configOptions: [{ id: "model" }] } },
      resumeSession: async () => { throw new Error("Session not found") },
      closeSession: async () => {},
      setModel: async () => {},
      setConfigOption: async () => {},
    }
    const runtime = runtimeWith(client, { storage })
    ;(runtime as any).contexts.set("session", { system: [], tools: [], agent: "build" })
    const prepared = await (runtime as any).ensureSession({
      sessionId: "session",
      kind: "primary",
      modelId: "model",
      agent: "build",
      prompt: [user("before"), assistant("old answer"), user("now")],
    })
    expect(created).toBe(1)
    expect(prepared.fresh).toBe(true)
    expect(prepared.handoff).toContain("before")
    expect(prepared.handoff).toContain("old answer")
    expect(prepared.handoff).not.toContain("now")
    expect((data.get("antigravity-acp.session.session") as any).acpSessionId).toBe("acp-1")
  })

  it("keeps the persisted session when the process disposes", async () => {
    const { storage, data } = storageStub({
      "antigravity-acp.session.session": { acpSessionId: "acp-old", cwd: "/tmp" },
    })
    const client = {
      isClosed: false,
      closeSession: async () => {},
    }
    const runtime = runtimeWith(client, { storage })
    ;(runtime as any).sessions.set("session", {
      key: "session", openCodeSessionId: "session", acpSessionId: "acp-live",
      canSetModel: true, ephemeral: false, turns: 1,
    })
    await runtime.dispose()
    expect(data.has("antigravity-acp.session.session")).toBe(true)
  })

  it("removes the persisted session when the OpenCode session is forgotten", async () => {
    const { storage, data } = storageStub({
      "antigravity-acp.session.session": { acpSessionId: "acp-old", cwd: "/tmp" },
    })
    const closed: string[] = []
    const client = {
      isClosed: false,
      newSession: async () => ({ sessionId: "acp", configOptions: [{ id: "model" }] }),
      closeSession: async (sessionId: string) => { closed.push(sessionId) },
      setModel: async () => {},
      setConfigOption: async () => {},
      subscribe: () => () => {},
      prompt: async () => ({ stopReason: "end_turn" }),
    }
    const runtime = runtimeWith(client, { storage })
    ;(runtime as any).sessions.set("session", {
      key: "session", openCodeSessionId: "session", acpSessionId: "acp-live",
      canSetModel: true, ephemeral: false, turns: 1,
    })
    await runtime.forgetSession("session")
    expect(data.has("antigravity-acp.session.session")).toBe(false)
    expect(closed).toContain("acp-live")
  })
})

describe("ACP configuration signature", () => {
  it("keeps the session across daily date changes but recreates on instruction changes", async () => {
    let created = 0
    const client = {
      isClosed: false,
      newSession: async () => ({ sessionId: `acp-${++created}`, configOptions: [{ id: "model" }] }),
      closeSession: async () => {},
      setModel: async () => {},
      setConfigOption: async () => {},
    }
    const runtime = runtimeWith(client)
    ;(runtime as any).contexts.set("session", {
      system: [{ type: "text", text: "Today's date: 2026-12-08\nDo the task." }], tools: [], agent: "build",
    })
    await (runtime as any).ensureSession({ sessionId: "session", kind: "primary", modelId: "model", agent: "build", prompt: [] })
    ;(runtime as any).contexts.set("session", {
      system: [{ type: "text", text: "Today's date: 2026-12-09\nDo the task." }], tools: [], agent: "build",
    })
    const same = await (runtime as any).ensureSession({ sessionId: "session", kind: "primary", modelId: "model", agent: "build", prompt: [] })
    expect(same.fresh).toBe(false)
    expect(created).toBe(1)

    ;(runtime as any).contexts.set("session", {
      system: [{ type: "text", text: "Do a different task." }], tools: [], agent: "build",
    })
    const changed = await (runtime as any).ensureSession({ sessionId: "session", kind: "primary", modelId: "model", agent: "build", prompt: [] })
    expect(changed.fresh).toBe(true)
    expect(created).toBe(2)
  })
})
