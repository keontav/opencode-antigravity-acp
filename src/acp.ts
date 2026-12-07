import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { managedAcpBinary } from "./install"

export type AcpAuthMethod =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform"

export interface AcpPermissionOption {
  optionId: string
  kind?: string
  name?: string
}

export interface AcpPermissionRequest {
  sessionId?: string
  toolCall?: {
    toolCallId?: string
    title?: string
    name?: string
    kind?: string
    rawInput?: unknown
    locations?: Array<{ path?: string; line?: number }>
    _meta?: Record<string, unknown>
  }
  options?: AcpPermissionOption[]
}

export type AcpPermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" }

export interface AcpSessionUpdate {
  sessionUpdate: string
  content?: { type?: string; text?: string } | unknown[]
  toolCallId?: string
  name?: string
  title?: string
  kind?: string
  status?: string
  rawInput?: unknown
  rawOutput?: unknown
  locations?: unknown
  used?: number
  size?: number
  [key: string]: unknown
}

export interface AcpUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  thoughtTokens?: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
  [key: string]: unknown
}

export interface AcpPromptResult {
  stopReason?: string
  usage?: AcpUsage
}

export interface AcpSessionResult {
  sessionId: string
  models?: {
    currentModelId?: string
    availableModels?: Array<string | { modelId: string; name?: string; description?: string }>
  }
  configOptions?: Array<{ id: string; currentValue?: string; options?: Array<{ value: string; name?: string }> }>
  [key: string]: unknown
}

export interface AcpMcpServerHttp {
  type: "http"
  name: string
  url: string
  headers?: Array<{ name: string; value: string }>
}

export interface AcpMcpServerStdio {
  name: string
  command: string
  args?: string[]
  env?: Array<{ name: string; value: string }>
}

export type AcpMcpServer = AcpMcpServerHttp | AcpMcpServerStdio

export interface AcpClientOptions {
  binary: string
  args?: string[]
  authMethod: AcpAuthMethod
  cwd: string
  debug?: boolean
  onLog?: (level: "debug" | "warn" | "error", message: string, data?: unknown) => void
  onPermission?: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>
  /** 0 (default) keeps agent turns unbounded; set a positive value to cap them. */
  promptTimeoutMs?: number
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
  onAbort?: () => void
  signal?: AbortSignal
}

function formatErrorData(data: unknown): string {
  if (data === undefined) return ""
  let text = ""
  try {
    text = JSON.stringify(data) ?? ""
  } catch {
    text = String(data)
  }
  if (!text) return ""
  return `\nACP error details: ${text.length > 4_000 ? `${text.slice(0, 4_000)}…` : text}`
}

async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve())
    })
    return
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    // The process or its group is already gone.
  }
}

function executable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false
    fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveAcpBinary(env: NodeJS.ProcessEnv = process.env): { binary: string; args: string[] } {
  const explicit = env.ANTIGRAVITY_ACP_BIN?.trim() || env.AGY_ACP_BIN?.trim()
  if (explicit) return { binary: explicit, args: [] }

  const managed = managedAcpBinary(env)
  if (managed && executable(managed.binary)) return managed

  if (env.AGY_BIN?.trim()) {
    return { binary: env.AGY_BIN.trim(), args: ["acp", "--stdio", "--process-per-session"] }
  }

  const home = env.HOME || env.USERPROFILE || os.homedir()
  const registry = path.join(home, ".local", "share", "zed", "external_agents", "registry", "antigravity-acp")
  try {
    const versions = fs
      .readdirSync(registry)
      .filter((name) => name.startsWith("v_"))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const version of versions) {
      const candidate = path.join(registry, version, "agy_acp_server.par")
      if (executable(candidate)) return { binary: candidate, args: [] }
    }
  } catch {
    // Zed may not be installed.
  }

  for (const dir of (env.PATH || "").split(path.delimiter).filter(Boolean)) {
    for (const name of process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"]) {
      const candidate = path.join(dir, name)
      if (executable(candidate)) return { binary: candidate, args: ["acp", "--stdio", "--process-per-session"] }
    }
  }

  for (const candidate of [path.join(home, ".local", "bin", "agy"), path.join(home, "bin", "agy")]) {
    if (executable(candidate)) return { binary: candidate, args: ["acp", "--stdio", "--process-per-session"] }
  }

  throw new Error(
    "Antigravity ACP server not found. Run `bun run install-acp` (or `npx tsx src/install.ts`) to install it, or set ANTIGRAVITY_ACP_BIN to agy_acp_server.par (or AGY_BIN to the agy CLI).",
  )
}

function antigravityMeta(params: { systemPromptAppend?: string; disabledTools?: string[] }): Record<string, unknown> | undefined {
  const antigravity: Record<string, unknown> = {}
  if (params.systemPromptAppend) antigravity.systemPrompt = { append: params.systemPromptAppend }
  // An empty array is a real filter (disables nothing) and clears a persisted one.
  if (params.disabledTools !== undefined) antigravity.disabledTools = params.disabledTools
  return Object.keys(antigravity).length ? { antigravity } : undefined
}

