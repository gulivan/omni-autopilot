import { describe, expect, test } from "bun:test";
import { ActionableError, Billing } from "../src/billing.ts";
import { openDb, Store } from "../src/db.ts";
import { estimatePlan, runway, stats } from "../src/forecast.ts";
import type { InvoiceResult, PaymentResult, PaymentsGateway, RefundResult } from "../src/yookassa.ts";

class FakeGateway implements PaymentsGateway {
  invoices = new Map<string, InvoiceResult>();
  payments = new Map<string, PaymentResult>();
  refunds: RefundResult[] = [];
  calls: { tool: string; args: any }[] = [];
  private n = 0;
  autopayStatus = "succeeded";

  async createInvoice(input: any) {
    this.calls.push({ tool: "create_invoice", args: input });
    const id = `in-${++this.n}`;
    const inv = { id, status: "pending", amount: input.amount, url: `https://pay/${id}` };
    this.invoices.set(id, inv);
    return inv;
  }
  async getInvoice(id: string) {
    return this.invoices.get(id)!;
  }
  async createPayment(input: any) {
    this.calls.push({ tool: "create_payment", args: input });
    const id = `pay-${++this.n}`;
    const p: PaymentResult = input.payment_method_id
      ? { id, status: this.autopayStatus, amount: input.amount, payment_method_id: input.payment_method_id }
      : { id, status: "pending", amount: input.amount, confirmation_url: `https://pay/${id}` };
    this.payments.set(id, p);
    return p;
  }
  async getPayment(id: string) {
    return this.payments.get(id)!;
  }
  async createRefund(input: any) {
    this.calls.push({ tool: "create_refund", args: input });
    const r = { id: `ref-${++this.n}`, payment_id: input.payment_id, status: "succeeded", amount: input.amount, created_at: "" };
    this.refunds.push(r);
    return r;
  }
  async getReceipts() {
    return [{ id: "rc", type: "payment", status: "succeeded" }];
  }
  async listPayments() {
    return [];
  }
  async listRefunds() {
    return [];
  }
  /** Simulates the user paying on YooKassa's page. */
  pay(id: string) {
    const inv = this.invoices.get(id);
    if (inv) {
      inv.status = "succeeded";
      inv.payment_details = { id: `pay-of-${id}`, status: "succeeded" };
      return;
    }
    const p = this.payments.get(id)!;
    p.status = "succeeded";
    p.payment_method_id = `pm-${id}`;
  }
}

function setup(balanceRub = 100) {
  const store = new Store(openDb(":memory:"));
  const user = store.createUser({ name: "t", email: "t@example.com", apiKey: "omni_test", balanceKop: balanceRub * 100 });
  const yk = new FakeGateway();
  const billing = new Billing(store, yk, { taxSystemCode: 1, vatCode: 1 }, "http://localhost");
  return { store, user, yk, billing };
}

function addSteps(store: Store, userId: string, n: number, kop: number, model = "opus", session = "s1") {
  for (let i = 0; i < n; i++)
    store.recordUsage({ user_id: userId, session_id: session, kind: "text", model, units: 1, input_tokens: 0, output_tokens: 0, cost_kop: kop });
}

describe("forecast", () => {
  test("stats percentiles", () => {
    const s = stats([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])!;
    expect(s.p50).toBe(6);
    expect(s.p90).toBe(9);
    expect(s.mean).toBe(5.5);
  });

  test("uses the user's own step history and reports coverage", () => {
    const { store, user } = setup(0);
    addSteps(store, user.id, 20, 1000); // 10 ₽ per step
    store.setBalance(user.id, 30_000); // 300 ₽
    const e = estimatePlan(store, user.id, { text: [{ steps: 100, model: "opus" }] });
    expect(e.midKop).toBe(100_000);
    expect(e.coverage).toBeCloseTo(0.3);
    expect(e.shortfallHighKop).toBe(70_000);
    expect(e.suggestedTopUpKop).toBe(70_000);
    expect(e.lines[0]!.basis).toContain("история");
  });

  test("media is priced by tariff and adds to text", () => {
    const { store, user } = setup(10_000);
    const e = estimatePlan(store, user.id, { images: [{ count: 10 }], video: [{ seconds: 30 }] });
    expect(e.lowKop).toBe(e.highKop);
    expect(e.lowKop).toBe(10 * 1000 + 30 * 900);
    expect(e.suggestedTopUpKop).toBe(0);
  });

  test("runway from the last hour of spend", () => {
    const { store, user } = setup(0);
    addSteps(store, user.id, 10, 1000); // 100 ₽ in the last hour
    store.setBalance(user.id, 20_000); // 200 ₽
    const r = runway(store, user.id);
    expect(r.hoursLeft).toBeCloseTo(2);
  });
});

