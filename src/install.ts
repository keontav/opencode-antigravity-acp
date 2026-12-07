import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { pipeline } from "node:stream/promises"
import { Readable } from "node:stream"

export const AGENT_ID = "antigravity-acp"
export const REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"

export interface RegistryBinary {
  archive: string
  cmd: string
  args?: string[]
  sha256: string
}

export interface RegistryAgent {
  id: string
  name?: string
  version: string
  distribution?: { binary?: Record<string, RegistryBinary> }
}

export interface InstalledAcp {
  version: string
  platform: string
  binary: string
  args: string[]
  sha256: string
  archive: string
  installedAt: string
}

export interface InstallOptions {
  home?: string
  registryUrl?: string
  platform?: string
  archive?: string
  force?: boolean
  check?: boolean
  dryRun?: boolean
  log?: (line: string) => void
}

const SUPPORTED_PLATFORMS = new Set([
  "darwin-aarch64",
  "darwin-x86_64",
  "linux-x86_64",
  "linux-aarch64",
  "windows-x86_64",
  "windows-aarch64",
])

export function platformKey(platform = process.platform, arch = process.arch): string {
  const os = platform === "win32" ? "windows" : platform
  const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : arch
  const key = `${os}-${cpu}`
  if (!SUPPORTED_PLATFORMS.has(key)) {
    throw new Error(`Antigravity ACP does not publish a binary for ${key}`)
  }
  return key
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0)
  const right = b.split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0)
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    const diff = (left[i] || 0) - (right[i] || 0)
    if (diff) return diff
  }
  return 0
}

export function installHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENCODE_ANTIGRAVITY_HOME?.trim()
    || env.ANTIGRAVITY_ACP_HOME?.trim()
    || join(env.HOME || env.USERPROFILE || homedir(), ".local", "share", "opencode-antigravity-acp")
}

export function currentJson(home = installHome()): string {
  return join(home, "current.json")
}

export function installedInfo(home = installHome()): InstalledAcp | undefined {
  try {
    const value = JSON.parse(readFileSync(currentJson(home), "utf8")) as Partial<InstalledAcp>
    if (typeof value.version !== "string" || typeof value.binary !== "string" || !existsSync(value.binary)) return undefined
    return {
      version: value.version,
      platform: typeof value.platform === "string" ? value.platform : platformKey(),
      binary: value.binary,
      args: Array.isArray(value.args) ? value.args.filter((arg): arg is string => typeof arg === "string") : [],
      sha256: typeof value.sha256 === "string" ? value.sha256 : "",
      archive: typeof value.archive === "string" ? value.archive : "",
      installedAt: typeof value.installedAt === "string" ? value.installedAt : "",
    }
  } catch {
    return undefined
  }
}

/** Binary installed by this plugin's installer, if any. */
export function managedAcpBinary(env: NodeJS.ProcessEnv = process.env): { binary: string; args: string[] } | undefined {
  const info = installedInfo(installHome(env))
  return info ? { binary: info.binary, args: info.args } : undefined
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { accept: "application/json" } })
  if (!response.ok) throw new Error(`Registry request failed: HTTP ${response.status} ${url}`)
  return response.json()
}

export async function latestAgent(registryUrl = REGISTRY_URL): Promise<RegistryAgent> {
  const data = (await fetchJson(registryUrl)) as { agents?: RegistryAgent[] }
  const agent = data.agents?.find((item) => item?.id === AGENT_ID)
  if (!agent) throw new Error(`Registry has no ${AGENT_ID} entry: ${registryUrl}`)
  if (!agent.distribution?.binary) throw new Error(`Registry entry ${AGENT_ID} has no binary distribution`)
  return agent
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest("hex")
}

async function download(url: string, destination: string, log: (line: string) => void): Promise<void> {
  if (url.startsWith("file://")) {
    const source = new URL(url)
    await pipeline(createReadStream(source), createWriteStream(destination))
    return
  }
  if (!/^https?:\/\//i.test(url)) throw new Error(`Unsupported archive URL: ${url}`)
  const response = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000), redirect: "follow" })
  if (!response.ok || !response.body) throw new Error(`Download failed: HTTP ${response.status} ${url}`)
  const total = Number(response.headers.get("content-length") || 0)
  let received = 0
  let lastPercent = -1
  const body = Readable.fromWeb(response.body as any)
  body.on("data", (chunk: Buffer) => {
    received += chunk.length
    if (!total) return
    const percent = Math.floor((received / total) * 100)
    if (percent >= lastPercent + 10 || percent === 100) {
      lastPercent = percent
      log(`Downloading ${percent}% (${Math.round(received / 1_048_576)}/${Math.round(total / 1_048_576)} MB)`)
    }
  })
  await pipeline(body, createWriteStream(destination))
}

function extractZip(archive: string, destination: string): void {
  mkdirSync(destination, { recursive: true })
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`
  const candidates: Array<[string, string[]]> = process.platform === "win32"
    ? [
      ["tar", ["-xf", archive, "-C", destination]],
      ["powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath ${quote(archive)} -DestinationPath ${quote(destination)} -Force`]],
    ]
    : [
      ["unzip", ["-q", "-o", archive, "-d", destination]],
      ["tar", ["-xf", archive, "-C", destination]],
      ["python3", ["-m", "zipfile", "-e", archive, destination]],
    ]
  const errors: string[] = []
  for (const [command, args] of candidates) {
    const result = spawnSync(command, args, { stdio: "ignore" })
    if (result.status === 0) return
    if (result.error) errors.push(`${command}: ${result.error.message}`)
  }
  throw new Error(`Could not extract ${basename(archive)}. Install unzip or tar.${errors.length ? ` (${errors.join("; ")})` : ""}`)
}

