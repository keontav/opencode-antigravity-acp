import { describe, expect, it } from "bun:test"
import { buildModelCatalog, FALLBACK_MODELS, resolveAcpModelTarget } from "../src/models"

const session = {
  sessionId: "test",
  models: {
    currentModelId: "gemini-3.8-flash-high",
    availableModels: [
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-low",
    ].map((modelId) => ({ modelId })),
  },
  configOptions: [
    {
      id: "model",
      options: [
        { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      ],
    },
    { id: "thinking_level", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
  ],
}

describe("Antigravity model catalog", () => {
  it("groups thinking levels into model variants", () => {
    const catalog = buildModelCatalog(session)
    expect(catalog.map((model) => model.id)).toEqual(["gemini-4-hydrogen", "gemini-3.8-flash"])
    expect(catalog[0].variants.map((variant) => variant.id)).toEqual(["low", "medium", "high", "xhigh"])
    expect(catalog[1].variants.map((variant) => variant.id)).toEqual(["low", "medium", "high"])
  })

  it("resolves variants and defaults to the server-selected level", () => {
    const catalog = buildModelCatalog(session)
    expect(resolveAcpModelTarget(catalog, "gemini-3.8-flash", "low")).toEqual({
      acpModelId: "gemini-3.8-flash-low",
      thoughtLevel: "low",
    })
    expect(resolveAcpModelTarget(catalog, "gemini-3.8-flash")).toEqual({
      acpModelId: "gemini-3.8-flash-high",
      thoughtLevel: "high",
    })
  })

  it("uses the fallback catalog when discovery is unavailable", () => {
    expect(buildModelCatalog()).toEqual([...FALLBACK_MODELS])
    expect(buildModelCatalog({ sessionId: "empty" })).toEqual([...FALLBACK_MODELS])
  })
})