describe("billing", () => {
  test("invoice cart sums to the amount and carries a matching receipt", async () => {
    const { store, user, yk, billing } = setup(0);
    addSteps(store, user.id, 20, 1000);
    const e = estimatePlan(store, user.id, { text: [{ steps: 50, model: "opus" }], images: [{ count: 10 }] });
    const out = await billing.requestTopUp(user.id, { amountKop: e.suggestedTopUpKop, reason: "test", method: "link", estimate: e });
    expect(out.kind).toBe("created");
    const call = yk.calls.find((c) => c.tool === "create_invoice")!.args;
    const cartSum = call.cart.reduce((a: number, c: any) => a + Math.round(Number(c.price.value) * 100), 0);
    const receiptSum = call.receipt.items.reduce((a: number, c: any) => a + Math.round(Number(c.amount.value) * 100), 0);
    expect(cartSum).toBe(e.suggestedTopUpKop);
    expect(receiptSum).toBe(e.suggestedTopUpKop);
    expect(call.receipt.customer.email).toBe("t@example.com");
  });

  test("a paid invoice is credited exactly once", async () => {
    const { store, user, yk, billing } = setup(0);
    const out = await billing.requestTopUp(user.id, { amountKop: 50_000, reason: "x", method: "link" });
    if (out.kind !== "created") throw new Error("expected invoice");
    yk.pay(out.topUp.yk_id);
    await billing.sync(out.topUp.id);
    await billing.sync(out.topUp.id);
    await billing.syncPending();
    expect(store.user(user.id).balance_kop).toBe(50_000);
    expect(store.topUp(out.topUp.id)!.receipt_status).toBe("succeeded");
  });

  test("rejects amounts below the minimum with an instruction", async () => {
    const { user, billing } = setup();
    await expect(billing.requestTopUp(user.id, { amountKop: 500, reason: "x", method: "link" })).rejects.toBeInstanceOf(ActionableError);
  });

  test("saved card: charges within the limit, asks for approval above it", async () => {
    const { store, user, yk, billing } = setup(0);
    const first = await billing.requestTopUp(user.id, { amountKop: 20_000, reason: "save", method: "save_card" });
    if (first.kind !== "created") throw new Error("expected payment");
    yk.pay(first.topUp.yk_id);
    await billing.sync(first.topUp.id);
    expect(store.user(user.id).autopay_method_id).toBeTruthy();

    await expect(billing.requestTopUp(user.id, { amountKop: 30_000, reason: "x", method: "saved_card" })).rejects.toBeInstanceOf(ActionableError);

    store.setAutopay(user.id, true, 50_000);
    const ok = await billing.requestTopUp(user.id, { amountKop: 30_000, reason: "x", method: "saved_card" });
    expect(ok.kind).toBe("charged");
    expect(store.user(user.id).balance_kop).toBe(50_000);

    const over = await billing.requestTopUp(user.id, { amountKop: 30_000, reason: "y", method: "saved_card" });
    expect(over.kind).toBe("needs_approval");
    expect(store.user(user.id).balance_kop).toBe(50_000);
    if (over.kind !== "needs_approval") return;
    await billing.approve(over.approval.id);
    await billing.approve(over.approval.id); // second click does nothing
    expect(store.user(user.id).balance_kop).toBe(80_000);
    expect(yk.calls.filter((c) => c.args.payment_method_id).length).toBe(2);
  });

  test("refund needs approval, is capped by balance, and never repeats", async () => {
    const { store, user, yk, billing } = setup(0);
    const out = await billing.requestTopUp(user.id, { amountKop: 50_000, reason: "x", method: "link" });
    if (out.kind !== "created") throw new Error("expected invoice");
    yk.pay(out.topUp.yk_id);
    await billing.sync(out.topUp.id);
    addSteps(store, user.id, 10, 1000); // spend 100 ₽, 400 ₽ left

    expect(() => billing.requestRefund(user.id, 45_000, "")).toThrow(ActionableError);
    const { approval } = billing.requestRefund(user.id, 30_000, "done early");
    expect(yk.refunds.length).toBe(0);
    await billing.approve(approval.id);
    await billing.approve(approval.id);
    expect(yk.refunds.length).toBe(1);
    expect(yk.refunds[0]!.payment_id).toBe(`pay-of-${out.topUp.yk_id}`);
    expect(store.user(user.id).balance_kop).toBe(10_000);
    expect(store.topUp(out.topUp.id)!.refunded_kop).toBe(30_000);
  });

  test("rejected approval does not move money", async () => {
    const { store, user, yk, billing } = setup(0);
    const out = await billing.requestTopUp(user.id, { amountKop: 50_000, reason: "x", method: "link" });
    if (out.kind !== "created") throw new Error("expected invoice");
    yk.pay(out.topUp.yk_id);
    await billing.sync(out.topUp.id);
    const { approval } = billing.requestRefund(user.id, 10_000, "");
    await billing.reject(approval.id);
    await billing.approve(approval.id);
    expect(yk.refunds.length).toBe(0);
    expect(store.user(user.id).balance_kop).toBe(50_000);
  });
});
