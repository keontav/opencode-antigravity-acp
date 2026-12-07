import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildSystemAppend, cleanupAttachments, configurationSignature, conversationHandoff, deriveTitle, latestUserContent, normalizeSystemPrompt, titleFromMessages, titleSource } from "../src/prompt"

describe("prompt conversion", () => {
  it("keeps the first request and the newest messages when truncating a handoff", () => {
    const prompt = Array.from({ length: 40 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: [{ type: "text", text: `message-${index}-${"x".repeat(100)}` }],
    })) as any
    const handoff = conversationHandoff(prompt, 500)
    expect(handoff).toContain("[Earlier conversation truncated]")
    expect(handoff).toContain("message-39")
    expect(handoff).toContain("message-0-")
    expect(handoff).not.toContain("message-20-")
  })

  it("sends every consecutive user message when there is no assistant turn", () => {
    const prompt = [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "user", content: [{ type: "text", text: "second" }] },
    ] as any
    const content = latestUserContent(prompt)
    expect(content.blocks).toEqual([
      { type: "text", text: "[User message 1 of 2]" },
      { type: "text", text: "first" },
      { type: "text", text: "[User message 2 of 2]" },
      { type: "text", text: "second" },
    ])
    expect(content.text).toContain("first")
    expect(content.text).toContain("second")
  })

  it("sends only steering messages after the last assistant turn", () => {
    const prompt = [
      { role: "user", content: [{ type: "text", text: "original request" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "steer one" }] },
      { role: "user", content: [{ type: "text", text: "steer two" }] },
    ] as any
    const content = latestUserContent(prompt)
    expect(content.blocks).toEqual([
      { type: "text", text: "[User message 1 of 2]" },
      { type: "text", text: "steer one" },
      { type: "text", text: "[User message 2 of 2]" },
      { type: "text", text: "steer two" },
    ])
    expect(content.text).not.toContain("original request")
  })

  it("does not advertise disabled skill or tool bridges", () => {
    const prompt = buildSystemAppend({
      system: [],
      skills: [],
      tools: [],
      bridgeSkills: false,
      bridgeTools: false,
    })
    expect(prompt).toContain("skill bridge is disabled")
    expect(prompt).toContain("tool bridge is disabled")
    expect(prompt).not.toContain("Use the MCP tools prefixed `oc_`")
  })

  it("derives a local title without an ACP request", () => {
    const prompt = [{ role: "user", content: [{ type: "text", text: "  Explain   model variants  " }] }] as any
    expect(deriveTitle(prompt)).toBe("Explain model variants")
  })

  it("derives a title from the framed first-message prompt", () => {
    const prompt = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Here is the first message of the conversation:\n<message>\n  Add   PDF attachments  \n</message>\nCurrent title: Old\nReply with only a different title.",
          },
        ],
      },
    ] as any
    expect(titleSource("plain prompt")).toBe("plain prompt")
    expect(deriveTitle(prompt)).toBe("Add PDF attachments")
  })

  it("derives a title from the newest user line of a framed conversation", () => {
    const prompt = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Here is the conversation so far:\n<conversation>\nAssistant: Thinking\nUser: Fix attachment handling\nUser: Later message\n</conversation>\nCurrent title: Old\nReply with only a different title.",
          },
        ],
      },
    ] as any
    expect(deriveTitle(prompt)).toBe("Later message")
  })

  it("uses the original request when a framed conversation has no user line", () => {
    const prompt = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Here is the conversation so far:\n<conversation>\nOriginal request:\nRepair the login flow\nRecent conversation:\nAssistant: Done\n</conversation>\nCurrent title: Old\nReply with only a different title.",
          },
        ],
      },
    ] as any
    expect(deriveTitle(prompt)).toBe("Repair the login flow")
  })

  it("keeps a title another plugin already set", () => {
    const prompt = [{ role: "user", content: [{ type: "text", text: "Ignored" }] }] as any
    expect(titleFromMessages(prompt, "Existing title")).toBeUndefined()
  })
})

