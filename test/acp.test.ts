import { describe, expect, it } from "bun:test"
import { AcpClient } from "../src/acp"

function stubClient(options: { promptTimeoutMs?: number } = {}): {
  client: AcpClient
  calls: Array<{ method: string; params: any; timeoutMs: number }>
} {
  const client = new AcpClient({
    binary: "acp",
    authMethod: "oauth-personal",
    cwd: "/tmp/project",
    ...options,
  })
  const calls: Array<{ method: string; params: any; timeoutMs: number }> = []
  ;(client as any).request = async (method: string, params: unknown, timeoutMs: number) => {
    calls.push({ method, params, timeoutMs })
    return {}
  }
  return { client, calls }
}

describe("ACP session resume", () => {
  it("sends session/resume with cwd, servers, directories and prompt meta", async () => {
    const { client, calls } = stubClient()
    const result = await client.resumeSession({
      sessionId: "session-1",
      cwd: "/tmp/other",
      mcpServers: [{ type: "http", name: "tools", url: "http://127.0.0.1:1" }],
      additionalDirectories: ["/tmp/shared"],
      systemPromptAppend: "be concise",
    })

    expect(result).toEqual({ sessionId: "session-1" })
    expect(calls).toEqual([
      {
        method: "session/resume",
        params: {
          sessionId: "session-1",
          cwd: "/tmp/other",
          mcpServers: [{ type: "http", name: "tools", url: "http://127.0.0.1:1" }],
          additionalDirectories: ["/tmp/shared"],
          _meta: { antigravity: { systemPrompt: { append: "be concise" } } },
        },
        timeoutMs: 30_000,
      },
    ])
  })
})

describe("ACP session mode", () => {
  it("uses the config option route for session modes", async () => {
    const { client, calls } = stubClient()
    await client.setMode("session-1", "yolo")

    expect(calls).toEqual([
      { method: "session/set_config_option", params: { sessionId: "session-1", configId: "mode", value: "yolo" }, timeoutMs: 10_000 },
    ])
  })
})

describe("ACP prompt timeout", () => {
  it("rejects once and sends a single cancel request", async () => {
    const client = new AcpClient({
      binary: "acp",
      authMethod: "oauth-personal",
      cwd: "/tmp/project",
      promptTimeoutMs: 15,
    })
    const writes: any[] = []
    ;(client as any).closed = false
    ;(client as any).child = {
      exitCode: null,
      signalCode: null,
      stdin: {
        writable: true,
        write: (line: string) => {
          writes.push(JSON.parse(line))
          return true
        },
      },
    }

    await expect(client.prompt("session-1", [{ type: "text", text: "hi" }])).rejects.toThrow(
      "session/prompt timed out after 15ms",
    )

    expect(writes.map((message) => message.method)).toEqual(["session/prompt", "$/cancel_request"])
    expect(writes[1].params).toEqual({ requestId: writes[0].id })
  })
})
