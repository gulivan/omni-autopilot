// Calls the Omni Billing MCP the way a coding agent would.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const url = process.argv[2] ?? "http://127.0.0.1:8790/mcp";
const key = (await Bun.file(process.argv[3] ?? ".demo-key").text()).trim();
const c = new Client({ name: "probe", version: "0" });
await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
const tools = await c.listTools();
console.log("tools:", tools.tools.map((t) => t.name).join(", "));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r: any = await c.callTool({ name, arguments: args });
  console.log(`\n### ${name}${r.isError ? " (error)" : ""}\n` + r.content.map((x: any) => x.text).join("\n"));
  return r;
};
const steps = process.argv.slice(4);
if (steps.length === 0 || steps.includes("basic")) {
  await call("get_balance");
  await call("estimate_task", { steps: 100, model: "claude-opus", images: 10, video_seconds: 30 });
  await call("get_spending", { period: "week" });
  await call("request_refund", { amount_rub: 100 });
}
if (steps.includes("topup")) {
  const r = await call("request_top_up", { reason: "Рефакторинг и промо-ролик" });
  const id = r.structuredContent?.topup_id;
  if (id) await call("check_payment", { topup_id: id });
}
await c.close();
