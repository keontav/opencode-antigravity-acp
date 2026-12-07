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
  it("rewrites provider-executed ACP tool parts to text", () => {
    const messages: any[] = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "checking" },
          { type: "tool-call", id: "1", name: "read", providerExecuted: true, input: { path: "/a" } },
          { type: "tool-result", id: "1", name: "read", providerExecuted: true, result: { type: "text", value: "ok" } },
          { type: "tool-call", id: "2", name: "local_tool", providerExecuted: false, input: {} },
          { type: "tool-call", id: "3", name: "mcp_tool", providerExecuted: true, providerMetadata: { "google-acp": { acp: true } }, input: {} },
        ],
      },
    ]
    sanitizeAcpToolHistory(messages)
    const content = messages[1].content
    expect(content[0]).toEqual({ type: "text", text: "checking" })
    expect(content[1]).toEqual({ type: "text", text: '[Antigravity tool call read: {"path":"/a"}]' })
    expect(content[2]).toEqual({ type: "text", text: "[Antigravity tool read result: ok]" })
    expect(content[3]).toEqual({ type: "tool-call", id: "2", name: "local_tool", providerExecuted: false, input: {} })
    expect(content[4].type).toBe("text")
    expect(messages[0].content).toEqual([{ type: "text", text: "hi" }])
  })
})
