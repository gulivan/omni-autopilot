import { newId, type Approval, type Store, type TopUp, type User } from "./db.ts";
import type { Estimate } from "./forecast.ts";
import { runway } from "./forecast.ts";
import { rub, toMoney } from "./tariffs.ts";
import type { PaymentsGateway, Receipt } from "./yookassa.ts";

export type ReceiptSettings = { taxSystemCode: number; vatCode: number };

export type CartLine = { description: string; amountKop: number };

export type TopUpMethod = "link" | "save_card" | "saved_card";

export type TopUpOutcome =
  | { kind: "created"; topUp: TopUp; payUrl: string | null; message: string }
  | { kind: "charged"; topUp: TopUp; message: string }
  | { kind: "needs_approval"; approval: Approval; approveUrl: string; message: string };

/** An error whose message tells the calling agent what to do next. */
export class ActionableError extends Error {}

const MIN_TOPUP_KOP = 10_000; // 100 ₽
const MAX_TOPUP_KOP = 5_000_000; // 50 000 ₽ per operation

export class Billing {
  constructor(
    private readonly store: Store,
    private readonly yk: PaymentsGateway,
    private readonly receipts: ReceiptSettings,
    private readonly publicUrl: string,
  ) {}

  private receipt(user: User, lines: CartLine[]): Receipt {
    return {
      customer: { email: user.email },
      internet: true,
      tax_system_code: this.receipts.taxSystemCode,
      items: lines.map((l) => ({
        description: l.description.slice(0, 128),
        quantity: 1,
        amount: toMoney(l.amountKop),
        vat_code: this.receipts.vatCode,
        payment_subject: "service",
        payment_mode: "full_payment",
        measure: "piece",
      })),
    };
  }

  /** Splits a top-up into cart lines proportional to the forecast, summing exactly to the amount. */
  cartFor(amountKop: number, estimate?: Estimate | null): CartLine[] {
    const lines = (estimate?.lines ?? []).filter((l) => l.highKop > 0);
    if (lines.length === 0) return [{ description: "Пополнение баланса OmniRouter", amountKop }];
    const total = lines.reduce((a, l) => a + l.highKop, 0);
    const out: CartLine[] = [];
    let left = amountKop;
    lines.forEach((l, i) => {
      const share = i === lines.length - 1 ? left : Math.round((amountKop * l.highKop) / total / 100) * 100;
      const kop = Math.max(0, Math.min(left, share));
      left -= kop;
      if (kop > 0) out.push({ description: `OmniRouter: ${l.label.toLowerCase()}`, amountKop: kop });
    });
    if (left > 0) out.push({ description: "OmniRouter: резерв", amountKop: left });
    return out;
  }

  private checkAmount(amountKop: number) {
    if (!Number.isFinite(amountKop) || amountKop < MIN_TOPUP_KOP)
      throw new ActionableError(`Минимальное пополнение ${rub(MIN_TOPUP_KOP)}. Увеличьте сумму и повторите.`);
    if (amountKop > MAX_TOPUP_KOP)
      throw new ActionableError(
        `За одну операцию можно пополнить не больше ${rub(MAX_TOPUP_KOP)}. Разбейте пополнение или уточните сумму у пользователя.`,
      );
  }

  private invoiceExpiry(userId: string): string {
    const now = Date.now();
    const r = runway(this.store, userId);
    const runsOut = r.runsOutAt ? Date.parse(r.runsOutAt) : NaN;
    // The invoice lives until the balance would run out, but at least an hour and at most three days.
    const target = Number.isFinite(runsOut) ? runsOut : now + 3 * 86400e3;
    return new Date(Math.min(now + 3 * 86400e3, Math.max(now + 3600e3, target))).toISOString();
  }