export class AcpClient {
  readonly binary: string
  readonly args: string[]
  private readonly authMethod: AcpAuthMethod
  private readonly cwd: string
  private readonly debug: boolean
  private readonly onLog?: AcpClientOptions["onLog"]
  private readonly promptTimeoutMs: number
  onPermission?: AcpClientOptions["onPermission"]
  private child?: ChildProcessWithoutNullStreams
  private nextId = 1
  private closed = true
  private stopping = false
  private starting?: Promise<void>
  private pending = new Map<number, PendingRequest>()
  private listeners = new Map<string, Set<(update: AcpSessionUpdate) => void>>()
  private stderrTail = ""

  constructor(options: AcpClientOptions) {
    this.binary = options.binary
    this.args = options.args || []
    this.authMethod = options.authMethod
    this.cwd = options.cwd
    this.debug = Boolean(options.debug)
    this.onLog = options.onLog
    this.onPermission = options.onPermission
    this.promptTimeoutMs = options.promptTimeoutMs ?? 0
  }

  get isClosed(): boolean {
    return this.closed || !this.child || this.child.exitCode !== null || this.child.signalCode !== null
  }

  async start(): Promise<void> {
    if (!this.closed) return
    if (this.starting) return this.starting
    this.starting = this.startInternal()
    try {
      await this.starting
    } finally {
      this.starting = undefined
    }
  }

