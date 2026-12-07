import { describe, expect, it } from "bun:test"
import { readFileSync, rmSync } from "node:fs"
import { buildSystemAppend, conversationHandoff, deriveTitle, latestUserContent, titleFromMessages, titleSource } from "../src/prompt"

describe("prompt conversion", () => {
  it("keeps the most recent conversation when truncating a handoff", () => {
    const prompt = Array.from({ length: 40 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: [{ type: "text", text: `message-${index}-${"x".repeat(100)}` }],
    })) as any
    const handoff = conversationHandoff(prompt, 500)
    expect(handoff).toContain("[Earlier conversation truncated]")
    expect(handoff).toContain("message-39")
    expect(handoff).not.toContain("message-0-")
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

  it("derives a title from the first user line of a framed conversation", () => {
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
    expect(deriveTitle(prompt)).toBe("Fix attachment handling")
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

  it("links remote image URLs instead of decoding them", () => {
    const prompt = [
      {
        role: "user",
        content: [{ type: "file", mediaType: "image/png", filename: "dot.png", data: new URL("https://example.com/dot.png") }],
      },
    ] as any
    expect(latestUserContent(prompt).blocks).toEqual([
      { type: "resource_link", uri: "https://example.com/dot.png", name: "dot.png", mimeType: "image/png" },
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
    const path = block.uri.slice("file://".length)
    expect(readFileSync(path).equals(Buffer.from(bytes))).toBe(true)
    rmSync(path, { force: true })
  })
})