  async requestTopUp(
    userId: string,
    input: { amountKop: number; reason: string; method: TopUpMethod; estimate?: Estimate | null },
  ): Promise<TopUpOutcome> {
    const user = this.store.user(userId);
    const amountKop = Math.round(input.amountKop);
    this.checkAmount(amountKop);
    const reason = input.reason.trim().slice(0, 100) || "Пополнение баланса";
    const lines = this.cartFor(amountKop, input.estimate);

    if (input.method === "saved_card") {
      if (!user.autopay_enabled || !user.autopay_method_id)
        throw new ActionableError(
          "Автопополнение не включено: у пользователя нет сохранённой карты или он не разрешил списания. Вызовите request_top_up с method=\"save_card\", чтобы пользователь один раз оплатил и сохранил карту, или с method=\"link\" для обычной ссылки.",
        );
      const spent = this.store.autopaySpentThisMonth(userId);
      if (spent + amountKop > user.autopay_limit_kop) {
        const approval = this.createApproval(userId, "autopay_over_limit", { amountKop, reason, lines },
          `Списать ${rub(amountKop)} с карты ${user.autopay_method_title ?? ""} сверх месячного лимита (${rub(spent)} из ${rub(user.autopay_limit_kop)} уже использовано). Причина: ${reason}`);
        return {
          kind: "needs_approval",
          approval,
          approveUrl: this.approveUrl(approval.id),
          message: `Сумма превышает месячный лимит автопополнения (использовано ${rub(spent)} из ${rub(user.autopay_limit_kop)}). Покажите пользователю ссылку для подтверждения и не повторяйте списание сами.`,
        };
      }
      return this.chargeSavedCard(user, amountKop, reason, lines);
    }

    if (input.method === "save_card") {
      const p = await this.yk.createPayment({
        amount: toMoney(amountKop),
        description: `OmniRouter: ${reason}`.slice(0, 128),
        receipt: this.receipt(user, lines),
        save_payment_method: "required",
      });
      const topUp = this.saveTopUp(user.id, "payment", p.id, p.id, amountKop, p.status, p.confirmation_url ?? null, lines, reason);
      this.store.log(user.id, "topup", `Ссылка на оплату ${rub(amountKop)} с сохранением карты`);
      return {
        kind: "created",
        topUp,
        payUrl: p.confirmation_url ?? null,
        message: "Пользователь оплачивает по ссылке, карта сохранится для автопополнения в пределах лимита, который он задаст сам.",
      };
    }

    const inv = await this.yk.createInvoice({
      amount: toMoney(amountKop),
      expires_at: this.invoiceExpiry(userId),
      description: `OmniRouter: ${reason}`.slice(0, 128),
      cart: lines.map((l) => ({ description: l.description.slice(0, 128), price: toMoney(l.amountKop), quantity: 1 })),
      receipt: this.receipt(user, lines),
    });
    const topUp = this.saveTopUp(user.id, "invoice", inv.id, inv.payment_details?.id ?? null, amountKop, inv.status, inv.url ?? null, lines, reason);
    this.store.log(user.id, "topup", `Счёт на ${rub(amountKop)}: ${reason}`);
    return {
      kind: "created",
      topUp,
      payUrl: inv.url ?? null,
      message: "Покажите пользователю ссылку на счёт. После оплаты вызовите check_payment.",
    };
  }

  private async chargeSavedCard(
    user: User,
    amountKop: number,
    reason: string,
    lines: CartLine[],
  ): Promise<Extract<TopUpOutcome, { kind: "charged" }>> {
    const p = await this.yk.createPayment({
      amount: toMoney(amountKop),
      description: `OmniRouter автопополнение: ${reason}`.slice(0, 128),
      receipt: this.receipt(user, lines),
      payment_method_id: user.autopay_method_id!,
    });
    const topUp = this.saveTopUp(user.id, "autopay", p.id, p.id, amountKop, p.status, p.confirmation_url ?? null, lines, reason);
    this.store.log(user.id, "autopay", `Автопополнение ${rub(amountKop)} с карты ${user.autopay_method_title ?? ""}`);
    if (topUp.status === "succeeded") this.store.creditTopUp(topUp.id);
    return {
      kind: "charged",
      topUp: this.store.topUp(topUp.id)!,
      message:
        topUp.status === "succeeded"
          ? `Списано ${rub(amountKop)} с сохранённой карты, баланс пополнен.`
          : p.confirmation_url
            ? `Банк попросил пользователя подтвердить списание. Покажите ссылку: ${p.confirmation_url}`
            : "Списание с сохранённой карты отправлено. Проверьте статус через check_payment.",
    };
  }

