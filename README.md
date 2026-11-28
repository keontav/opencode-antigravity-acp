# opencode-antigravity-acp

An OpenCode v2 plugin that exposes Google's official **Antigravity ACP** agent as an OpenCode provider.

- Uses the same `agy_acp_server.par` that Zed downloads.
- Discovers the live Antigravity model catalog.
- Streams text, reasoning, native tool activity, and token usage.
- Adds OpenCode skills through an MCP `skill` tool.
- Bridges OpenCode and plugin tools through MCP (`oc_*` tools), with OpenCode permission checks.
- Passes configured OpenCode MCP servers through to ACP.
- Keeps one stateful ACP conversation per primary OpenCode session; title and other auxiliary requests use short-lived sessions.

> **Important terms-of-service warning:** Google's Antigravity terms restrict use with third-party clients and have specifically mentioned OpenCode. Using `oauth-personal` through this integration can put your account at risk of suspension. `gemini-api-key` or `agent-platform` authentication is the safer path when available. This project is unofficial and is not affiliated with Google or OpenCode.

## Install

This checkout is ready to load as a local OpenCode plugin:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/path/to/opencode-antigravity-acp"
  ]
}
```

Or use the object form to set options:

```json
{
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

OpenCode watches config and reloads plugins. If the plugin does not appear immediately, run `/reload` in the TUI.

The provider is displayed as **Google** in OpenCode. Its unique internal id is `google-acp`, which prevents collisions with OpenCode's native Google provider. Thinking levels are exposed as OpenCode model variants rather than separate models:

```text
google-acp/gemini-3.8-flash
google-acp/gemini-4-hydrogen
```

Select a variant with OpenCode's `provider/model#variant` syntax:

```sh
opencode run --model 'google-acp/gemini-3.8-flash#high' "Hello"
```

Available variants are discovered from the ACP server. If no variant is selected, the plugin uses the server's recommended thinking level for that model.

Run `opencode models` to verify registration. The ACP-backed models use the `google-acp` provider id, while native Google models remain under the separate `google` provider id.

## Authentication and server discovery

The plugin looks for the ACP server in this order:

1. `ANTIGRAVITY_ACP_BIN` or `AGY_ACP_BIN` — direct path to `agy_acp_server.par`.
2. `AGY_BIN` — path to the `agy` CLI.
3. Zed's registry under `~/.local/share/zed/external_agents/registry/antigravity-acp/`.
4. `agy` on `PATH`, `~/.local/bin/agy`, or `~/bin/agy`.

Direct `.par` launches use no arguments. CLI launches use `agy acp --stdio --process-per-session`.

Supported auth methods:

- `oauth-personal` (default; uses `~/.gemini/antigravity-acp`)
- `oauth-business`
- `gemini-api-key` (requires `GEMINI_API_KEY`)
- `agent-platform`

Set the method with plugin option `authMethod` or `ANTIGRAVITY_ACP_AUTH_METHOD`.

## Skills

OpenCode skills are listed in the ACP system prompt. The agent can call:

- `skills_list` — list installed skill ids.
- `skill` — load the full instructions for a skill id.

Skill content comes from `ctx.skill.list()`, so normal OpenCode skill discovery and plugin-provided skills are included.

## OpenCode and plugin tools

When `tools` is enabled, tools available to the active OpenCode agent are exposed to ACP as MCP tools named `oc_<tool-id>`. This includes built-in tools and tools contributed by OpenCode plugins. The agent-specific snapshot is preferred, and the registered tool list fills in entries that OpenCode omits from that snapshot.

Tool execution goes through the OpenCode tool implementation and `ctx.permission.assert`. Permission rules therefore still apply. Set `autoApprove: true` only if you intentionally want to bypass those prompts.

Native Antigravity shell/file tools are also available. Native ACP permission requests are forwarded to OpenCode's permission system.

## Configured MCP servers

Enabled servers from OpenCode's `mcp.servers` configuration are passed into each ACP session. Local stdio servers and remote HTTP servers with static headers are supported. Disabled servers are skipped. OpenCode-managed OAuth tokens are not currently forwarded; use an unauthenticated server or static authorization header for pass-through.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `binary` | auto | Direct path to `agy_acp_server.par` |
| `args` | `[]` | Arguments for a direct binary |
| `authMethod` | `oauth-personal` | ACP authentication method |
| `skills` | `true` | Expose OpenCode skills over MCP |
| `tools` | `true` | Bridge OpenCode/plugin tools over MCP |
| `autoApprove` | `false` | Auto-approve permission checks |
| `systemPrompt` | none | Extra text appended to the ACP system prompt |
| `debug` | `false` | Log ACP stderr and lifecycle details |

Environment equivalents include `ANTIGRAVITY_ACP_BIN`, `AGY_ACP_BIN`, `ANTIGRAVITY_ACP_AUTH_METHOD`, `ANTIGRAVITY_ACP_AUTO_APPROVE`, and `ANTIGRAVITY_ACP_DEBUG`.

## Development

```sh
bun install
bun run typecheck
bun test
bun run probe
bun run src/probe-mcp.ts
```

The probes use the real local Antigravity server and may consume account quota.

## Authors

- **OpenCode** — coding agent and integration implementation.
- **HungerG Free** — AI model assistant and co-author.