function locateBinary(root: string, cmd: string): string {
  const expected = join(root, cmd.replace(/^\.\//, ""))
  if (existsSync(expected)) return expected
  const wanted = basename(cmd)
  const queue = [root]
  while (queue.length) {
    const directory = queue.shift()!
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) queue.push(path)
      else if (entry.name === wanted) return path
    }
  }
  throw new Error(`Archive does not contain ${cmd}`)
}

function makeExecutable(path: string): void {
  if (process.platform === "win32") return
  const queue = [dirname(path)]
  while (queue.length) {
    const directory = queue.shift()!
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const candidate = join(directory, entry.name)
        if (entry.isDirectory()) {
          queue.push(candidate)
          continue
        }
        if (entry.name === basename(path) || entry.name === "localharness_external") {
          try {
            chmodSync(candidate, 0o755)
          } catch {
            // Ignore.
          }
        }
      }
    } catch {
      // Keep going; extraction tools normally preserve the mode.
    }
  }
}

export async function install(options: InstallOptions = {}): Promise<InstalledAcp> {
  const home = options.home || installHome()
  const log = options.log || (() => {})
  const platform = options.platform || platformKey()
  const registryUrl = options.registryUrl || process.env.ANTIGRAVITY_ACP_REGISTRY || REGISTRY_URL
  const agent = await latestAgent(registryUrl)
  const binary = agent.distribution?.binary?.[platform]
  if (!binary) throw new Error(`Antigravity ACP ${agent.version} has no binary for ${platform}`)
  const current = installedInfo(home)

  if (current && current.version === agent.version && current.platform === platform && !options.force) {
    log(`Antigravity ACP ${agent.version} is already installed: ${current.binary}`)
    return current
  }
  if (options.check) {
    const next = current ? compareVersions(agent.version, current.version) > 0 : true
    log(current
      ? `Installed ${current.version}; latest ${agent.version}${next ? " (update available)" : " (up to date)"}`
      : `Not installed; latest ${agent.version}`)
    return current || {
      version: agent.version,
      platform,
      binary: "",
      args: [],
      sha256: binary.sha256,
      archive: binary.archive,
      installedAt: "",
    }
  }

  const args = (binary.args || []).filter((arg) => arg !== "--uid=")
  const result: InstalledAcp = {
    version: agent.version,
    platform,
    binary: "",
    args,
    sha256: binary.sha256,
    archive: binary.archive,
    installedAt: new Date().toISOString(),
  }
  if (options.dryRun) {
    log(`Would install Antigravity ACP ${agent.version} for ${platform} to ${home}`)
    return result
  }

  mkdirSync(home, { recursive: true })
  const work = mkdtempSync(join(home, ".install-"))
  try {
    const archive = options.archive ? resolve(options.archive) : join(work, "archive.zip")
    if (!options.archive) await download(binary.archive, archive, log)
    const digest = await sha256(archive)
    if (digest.toLowerCase() !== binary.sha256.toLowerCase()) {
      throw new Error(`Archive checksum mismatch: expected ${binary.sha256}, got ${digest}`)
    }
    const extracted = join(work, "extracted")
    extractZip(archive, extracted)
    const binaryPath = locateBinary(extracted, binary.cmd)
    makeExecutable(binaryPath)

    const versions = join(home, "versions")
    const target = join(versions, agent.version)
    mkdirSync(versions, { recursive: true })
    rmSync(target, { recursive: true, force: true })
    renameSync(extracted, target)
    const installed = join(target, binaryPath.slice(extracted.length + 1))

    result.binary = installed
    const temporary = `${currentJson(home)}.tmp`
    writeFileSync(temporary, JSON.stringify(result, null, 2))
    rmSync(currentJson(home), { force: true })
    renameSync(temporary, currentJson(home))
    for (const entry of readdirSync(versions)) {
      if (entry === agent.version) continue
      try {
        rmSync(join(versions, entry), { recursive: true, force: true })
      } catch {
        // Windows may keep an older running binary mapped; leave it for the next update.
      }
    }
    log(`Installed Antigravity ACP ${agent.version}: ${installed}`)
    return result
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function parseArgs(argv: string[]): { options: InstallOptions; help: boolean } {
  const options: InstallOptions = {}
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") help = true
    else if (arg === "--force" || arg === "-f") options.force = true
    else if (arg === "--check") options.check = true
    else if (arg === "--dry-run") options.dryRun = true
    else if (arg === "--update") options.force = false
    else if (arg === "--home") options.home = argv[++i]
    else if (arg === "--registry") options.registryUrl = argv[++i]
    else if (arg === "--archive") options.archive = argv[++i]
    else if (arg === "--platform") options.platform = argv[++i]
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return { options, help }
}

async function main(): Promise<void> {
  const { options, help } = parseArgs(process.argv.slice(2))
  if (help) {
    console.log(`Usage: tsx src/install.ts [--check] [--force] [--dry-run] [--home <dir>] [--registry <url>] [--archive <file>] [--platform <key>]

Installs or updates Google's official Antigravity ACP server for this platform.
The archive is downloaded from the Agent Client Protocol registry and its SHA-256 is verified.
The plugin automatically prefers the installed binary under OPENCODE_ANTIGRAVITY_HOME
(default: ~/.local/share/opencode-antigravity-acp).`)
    return
  }
  const result = await install({ ...options, log: (line) => console.error(line) })
  console.log(JSON.stringify(result, null, 2))
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ""
if (entry && import.meta.url === entry) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
