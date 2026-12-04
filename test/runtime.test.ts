import { describe, expect, it } from "bun:test"
import { AntigravityRuntime } from "../src/runtime"

function runtimeWith(client: unknown): AntigravityRuntime {
  return new AntigravityRuntime({} as any, client as any, {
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
