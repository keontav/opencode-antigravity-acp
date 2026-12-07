import { Model, Plugin, Provider } from "@opencode/plugin"
import { AcpClient, resolveAcpBinary, type AcpAuthMethod, type AcpMcpServer } from "./acp"
import { FALLBACK_MODELS, type AcpDiscoveredModel } from "./models"
import { AntigravityRuntime, sanitizeAcpToolHistory, type AcpMode } from "./runtime"
import { cleanupAttachments, titleFromMessages } from "./prompt"

const PROVIDER_ID = "google-acp" as Provider.ID
const PACKAGE = `aisdk:${PROVIDER_ID}`
const DEFAULT_CONTEXT_WINDOW = 1_000_000

function authMethod(value: unknown): AcpAuthMethod {
  const method = String(value || process.env.ANTIGRAVITY_ACP_AUTH_METHOD || "oauth-personal")
  if (["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"].includes(method)) return method as AcpAuthMethod
  throw new Error(`Unknown ANTIGRAVITY_ACP_AUTH_METHOD: ${method}`)
}

export function booleanOption(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value === "boolean") return value
  const text = String(value).trim()
  if (!text) return fallback
  return !/^(false|0|no|off)$/i.test(text)
}

export function modeOption(value: unknown, autoApprove: boolean): AcpMode {
  const mode = String(value ?? process.env.ANTIGRAVITY_ACP_MODE ?? "").trim() || (autoApprove ? "yolo" : "default")
  if (mode === "default" || mode === "auto_edit" || mode === "yolo") return mode
  throw new Error(`Unknown ANTIGRAVITY_ACP_MODE: ${mode}`)
}

function numberOption(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

async function configuredMcpServers(ctx: Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]): Promise<AcpMcpServer[]> {
  let entries: Array<[string, any]> = []
  await ctx.mcp.transform((editor) => {
    entries = editor.list().map(([name, config]) => [name, config as any])
  })
  const servers: AcpMcpServer[] = []
  for (const [name, config] of entries) {
    if (!config || config.disabled) continue
    if (config.type === "local" && Array.isArray(config.command) && config.command.length) {
      servers.push({
        name,
        command: config.command[0],
        args: config.command.slice(1),
        env: Object.entries(config.environment || {}).map(([envName, value]) => ({ name: envName, value: String(value) })),
      })
      continue
    }
    if (config.type === "remote" && config.url) {
      servers.push({
        type: "http",
        name,
        url: config.url,
        headers: Object.entries(config.headers || {}).map(([headerName, value]) => ({ name: headerName, value: String(value) })),
      })
    }
  }
  return servers
}