describe("attachment conversion", () => {
  it("inlines data URL and raw base64 images", () => {
    const prompt = [
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", filename: "dot.png", data: "data:image/png;base64,aGVsbG8=" },
          { type: "file", mediaType: "image/png", filename: "raw.png", data: "aGVsbG8=" },
        ],
      },
    ] as any
    expect(latestUserContent(prompt).blocks).toEqual([
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ])
  })

  it("turns remote image URLs into text instead of a local path link", () => {
    const prompt = [
      {
        role: "user",
        content: [{ type: "file", mediaType: "image/png", filename: "dot.png", data: new URL("https://example.com/dot.png") }],
      },
    ] as any
    expect(latestUserContent(prompt).blocks).toEqual([
      { type: "text", text: "[attachment: dot.png (https://example.com/dot.png)]" },
    ])
  })

  it("inlines text files with a filename header", () => {
    const prompt = [
      {
        role: "user",
        content: [{ type: "file", mediaType: "text/plain", filename: "notes.txt", data: new TextEncoder().encode("hello") }],
      },
    ] as any
    expect(latestUserContent(prompt).blocks).toEqual([{ type: "text", text: "[file: notes.txt]\nhello" }])
  })

  it("writes binary documents to a temp file and links them", () => {
    const bytes = new TextEncoder().encode("%PDF-1.4 test")
    const prompt = [
      {
        role: "user",
        content: [{ type: "file", mediaType: "application/pdf", filename: "report.pdf", data: bytes }],
      },
    ] as any
    const block = latestUserContent(prompt).blocks[0] as any
    expect(block.type).toBe("resource_link")
    expect(block.name).toBe("report.pdf")
    expect(block.mimeType).toBe("application/pdf")
    const path = fileURLToPath(block.uri)
    expect(readFileSync(path).equals(Buffer.from(bytes))).toBe(true)
    cleanupAttachments()
  })
})

describe("handoff budget", () => {
  it("returns no handoff when only the current user message exists", () => {
    expect(conversationHandoff([{ role: "user", content: [{ type: "text", text: "only request" }] }] as any)).toBe("")
  })

  it("keeps the first request and a leading checkpoint while dropping old middle messages", () => {
    const prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "first request must survive" },
          { type: "compaction", text: "checkpoint alpha" },
        ],
      },
      ...Array.from({ length: 20 }, (_, index) => ({
        role: index % 2 ? "assistant" : "user",
        content: [{ type: "text", text: `middle-${index}-${"x".repeat(200)}` }],
      })),
      { role: "assistant", content: [{ type: "text", text: "LATEST ANSWER" }] },
    ] as any
    const handoff = conversationHandoff(prompt, 900)
    expect(handoff).toContain("not a new user request")
    expect(handoff).toContain("first request must survive")
    expect(handoff).toContain("checkpoint alpha")
    expect(handoff).toContain("LATEST ANSWER")
    expect(handoff).toContain("[Earlier conversation truncated]")
    expect(handoff).not.toContain("middle-0-")
  })

  it("keeps an oversized tool result whole instead of cutting mid-message", () => {
    const output = `START-${"x".repeat(50_000)}-END`
    const prompt = [
      { role: "user", content: [{ type: "text", text: "inspect it" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "calling read" },
          { type: "tool-call", toolCallId: "1", toolName: "read", input: { path: "/tmp/big" } },
          { type: "tool-result", toolCallId: "1", toolName: "read", output: { type: "text", value: output } },
        ],
      },
    ] as any
    const handoff = conversationHandoff(prompt, 1_000)
    expect(handoff).toContain("START-")
    expect(handoff).toContain("-END")
    expect(handoff).toContain(output)
    expect(handoff).toContain("[tool result read:")
  })

  it("never includes half of a dropped or kept message", () => {
    const prompt = Array.from({ length: 12 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: [{ type: "text", text: `start-${index}-${"x".repeat(300)}-end-${index}` }],
    })) as any
    const handoff = conversationHandoff(prompt, 900)
    const starts = [...handoff.matchAll(/start-(\d+)-/g)].map((match) => match[1])
    expect(starts.length).toBeGreaterThan(1)
    for (const index of starts) expect(handoff).toContain(`-end-${index}`)
  })
})

describe("configuration signature", () => {
  it("ignores date, time and environment lines", () => {
    const first = "Today's date: 2026-12-08\nCurrent time: 09:15\nPlatform: linux\nDo the task."
    const second = "Today's date: 2026-12-09\nCurrent time: 18:42\nPlatform: darwin\nDo the task."
    expect(normalizeSystemPrompt(first)).toBe(normalizeSystemPrompt(second))
    expect(configurationSignature({ agent: "build", tools: ["read"], skills: [], system: first }))
      .toBe(configurationSignature({ agent: "build", tools: ["read"], skills: [], system: second }))
  })

  it("changes when the agent, tools, skills or instructions change", () => {
    const base = { agent: "build", tools: ["read"], skills: ["caveman"], system: "Do the task." }
    const signature = configurationSignature(base)
    expect(configurationSignature({ ...base, agent: "plan" })).not.toBe(signature)
    expect(configurationSignature({ ...base, tools: ["read", "write"] })).not.toBe(signature)
    expect(configurationSignature({ ...base, skills: [] })).not.toBe(signature)
    expect(configurationSignature({ ...base, system: "Do a different task." })).not.toBe(signature)
  })
})
