import { AcpClient, resolveAcpBinary } from "./acp"

const resolved = resolveAcpBinary()
const client = new AcpClient({
  ...resolved,
  authMethod: "oauth-personal",
  cwd: process.cwd(),
  debug: true,
  onLog: (level, message) => console.error(`[${level}] ${message}`),
  onPermission: async (request) => {
    const allow = request.options?.find((option) => /allow/i.test(`${option.kind} ${option.optionId}`))
    return allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" }
  },
})
await client.start()
console.error("new session")
const session = await client.newSession({ mcpServers: [], systemPromptAppend: "Reply tersely." })
console.error("session", session.sessionId, session.models)
console.error("set model")
const firstModel = session.models?.availableModels?.[0]
await client.setModel(session.sessionId, typeof firstModel === "string" ? firstModel : firstModel?.modelId || "gemini-3.8-flash-high")
console.error("model set")
let text = ""
const unsubscribe = client.subscribe(session.sessionId, (update) => {
  if (update.sessionUpdate === "agent_message_chunk") text += (update.content as any)?.text || ""
})
try {
  const result = await client.prompt(session.sessionId, [{ type: "text", text: "Reply with exactly ACP_OK and nothing else." }])
  console.log(JSON.stringify({ text, result }, null, 2))
} finally {
  unsubscribe()
  await client.closeSession(session.sessionId)
  await client.stop()
}