export default Plugin.define({
  id: "antigravity-acp",
  async setup(ctx) {
    const options = (ctx.options || {}) as Record<string, unknown>
    const debug = booleanOption(options.debug ?? process.env.ANTIGRAVITY_ACP_DEBUG, false)
    const log = (level: "debug" | "warn" | "error", message: string, data?: unknown) => {
      if (level === "debug" && !debug) return
      if (data === undefined) console.error(`[antigravity-acp] ${level}: ${message}`)
      else console.error(`[antigravity-acp] ${level}: ${message}`, data)
    }

    let resolved: { binary: string; args: string[] }
    try {
      resolved = options.binary
        ? { binary: String(options.binary), args: Array.isArray(options.args) ? options.args.map(String) : [] }
        : resolveAcpBinary()
    } catch (error) {
      log("error", error instanceof Error ? error.message : String(error))
      resolved = { binary: "agy", args: ["acp", "--stdio", "--process-per-session"] }
    }

    const client = new AcpClient({
      binary: resolved.binary,
      args: resolved.args,
      authMethod: authMethod(options.authMethod),
      cwd: ctx.location.directory,
      debug,
      onLog: log,
      promptTimeoutMs: numberOption(options.promptTimeoutMs ?? process.env.ANTIGRAVITY_ACP_PROMPT_TIMEOUT_MS),
    })
    const contextSizes = new Map<string, number>()
    const contextReloads = new Set<string>()
    const autoApprove = booleanOption(options.autoApprove ?? process.env.ANTIGRAVITY_ACP_AUTO_APPROVE, false)
    const runtime = new AntigravityRuntime(ctx, client, {
      bridgeSkills: booleanOption(options.skills, true),
      bridgeTools: booleanOption(options.tools, true),
      autoApprove,
      mode: modeOption(options.mode, autoApprove),
      extraSystemPrompt: options.systemPrompt ? String(options.systemPrompt) : undefined,
      configuredMcpServers: await configuredMcpServers(ctx),
      debug,
      onContextSize: (modelId, size) => {
        contextSizes.set(modelId, size)
        if (contextReloads.has(modelId) || size === DEFAULT_CONTEXT_WINDOW) return
        // One reload per model is enough; the transform below reads the latest size.
        contextReloads.add(modelId)
        void ctx.provider.reload().catch((error) => log("warn", "Could not apply observed context window", error))
      },
    })
    client.onPermission = (request) => runtime.handlePermission(request)

    try {
    try {
      await client.start()
    } catch (error) {
      log("error", "Could not start Antigravity ACP; registering fallback models", error)
    }
    await runtime.start()

    let catalog: readonly AcpDiscoveredModel[] = [...FALLBACK_MODELS]
    if (!client.isClosed) {
      try {
        const discovered = await runtime.discoverModels()
        if (discovered.length) catalog = discovered
      } catch (error) {
        log("warn", "Model discovery failed; using fallback catalog", error)
      }
    }

    const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const info = {
      ...Provider.Info.empty(PROVIDER_ID),
      name: "Google",
      activation: "enabled" as const,
      package: PACKAGE,
      settings: {},
      headers: {},
      body: {},
    }
    const buildModels = () => catalog.map((entry) => {
      const model = Model.Info.default(PROVIDER_ID, entry.id as Model.ID)
      return {
        ...model,
        name: entry.name,
        family: entry.family as Model.Family,
        package: PACKAGE,
        settings: { googleBridgeGeneration: bridgeGeneration },
        capabilities: {
          ...model.capabilities,
          tools: true,
          input: ["text", "image", "audio", "pdf"],
          output: ["text"],
          temperature: false,
        },
        variants: entry.variants.map((variant) => ({ id: variant.id as Model.VariantID })),
        cost: [],
        limit: { context: contextSizes.get(entry.id) ?? DEFAULT_CONTEXT_WINDOW, output: 65_536 },
        status: "active" as const,
        enabled: true,
      }
    })

    const acpModelIds = new Set(catalog.map((entry) => entry.id))
    const ownsModel = (modelId: string) => acpModelIds.has(modelId)

    await ctx.provider.transform((editor) => {
      const models = buildModels()
      const existing = editor.get(PROVIDER_ID)
      if (!existing) {
        editor.add({ info, models })
        return
      }
      const retained = [...existing.models.values()].filter((model) => model.package !== PACKAGE && !ownsModel(String(model.modelID)))
      editor.models.set(PROVIDER_ID, [...retained, ...models])
      editor.update(PROVIDER_ID, (provider) => { provider.activation = "enabled" })
    })

    await ctx.aisdk.hook(
      "sdk",
      (input) => {
        const modelId = String(input.model.modelID || input.model.id)
        if (!ownsModel(modelId)) return
        input.sdk = { languageModel: (id: string) => runtime.model(id) }
      },
      { providerID: PROVIDER_ID },
    )
    await ctx.aisdk.hook(
      "language",
      (input) => {
        const modelId = String(input.model.modelID || input.model.id)
        if (!ownsModel(modelId)) return
        input.language = runtime.model(modelId)
      },
      { providerID: PROVIDER_ID },
    )

    await ctx.session.hook(
      "context",
      (input) => {
        if (input.model.providerID !== PROVIDER_ID || !ownsModel(String(input.model.id))) return
        runtime.captureContext(input.sessionID, input)
      },
      { providerID: PROVIDER_ID },
    )
    await ctx.session.hook("context", (input) => {
      if (input.model.providerID !== PROVIDER_ID) sanitizeAcpToolHistory(input.messages as any[], String(input.model.providerID))
    })
    await ctx.session.hook(
      "model.request",
      (input) => {
        if (input.model.providerID !== PROVIDER_ID || !ownsModel(String(input.model.id))) return
        input.headers["x-opencode-session-id"] = input.sessionID
        input.headers["x-opencode-agent"] = input.agent
        input.headers["x-opencode-request-kind"] = input.kind
        input.headers["x-opencode-model-variant"] = input.model.variant || ""
      },
      { providerID: PROVIDER_ID },
    )
    await ctx.session.hook(
      "title",
      (input) => {
        if (input.model.providerID !== PROVIDER_ID || !ownsModel(String(input.model.id))) return
        const title = titleFromMessages(input.messages as any, input.result)
        if (title !== undefined) input.result = title
      },
      { providerID: PROVIDER_ID },
    )
    await ctx.session.hook(
      "retry",
      (input) => {
        // An ACP turn is not idempotent: its tools may already have run. Let
        // the user decide instead of silently replaying the turn.
        input.decision = { retry: false }
      },
      { providerID: PROVIDER_ID },
    )

    const eventAbort = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.deleted", "session.moved", "session.instructions.updated"],
          signal: eventAbort.signal,
        })) {
          if (event.type === "session.instructions.updated") {
            runtime.markInstructionsChanged(event.data.sessionID)
          } else {
            // A moved session needs a session created in its new directory.
            await runtime.forgetSession(event.data.sessionID)
          }
        }
      } catch (error) {
        if (!eventAbort.signal.aborted) log("warn", "Session event subscription stopped", error)
      }
    })()

    await ctx.provider.reload()
    log("debug", `Registered ${catalog.length} models`)

    return async () => {
      eventAbort.abort()
      await runtime.dispose()
      await client.stop()
      cleanupAttachments()
    }
    } catch (error) {
      await runtime.dispose().catch(() => undefined)
      await client.stop().catch(() => undefined)
      cleanupAttachments()
      throw error
    }
  },
})
