# opencode-antigravity-acp

OpenCode v2 provider for Google's Antigravity ACP server. It uses the same `agy_acp_server.par` as Zed and supports streaming, thinking variants, OpenCode skills, plugin tools, and MCP servers.

> Unofficial. Google's Antigravity terms restrict third-party clients, including OpenCode. Using `oauth-personal` may result in account suspension. Prefer `gemini-api-key` or `agent-platform` when available.

## Install

Add the checkout to `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/to/opencode-antigravity-acp",
      "options": {
        "skills": true,
        "tools": true,
        "autoApprove": false,
        "debug": false
      }
    }
  ]
}
```

Run `/reload` in the TUI if the provider does not appear immediately.

## Install the ACP server

The plugin can install and update Google's official Antigravity ACP archive from the Agent Client Protocol registry:

```sh
bun run install-acp
```

It downloads the archive for this platform, verifies its SHA-256, installs it under `~/.local/share/opencode-antigravity-acp`, and writes `current.json`. The plugin prefers that binary automatically. Running the command again updates an existing install.

```sh
bun run install-acp --check    # show installed vs latest
bun run install-acp --force    # reinstall the current version
bun run install-acp --dry-run  # print the target without downloading
```

Without Bun, use `npx tsx src/install.ts`. Options: `--home <dir>`, `--registry <url>`, `--archive <file>` (install from a local zip), `--platform <key>`. Environment: `OPENCODE_ANTIGRAVITY_HOME` and `ANTIGRAVITY_ACP_REGISTRY`.

The archive is Google's own `agy_acp_server.par`/`localharness_external` release, subject to the Antigravity terms above.

## Models

The provider is named **Google**. Its internal ID is `google-acp`, so it does not conflict with OpenCode's native Google provider.

```text
google-acp/gemini-3.8-flash
google-acp/gemini-4-hydrogen
```

Thinking levels are model variants:

```sh
opencode run --model 'google-acp/gemini-3.8-flash#high' "Hello"
```

The plugin discovers models and variants from ACP. Without an explicit variant, it uses the server's default.

## Sessions and attachments

ACP sessions are resumed when OpenCode continues a stored conversation and the prompt history still matches; otherwise a new session is created with a text handoff. Switching between the plan and build agents recreates the ACP session, because ACP fixes the agent prompt when the session is created.

PDF and text attachments are supported. PDFs are sent as local resource links and text files are inlined into the prompt.

## Authentication

Auth methods:

- `oauth-personal` (default, uses `~/.gemini/antigravity-acp`)
- `oauth-business`
- `gemini-api-key` (requires `GEMINI_API_KEY`)
- `agent-platform`

Set `authMethod` in plugin options or `ANTIGRAVITY_ACP_AUTH_METHOD`.

Server lookup order:

1. `ANTIGRAVITY_ACP_BIN` or `AGY_ACP_BIN`
2. Installer-managed binary under `OPENCODE_ANTIGRAVITY_HOME` (default `~/.local/share/opencode-antigravity-acp`)
3. `AGY_BIN`
4. Zed's registry under `~/.local/share/zed/external_agents/registry/antigravity-acp/`
5. `agy` on `PATH`, `~/.local/bin/agy`, or `~/bin/agy`

Direct `.par` launches use no arguments, except installer-recorded arguments other than `--uid=`. CLI launches use `agy acp --stdio --process-per-session`.

## Skills and tools

OpenCode skills are included in the ACP system prompt and exposed through:

- `skills_list`
- `skill`

With `tools: true`, OpenCode and plugin tools are exposed as `oc_<tool-id>` MCP tools. Execution uses OpenCode's tool implementation and permission checks. Native ACP shell and file tools remain available, with permission requests forwarded to OpenCode.

## MCP servers

Enabled servers from `mcp.servers` are passed into ACP sessions. Local stdio servers and remote HTTP servers with static headers are supported. OpenCode-managed OAuth tokens are not forwarded.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `binary` | auto | Path to `agy_acp_server.par` |
| `args` | `[]` | Arguments for a direct binary |
| `authMethod` | `oauth-personal` | ACP auth method |
| `skills` | `true` | Expose OpenCode skills over MCP |
| `tools` | `true` | Bridge OpenCode and plugin tools |
| `autoApprove` | `false` | Auto-approve permission checks |
| `mode` | `yolo` with `autoApprove`, else `default` | ACP session mode: `default`, `auto_edit`, or `yolo` |
| `promptTimeoutMs` | `0` (no limit) | Cap on a single ACP prompt in milliseconds |
| `systemPrompt` | none | Extra ACP system prompt text |
| `debug` | `false` | Log ACP stderr and lifecycle events |

Environment overrides: `ANTIGRAVITY_ACP_BIN`, `AGY_ACP_BIN`, `ANTIGRAVITY_ACP_AUTH_METHOD`, `ANTIGRAVITY_ACP_AUTO_APPROVE`, `ANTIGRAVITY_ACP_MODE`, `ANTIGRAVITY_ACP_PROMPT_TIMEOUT_MS`, and `ANTIGRAVITY_ACP_DEBUG`.

## Development

```sh
bun install
bun run typecheck
bun test
bun run probe
bun run src/probe-mcp.ts
```

The probes use the local Antigravity server and may consume account quota.

## Authors

- **HungerG Free** — author
- **OpenCode** — co-author