  private saveTopUp(
    userId: string,
    kind: TopUp["kind"],
    ykId: string,
    ykPaymentId: string | null,
    amountKop: number,
    ykStatus: string,
    url: string | null,
    lines: CartLine[],
    reason: string,
  ): TopUp {
    const id = newId("top");
    this.store.insertTopUp({
      id,
      user_id: userId,
      kind,
      yk_id: ykId,
      yk_payment_id: ykPaymentId,
      amount_kop: amountKop,
      status: normalizeStatus(ykStatus),
      url,
      cart_json: JSON.stringify(lines),
      reason,
    });
    return this.store.topUp(id)!;
  }

  /** Pulls the latest state from YooKassa, credits the balance once, and records the receipt status. */
  async sync(topUpId: string): Promise<TopUp> {
    const t = this.store.topUp(topUpId);
    if (!t) throw new ActionableError("Пополнение не найдено. Проверьте topup_id из ответа request_top_up.");
    if (t.status === "pending") {
      if (t.kind === "invoice") {
        const inv = await this.yk.getInvoice(t.yk_id);
        const paid = inv.payment_details?.status === "succeeded" || inv.status === "succeeded";
        const status = paid ? "succeeded" : normalizeStatus(inv.status);
        this.store.updateTopUp(t.id, { status, yk_payment_id: inv.payment_details?.id ?? t.yk_payment_id });
      } else {
        const p = await this.yk.getPayment(t.yk_id);
        this.store.updateTopUp(t.id, { status: normalizeStatus(p.status) });
        // These payments were created with save_payment_method=required, so success means the method is saved.
        const methodId = p.payment_method_id ?? p.payment_method?.id;
        if (t.kind === "payment" && p.status === "succeeded" && methodId) {
          const user = this.store.user(t.user_id);
          this.store.saveMethod(t.user_id, methodId, p.payment_method?.title ?? "сохранённая карта");
          if (!user.autopay_enabled) this.store.log(t.user_id, "card", "Карта сохранена. Включите автопополнение и задайте лимит.");
        }
      }
    }
    const fresh = this.store.topUp(t.id)!;
    if (fresh.status === "succeeded" && this.store.creditTopUp(fresh.id)) {
      this.store.log(fresh.user_id, "credited", `Зачислено ${rub(fresh.amount_kop)}`);
    }
    if (fresh.status === "succeeded" && fresh.yk_payment_id && fresh.receipt_status !== "succeeded") {
      try {
        const receipts = await this.yk.getReceipts({ payment_id: fresh.yk_payment_id });
        const r = receipts.find((x) => x.type === "payment") ?? receipts[0];
        if (r) this.store.updateTopUp(fresh.id, { receipt_status: r.status });
      } catch {
        // Receipt status is informational; the payment itself is already settled.
      }
    }
    return this.store.topUp(t.id)!;
  }

  async syncPending(): Promise<void> {
    for (const t of this.store.pendingTopUps()) {
      try {
        await this.sync(t.id);
      } catch {
        // Retry on the next tick.
      }
    }
  }

  refundable(userId: string): { totalKop: number; sources: { topUp: TopUp; leftKop: number }[] } {
    const sources = this.store
      .topUps(userId, 100)
      .filter((t) => t.status === "succeeded" && t.credited && t.yk_payment_id && t.amount_kop > t.refunded_kop)
      .map((topUp) => ({ topUp, leftKop: topUp.amount_kop - topUp.refunded_kop }));
    return { totalKop: sources.reduce((a, s) => a + s.leftKop, 0), sources };
  }

