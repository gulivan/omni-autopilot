import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Billing } from "./billing.ts";
import { openDb, Store, type UsageKind } from "./db.ts";
import { runway } from "./forecast.ts";
import { buildMcpServer } from "./mcp.ts";
import { seedHistory } from "./seed.ts";
import { startSimulation, stopSimulation, simulationState } from "./simulate.ts";
import { approvalPage, dashboardPage } from "./web.ts";
import { YooKassaMcp } from "./yookassa.ts";

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) {
    console.error(`${k} is not set`);
    process.exit(1);
  }
  return v;
};

const PORT = Number(env("PORT", "8790"));
const HOST = env("HOST", "127.0.0.1");
const PUBLIC_URL = env("PUBLIC_URL", `http://127.0.0.1:${PORT}`).replace(/\/$/, "");
const DB_PATH = env("DB_PATH", "autopilot.db");
const INGEST_SECRET = process.env.AUTOPILOT_INGEST_SECRET ?? "";

const store = new Store(openDb(DB_PATH));
const yk = new YooKassaMcp(env("YOOKASSA_MCP_URL", "https://mcp.yookassa.ru/hackathon"), env("YOOKASSA_MCP_TOKEN"));
const billing = new Billing(
  store,
  yk,
  { taxSystemCode: Number(env("RECEIPT_TAX_SYSTEM_CODE", "1")), vatCode: Number(env("RECEIPT_VAT_CODE", "1")) },
  PUBLIC_URL,
);

// Demo account: one user whose agents connect with an omni_ key.
const DEMO_KEY_FILE = env("DEMO_KEY_FILE", ".demo-key");
if (!store.firstUser()) {
  const key = `omni_${crypto.randomUUID().replaceAll("-", "")}`;
  const user = store.createUser({ name: "Демо", email: env("DEMO_EMAIL", "demo@example.com"), apiKey: key, balanceKop: 0 });
  seedHistory(store, user.id);
  store.setBalance(user.id, Number(env("DEMO_BALANCE_RUB", "350")) * 100);
  await Bun.write(DEMO_KEY_FILE, key + "\n");
  (await import("node:fs")).chmodSync(DEMO_KEY_FILE, 0o600);
  console.log(`demo user created; key written to ${DEMO_KEY_FILE}`);
}
const demoUser = () => store.firstUser()!;

function bearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1]! : null;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

function state() {
  const u = store.user(demoUser().id);
  const r = runway(store, u.id);
  const since = new Date(Date.now() - 6 * 3600e3).toISOString();
  const usage = store.usageSince(u.id, since);
  const buckets = new Array(36).fill(0) as number[];
  const start = Date.now() - 6 * 3600e3;
  for (const row of usage) {
    const i = Math.min(35, Math.floor((Date.parse(row.created_at) - start) / 600e3));
    if (i >= 0) buckets[i]! += row.cost_kop;
  }
  return {
    user: { name: u.name, email: u.email, balance_kop: u.balance_kop, autopay_enabled: !!u.autopay_enabled, autopay_limit_kop: u.autopay_limit_kop, card: u.autopay_method_title, has_card: !!u.autopay_method_id },
    autopay_spent_kop: store.autopaySpentThisMonth(u.id),
    runway: r,
    burn: buckets,
    topups: store.topUps(u.id, 8).map((t) => ({ id: t.id, kind: t.kind, amount_kop: t.amount_kop, refunded_kop: t.refunded_kop, status: t.status, receipt_status: t.receipt_status, url: t.url, reason: t.reason, created_at: t.created_at, cart: JSON.parse(t.cart_json) })),
    approvals: store.approvals(u.id, 6),
    refunds: store.refunds(u.id, 5),
    events: store.events(u.id, 12),
    simulation: simulationState(),
  };
}

async function handleMcp(req: Request): Promise<Response> {
  const key = bearer(req);
  const user = key ? store.userByKey(key) : null;
  if (!user)
    return json({ jsonrpc: "2.0", error: { code: -32001, message: "Нужен ключ OmniRouter: передайте его в заголовке Authorization: Bearer omni_…" }, id: null }, 401);
  // Stateless: a fresh server per request, scoped to the authenticated user.
  const server = buildMcpServer(store, billing, user);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    void server.close();
  }
}

Bun.serve({
  port: PORT,
  hostname: HOST,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === "/mcp") return await handleMcp(req);
      if (p === "/" && req.method === "GET") return new Response(dashboardPage(), { headers: { "content-type": "text/html; charset=utf-8" } });
      if (p === "/api/state") return json(state());

      if (p === "/api/autopay" && req.method === "POST") {
        const b = (await req.json()) as { enabled?: boolean; limit_rub?: number };
        store.setAutopay(demoUser().id, !!b.enabled, Math.round((b.limit_rub ?? 0) * 100));
        store.log(demoUser().id, "autopay", b.enabled ? `Автопополнение включено, лимит ${b.limit_rub} ₽ в месяц` : "Автопополнение выключено");
        return json({ ok: true });
      }
      if (p === "/api/sync" && req.method === "POST") {
        await billing.syncPending();
        return json({ ok: true });
      }
      if (p === "/api/simulate" && req.method === "POST") {
        const b = (await req.json()) as { action: "start" | "stop"; model?: string; speed?: number };
        if (b.action === "start") startSimulation(store, demoUser().id, b.model ?? "opus", b.speed ?? 1);
        else stopSimulation();
        return json({ ok: true });
      }
      // OmniRouter pushes metered usage here (server to server).
      if (p === "/api/usage" && req.method === "POST") {
        if (!INGEST_SECRET || req.headers.get("x-autopilot-secret") !== INGEST_SECRET) return json({ error: "forbidden" }, 403);
        const b = (await req.json()) as { api_key_hash?: string; session_id: string; kind: UsageKind; model: string; units: number; cost_kop: number };
        const u = demoUser();
        store.recordUsage({ user_id: u.id, session_id: b.session_id, kind: b.kind, model: b.model, units: b.units, input_tokens: 0, output_tokens: 0, cost_kop: Math.round(b.cost_kop) });
        return json({ ok: true });
      }

      const m = /^\/approve\/(apr_[a-f0-9]{32})$/.exec(p);
      if (m) {
        const id = m[1]!;
        if (req.method === "POST") {
          const form = await req.formData();
          if (form.get("decision") === "approve") await billing.approve(id);
          else await billing.reject(id);
          return Response.redirect(`${PUBLIC_URL}/approve/${id}`, 303);
        }
        const a = store.approval(id);
        if (!a) return new Response("Не найдено", { status: 404 });
        return new Response(approvalPage(a), { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      return new Response("Not found", { status: 404 });
    } catch (err) {
      console.error("request failed", p, err instanceof Error ? err.message.slice(0, 200) : "");
      return json({ error: "internal" }, 500);
    }
  },
});

// Payments are confirmed on YooKassa's page; poll pending ones so the balance updates without the agent asking.
setInterval(() => void billing.syncPending(), 8000);

console.log(`Omni Autopilot on http://${HOST}:${PORT} (MCP at /mcp)`);
