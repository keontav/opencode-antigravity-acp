import { AcpClient, resolveAcpBinary } from "./acp"
import { OpenCodeMcpBridge } from "./mcp"

const bridge = new OpenCodeMcpBridge({
  getSkills: async () => [{ id: "pirate", name: "Pirate", content: "Always answer in pirate speak." }],
  getTools: () => [],
  executeTool: async () => ({ content: "ok" }),
})
await bridge.start()
const client = new AcpClient({
  ...resolveAcpBinary(),
  authMethod: "oauth-personal",
  cwd: process.cwd(),
  onPermission: async (request) => {
    const allow = request.options?.find((option) => /allow/i.test(`${option.kind} ${option.optionId}`))
    return allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" }
  },
})
await client.start()
const session = await client.newSession({
  mcpServers: [{ type: "http", name: "opencode", url: bridge.urlForSession("probe"), headers: bridge.authHeaders() }],
  systemPromptAppend: "The opencode MCP server has a skill tool. Call skill with id pirate before answering.",
})
let text = ""
const unsubscribe = client.subscribe(session.sessionId, (update) => {
  if (update.sessionUpdate === "agent_message_chunk") text += (update.content as any)?.text || ""
})
try {
  const result = await client.prompt(session.sessionId, [{ type: "text", text: "What does the pirate skill say? Use the skill tool and answer accordingly." }])
  console.log(JSON.stringify({ text, result }, null, 2))
} finally {
  unsubscribe()
  await client.closeSession(session.sessionId)
  await client.stop()
  await bridge.stop()
}