  requestRefund(userId: string, amountKop: number, reason: string): { approval: Approval; approveUrl: string } {
    const user = this.store.user(userId);
    amountKop = Math.round(amountKop);
    if (!(amountKop > 0)) throw new ActionableError("Укажите сумму возврата больше нуля.");
    if (amountKop > user.balance_kop)
      throw new ActionableError(
        `Вернуть можно только неиспользованный остаток: сейчас на балансе ${rub(Math.max(0, user.balance_kop))}. Уменьшите сумму.`,
      );
    const { totalKop } = this.refundable(userId);
    if (amountKop > totalKop)
      throw new ActionableError(
        `По оплатам через ЮKassa можно вернуть не больше ${rub(totalKop)}. Остаток пополнен другим способом; предложите пользователю обратиться в поддержку.`,
      );
    const approval = this.createApproval(userId, "refund", { amountKop, reason },
      `Вернуть ${rub(amountKop)} неиспользованного баланса на карту. Причина: ${reason || "по просьбе пользователя"}`);
    return { approval, approveUrl: this.approveUrl(approval.id) };
  }

  private createApproval(userId: string, action: Approval["action"], payload: unknown, summary: string): Approval {
    const id = newId("apr");
    this.store.insertApproval({ id, user_id: userId, action, payload_json: JSON.stringify(payload), summary });
    this.store.log(userId, "approval", `Ждёт подтверждения: ${summary}`);
    return this.store.approval(id)!;
  }

  approveUrl(id: string) {
    return `${this.publicUrl}/approve/${id}`;
  }

  async reject(approvalId: string) {
    const a = this.store.approval(approvalId);
    if (a && this.store.transitionApproval(approvalId, "awaiting", "rejected"))
      this.store.log(a.user_id, "approval", `Отклонено: ${a.summary}`);
  }

  /** Executes an approved action exactly once. */
  async approve(approvalId: string): Promise<Approval> {
    const a = this.store.approval(approvalId);
    if (!a) throw new ActionableError("Запрос на подтверждение не найден.");
    if (!this.store.transitionApproval(a.id, "awaiting", "approved")) return this.store.approval(a.id)!;
    try {
      const payload = JSON.parse(a.payload_json);
      if (a.action === "refund") {
        const result = await this.executeRefund(a.user_id, payload.amountKop, payload.reason ?? "");
        this.store.transitionApproval(a.id, "approved", "done", result);
      } else {
        const user = this.store.user(a.user_id);
        const out = await this.chargeSavedCard(user, payload.amountKop, payload.reason, payload.lines);
        this.store.transitionApproval(a.id, "approved", "done", { topup_id: out.topUp.id, status: out.topUp.status });
      }
      this.store.log(a.user_id, "approval", `Подтверждено и выполнено: ${a.summary}`);
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 300) : "ошибка";
      this.store.transitionApproval(a.id, "approved", "failed", { error: message });
      this.store.log(a.user_id, "approval", `Не выполнено: ${message}`);
    }
    return this.store.approval(a.id)!;
  }

  private async executeRefund(userId: string, amountKop: number, reason: string) {
    const user = this.store.user(userId);
    if (amountKop > user.balance_kop) throw new ActionableError("На балансе уже меньше, чем сумма возврата.");
    let left = amountKop;
    const done: { refund_id: string; payment_id: string; amount: string; status: string }[] = [];
    // Newest payments first, so the most recent top-up is returned before older ones.
    for (const { topUp, leftKop } of this.refundable(userId).sources) {
      if (left <= 0) break;
      const part = Math.min(left, leftKop);
      const r = await this.yk.createRefund({
        payment_id: topUp.yk_payment_id!,
        amount: toMoney(part),
        description: (reason || "Возврат неиспользованного баланса").slice(0, 128),
        receipt: this.receipt(user, [{ description: "Пополнение баланса OmniRouter", amountKop: part }]),
      });
      this.store.insertRefund({ id: newId("ref"), user_id: userId, topup_id: topUp.id, yk_refund_id: r.id, amount_kop: part, status: r.status });
      done.push({ refund_id: r.id, payment_id: topUp.yk_payment_id!, amount: rub(part), status: r.status });
      left -= part;
    }
    if (left > 0) throw new ActionableError(`Вернули не всё: осталось ${rub(left)}.`);
    return { refunds: done };
  }
}

function normalizeStatus(s: string): TopUp["status"] {
  if (s === "succeeded") return "succeeded";
  if (s === "canceled" || s === "expired") return "canceled";
  return "pending";
}
