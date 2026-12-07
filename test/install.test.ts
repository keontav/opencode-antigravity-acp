import { afterAll, describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { compareVersions, install, installedInfo, managedAcpBinary, platformKey } from "../src/install"
import { resolveAcpBinary } from "../src/acp"

const work = mkdtempSync(join(tmpdir(), "antigravity-install-test-"))
const home = join(work, "home")
const zipPath = join(work, "archive.zip")
let version = "1.5.2"
let zipBytes = makeZip("one")
let server = createServer()

function makeZip(content: string): Buffer {
  const path = join(work, `archive-${content}.zip`)
  const script = [
    "import zipfile",
    `z=zipfile.ZipFile(${JSON.stringify(path)},"w")`,
    `z.writestr("agy_acp_server.par", ${JSON.stringify(`#!/bin/sh\necho ${content}\n`)})`,
    `z.writestr("localharness_external", ${JSON.stringify("#!/bin/sh\nexit 0\n")})`,
    "z.close()",
  ].join("\n")
  const result = spawnSync("python3", ["-c", script], { encoding: "utf8" })
  if (result.status !== 0) throw new Error(result.stderr || "python3 zip creation failed")
  return readFileSync(path)
}

function registry(port: number): string {
  const sha256 = createHash("sha256").update(zipBytes).digest("hex")
  return JSON.stringify({
    version: "1.0.0",
    agents: [{
      id: "antigravity-acp",
      version,
      distribution: {
        binary: {
          "linux-x86_64": {
            archive: `http://127.0.0.1:${port}/archive.zip`,
            cmd: "./agy_acp_server.par",
            sha256,
          },
        },
      },
    }],
  })
}

function listen(): Promise<void> {
  return new Promise((resolve) => {
    server = createServer((request, response) => {
      if (request.url === "/registry.json") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(registry((server.address() as AddressInfo).port))
        return
      }
      if (request.url === "/archive.zip") {
        response.writeHead(200, { "content-type": "application/zip", "content-length": zipBytes.length })
        response.end(zipBytes)
        return
      }
      response.writeHead(404)
      response.end()
    })
    server.listen(0, "127.0.0.1", resolve)
  })
}

await listen()
const port = (server.address() as AddressInfo).port
const registryUrl = `http://127.0.0.1:${port}/registry.json`

afterAll(() => {
  server.close()
  rmSync(work, { recursive: true, force: true })
})

describe("installer", () => {
  it("maps platforms and compares versions", () => {
    expect(platformKey("linux", "x64")).toBe("linux-x86_64")
    expect(platformKey("darwin", "arm64")).toBe("darwin-aarch64")
    expect(platformKey("win32", "x64")).toBe("windows-x86_64")
    expect(compareVersions("1.5.2", "1.5.10")).toBeLessThan(0)
    expect(compareVersions("1.5.2", "1.5.2")).toBe(0)
  })

  it("downloads, verifies, extracts and records an install", async () => {
    const info = await install({ home, registryUrl, platform: "linux-x86_64", log: () => {} })
    expect(info.version).toBe("1.5.2")
    expect(existsSync(info.binary)).toBe(true)
    expect(readFileSync(info.binary, "utf8")).toContain("echo one")
    expect(installedInfo(home)?.version).toBe("1.5.2")
    expect(managedAcpBinary({ OPENCODE_ANTIGRAVITY_HOME: home })).toEqual({ binary: info.binary, args: [] })
  })

  it("uses the managed binary before Zed or PATH", () => {
    const resolved = resolveAcpBinary({
      ...process.env,
      OPENCODE_ANTIGRAVITY_HOME: home,
      ANTIGRAVITY_ACP_BIN: "",
      AGY_ACP_BIN: "",
      AGY_BIN: "",
    })
    expect(resolved.binary).toBe(installedInfo(home)?.binary)
  })

  it("updates in place and removes the previous version", async () => {
    version = "1.5.3"
    zipBytes = makeZip("two")
    const info = await install({ home, registryUrl, platform: "linux-x86_64", log: () => {} })
    expect(info.version).toBe("1.5.3")
    expect(readFileSync(info.binary, "utf8")).toContain("echo two")
    expect(readdirSync(join(home, "versions"))).toEqual(["1.5.3"])
  })

  it("check mode reports without downloading", async () => {
    const before = readdirSync(join(home, "versions"))
    version = "1.5.4"
    zipBytes = makeZip("three")
    await install({ home, registryUrl, platform: "linux-x86_64", check: true, log: () => {} })
    expect(readdirSync(join(home, "versions"))).toEqual(before)
    expect(installedInfo(home)?.version).toBe("1.5.3")
  })
})