  private async startInternal(): Promise<void> {
    const env = { ...process.env }
    if (this.authMethod === "oauth-personal" || this.authMethod === "oauth-business") {
      delete env.GEMINI_API_KEY
      delete env.GOOGLE_API_KEY
      delete env.GOOGLE_APPLICATION_CREDENTIALS
    }
    if (this.authMethod === "gemini-api-key" && !env.GEMINI_API_KEY?.trim()) {
      throw new Error('Auth method "gemini-api-key" requires GEMINI_API_KEY.')
    }

    this.closed = false
    this.stderrTail = ""
    const child = spawn(this.binary, this.args, {
      cwd: this.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    })
    this.child = child

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString()
      this.stderrTail = (this.stderrTail + text).slice(-8_000)
      if (this.debug) this.onLog?.("debug", text.trim())
    })
    child.stdout.on("error", () => {})
    child.stderr.on("error", () => {})
    child.stdin.on("error", () => {})

    let buffer = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk
      if (buffer.length > 4_000_000) {
        this.failAll(new Error("ACP stdout buffer exceeded 4 MB"))
        void this.stop()
        return
      }
      let newline: number
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line) this.handleLine(line)
      }
    })

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return
      this.closed = true
      if (!this.stopping) void killProcessTree(child.pid)
      const suffix = this.stderrTail ? `\n${this.stderrTail.slice(-2_000)}` : ""
      this.failAll(new Error(`Antigravity ACP exited (code=${code}, signal=${signal})${suffix}`))
    }
    child.on("error", (error) => {
      if (this.child !== child) return
      this.closed = true
      this.failAll(error)
    })
    child.on("exit", onExit)

    try {
      await this.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            // Installed ACP schema (v1.5.2) has ClientCapabilities.elicitation.
            elicitation: {},
          },
          clientInfo: { name: "opencode-antigravity-acp", version: "0.1.0" },
        },
        15_000,
      )
      await this.authenticate()
      this.onLog?.("debug", `Connected to ${this.binary}`)
    } catch (error) {
      this.closed = true
      this.failAll(error instanceof Error ? error : new Error(String(error)))
      await this.stop()
      throw error
    }
  }

  private authenticate(): Promise<unknown> {
    return this.request("authenticate", { methodId: this.authMethod }, 15_000).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      if (/already (authenticated|logged in|signed in)/i.test(message) || /-32601/.test(message)) return undefined
      throw error
    })
  }

  subscribe(sessionId: string, listener: (update: AcpSessionUpdate) => void): () => void {
    let set = this.listeners.get(sessionId)
    if (!set) {
      set = new Set()
      this.listeners.set(sessionId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set?.size === 0) this.listeners.delete(sessionId)
    }
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = 0, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`ACP process is closed; cannot call ${method}`))
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(`${method} aborted`))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const entry: PendingRequest = {
        resolve: resolve as (value: unknown) => void,
        reject,
        signal,
      }
      if (signal) {
        entry.onAbort = () => {
          if (!this.pending.delete(id)) return
          if (entry.timer) clearTimeout(entry.timer)
          signal.removeEventListener("abort", entry.onAbort!)
          this.write({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } })
          reject(signal.reason instanceof Error ? signal.reason : new Error(`${method} aborted`))
        }
        signal.addEventListener("abort", entry.onAbort, { once: true })
      }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return
          if (entry.signal && entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort)
          this.write({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } })
          reject(new Error(`${method} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }
      this.pending.set(id, entry)
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.pending.delete(id)
        if (entry.timer) clearTimeout(entry.timer)
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort)
        reject(new Error(`Failed to write ACP request ${method}`))
      }
    })
  }

  newSession(params: {
    cwd?: string
    mcpServers?: AcpMcpServer[]
    systemPromptAppend?: string
    disabledTools?: string[]
  }): Promise<AcpSessionResult> {
    const payload: Record<string, unknown> = {
      cwd: params.cwd || this.cwd,
      mcpServers: params.mcpServers || [],
    }
    const meta = antigravityMeta(params)
    if (meta) payload._meta = meta
    return this.request<AcpSessionResult>("session/new", payload, 30_000)
  }

  resumeSession(params: {
    sessionId: string
    cwd?: string
    mcpServers?: AcpMcpServer[]
    systemPromptAppend?: string
    disabledTools?: string[]
    additionalDirectories?: string[]
  }): Promise<AcpSessionResult> {
    const payload: Record<string, unknown> = {
      sessionId: params.sessionId,
      cwd: params.cwd || this.cwd,
      mcpServers: params.mcpServers || [],
    }
    if (params.additionalDirectories !== undefined) payload.additionalDirectories = params.additionalDirectories
    const meta = antigravityMeta(params)
    if (meta) payload._meta = meta
    // session/resume omits sessionId from its response; keep the result shape uniform.
    return this.request<AcpSessionResult>("session/resume", payload, 30_000).then((result) => ({
      ...result,
      sessionId: result.sessionId || params.sessionId,
    }))
  }

  setMode(sessionId: string, modeId: string): Promise<unknown> {
    return this.setConfigOption(sessionId, "mode", modeId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      if (!/unsupported|unknown method|method not found|-32601/i.test(message)) throw error
      return this.request("session/set_mode", { sessionId, modeId }, 10_000)
    })
  }

  setModel(sessionId: string, modelId: string): Promise<unknown> {
    return this.request("session/set_model", { sessionId, modelId }, 10_000)
  }

  setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown> {
    return this.request("session/set_config_option", { sessionId, configId, value }, 10_000)
  }

  prompt(sessionId: string, prompt: unknown[], signal?: AbortSignal): Promise<AcpPromptResult> {
    return this.request("session/prompt", { sessionId, prompt }, this.promptTimeoutMs, signal)
  }

  cancel(sessionId: string): void {
    this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })
  }

  closeSession(sessionId: string): Promise<unknown> {
    return this.request("session/close", { sessionId }, 5_000).catch(() => undefined)
  }

  async stop(): Promise<void> {
    const child = this.child
    this.closed = true
    this.stopping = true
    this.failAll(new Error("ACP client stopped"))
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      await killProcessTree(child?.pid)
      this.stopping = false
      this.child = undefined
      return
    }
    try {
      child.stdin.end()
    } catch {
      // Ignore.
    }
    const pid = child.pid
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        resolve()
      }
      const timer = setTimeout(() => {
        void killProcessTree(pid).finally(finish)
      }, 300)
      timer.unref?.()
      child.once("exit", () => {
        clearTimeout(timer)
        // The direct child may be gone while its descendants still run.
        void killProcessTree(pid).finally(finish)
      })
    })
    this.stopping = false
    this.child = undefined
  }

  private write(payload: unknown): boolean {
    const child = this.child
    if (this.closed || !child || child.exitCode !== null || child.signalCode !== null || !child.stdin.writable) return false
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`)
      return true
    } catch {
      return false
    }
  }

  private handleLine(line: string): void {
    let message: any
    try {
      message = JSON.parse(line)
    } catch {
      this.onLog?.("debug", `Ignoring non-JSON ACP stdout: ${line.slice(0, 200)}`)
      return
    }

    if (message.id !== undefined && !message.method) {
      const entry = this.pending.get(Number(message.id))
      if (!entry) return
      this.pending.delete(Number(message.id))
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort)
      if (message.error) {
        const code = message.error.code !== undefined ? ` (ACP code ${message.error.code})` : ""
        entry.reject(new Error(`${message.error.message || JSON.stringify(message.error)}${code}${formatErrorData(message.error.data)}`))
      } else {
        entry.resolve(message.result)
      }
      return
    }

    if (message.id !== undefined && typeof message.method === "string") {
      void this.handleServerRequest(message.id, message.method, message.params || {})
      return
    }

    if (message.method === "session/update" && message.params?.update) {
      const sessionId = String(message.params.sessionId || "")
      for (const listener of this.listeners.get(sessionId) || []) {
        try {
          listener(message.params.update as AcpSessionUpdate)
        } catch (error) {
          this.onLog?.("warn", "ACP update listener failed", error)
        }
      }
    }
  }

  private async handleServerRequest(id: number | string, method: string, params: any): Promise<void> {
    if (method === "session/request_permission") {
      let outcome: AcpPermissionOutcome = { outcome: "cancelled" }
      try {
        outcome = this.onPermission ? await this.onPermission(params as AcpPermissionRequest) : this.defaultPermission(params)
      } catch (error) {
        this.onLog?.("warn", "Permission request failed; denying", error)
      }
      this.write({ jsonrpc: "2.0", id, result: { outcome } })
      return
    }
    this.write({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    })
  }

  private defaultPermission(_params: AcpPermissionRequest): AcpPermissionOutcome {
    return { outcome: "cancelled" }
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort)
      entry.reject(error)
    }
    this.pending.clear()
  }
}
