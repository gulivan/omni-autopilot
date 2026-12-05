import { YooKassaMcp } from "../src/yookassa.ts";
const url = process.env.YOOKASSA_MCP_URL, token = process.env.YOOKASSA_MCP_TOKEN;
if (!url || !token) { console.log("YOOKASSA_MCP_URL/TOKEN missing"); process.exit(1); }
const yk = new YooKassaMcp(url, token);
const money = (v: string) => ({ value: v, currency: "RUB" as const });
const receipt = { customer: { email: "demo@example.com" }, internet: true, tax_system_code: 1,
  items: [{ description: "Пополнение баланса OmniRouter", quantity: 1, amount: money("10.00"), vat_code: 1, payment_subject: "service", payment_mode: "full_payment", measure: "piece" }] };
try {
  const inv = await yk.createInvoice({ amount: money("10.00"), expires_at: new Date(Date.now() + 3600e3).toISOString(),
    cart: [{ description: "Пополнение баланса OmniRouter", price: money("10.00"), quantity: 1 }], description: "smoke", receipt });
  console.log("invoice", inv.id, inv.status, inv.url ? "url ok" : "no url", JSON.stringify(Object.keys(inv)));
  const p = await yk.createPayment({ amount: money("10.00"), description: "smoke pay", receipt, save_payment_method: "required" });
  console.log("payment", p.id, p.status, p.confirmation_url ? "url ok" : "no url", JSON.stringify(Object.keys(p)));
  const list = await yk.listPayments({ limit: 3 });
  console.log("payments listed", list.length);
} catch (e: any) { console.log("failed:", e?.tool ?? "", String(e?.message ?? "").slice(0, 300)); process.exit(1); }
process.exit(0);
