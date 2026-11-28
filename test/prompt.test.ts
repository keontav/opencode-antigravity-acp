import { describe, expect, it } from "bun:test"
import { buildSystemAppend, conversationHandoff, deriveTitle } from "../src/prompt"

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
})
