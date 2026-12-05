// "Omni Billing" MCP server: what a user's own coding or media agent sees.
// Tool descriptions go straight into the agent's prompt, so they are short,
// task-shaped and say what to do next. Errors are instructions, not codes.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ActionableError, type Billing, type TopUpMethod } from "./billing.ts";
import type { Store, User } from "./db.ts";
import { estimateAuto, estimatePlan, runway, type Estimate } from "./forecast.ts";
import { COMPLEXITY, modelLabel, TASK_KINDS, type RoutedSubtask } from "./router.ts";
import { modelSpec, rub } from "./tariffs.ts";
import { spending } from "./spending.ts";

const lastEstimate = new Map<string, { estimate: Estimate; at: number }>();
const ESTIMATE_TTL_MS = 30 * 60e3;

type Reply = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const reply = (text: string, data?: Record<string, unknown>): Reply => ({
  content: [{ type: "text", text }],
  ...(data ? { structuredContent: data } : {}),
});

async function guarded(fn: () => Promise<Reply> | Reply): Promise<Reply> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ActionableError) return { content: [{ type: "text", text: err.message }], isError: true };
    return {
      content: [{ type: "text", text: "Платёжный сервис сейчас не ответил. Повторите через минуту; если не поможет, скажите пользователю, что пополнение временно недоступно." }],
      isError: true,
    };
  }
}

function hoursText(h: number | null): string {
  if (h === null) return "расхода за последние сутки нет";
  if (h <= 0) return "баланс исчерпан";
  if (h < 1) return `≈ ${Math.max(1, Math.round(h * 60))} мин`;
  if (h < 48) return `≈ ${h.toFixed(1)} ч`;
  return `≈ ${Math.round(h / 24)} дн.`;
}

export function buildMcpServer(store: Store, billing: Billing, user: User): McpServer {
  const server = new McpServer(
    { name: "omni-billing", version: "0.1.0" },
    {
      instructions:
        "Баланс OmniRouter, из которого оплачиваются модели, изображения, видео и аудио. Перед крупной задачей оцените её через estimate_task. Если денег не хватит, предложите пользователю пополнение через request_top_up и дайте ссылку. Не начинайте дорогую работу, которую баланс заведомо не покроет, без согласия пользователя.",
    },
  );

  server.registerTool(
    "get_balance",
    {
      title: "Баланс и запас времени",
      description: "Текущий баланс, темп расхода и через сколько он закончится. Вызывайте в начале сессии и когда работа идёт долго.",
      inputSchema: {},
    },
    () =>
      guarded(() => {
        const u = store.user(user.id);
        const r = runway(store, u.id);
        const pending = store.topUps(u.id, 10).filter((t) => t.status === "pending");
        const low = r.hoursLeft !== null && r.hoursLeft < 2;
        const lines = [
          `Баланс: ${rub(u.balance_kop)}.`,
          `Расход за час: ${rub(r.spentLastHourKop)}, за сутки: ${rub(r.spentLast24hKop)}.`,
          `Хватит на: ${hoursText(r.hoursLeft)}${r.runsOutAt ? ` (до ${new Date(r.runsOutAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Moscow" })} МСК)` : ""}.`,
          u.autopay_enabled && u.autopay_method_id
            ? `Автопополнение включено: лимит ${rub(u.autopay_limit_kop)} в месяц, использовано ${rub(store.autopaySpentThisMonth(u.id))}.`
            : "Автопополнение выключено.",
        ];
        if (pending.length) lines.push(`Ждут оплаты: ${pending.map((p) => `${rub(p.amount_kop)} (${p.id})`).join(", ")}.`);
        if (low) lines.push("Баланса мало. Предложите пользователю пополнение. Если он работает в режиме auto, второстепенные шаги и субагентов можно перевести на экономную модель; модель, которую пользователь выбрал сам, без его согласия не меняйте.");
        return reply(lines.join("\n"), {
          balance_rub: u.balance_kop / 100,
          spent_last_hour_rub: r.spentLastHourKop / 100,
          spent_last_24h_rub: r.spentLast24hKop / 100,
          hours_left: r.hoursLeft,
          runs_out_at: r.runsOutAt,
          autopay: { enabled: !!u.autopay_enabled && !!u.autopay_method_id, monthly_limit_rub: u.autopay_limit_kop / 100 },
          pending_topups: pending.map((p) => ({ topup_id: p.id, amount_rub: p.amount_kop / 100, url: p.url })),
        });
      }),
  );

  server.registerTool(
    "estimate_task",
    {
      title: "Оценить стоимость задачи",
      description:
        "Прогноз стоимости задачи до её начала: шаги агента по истории пользователя плюс медиа по тарифу. Лучше передать subtasks: тогда модель auto подберёт модель под каждую подзадачу, а если баланса не хватает, предложит план дешевле. Возвращает диапазон, долю задачи, которую покрывает баланс, и сумму пополнения.",
      inputSchema: {
        subtasks: z
          .array(
            z.object({
              title: z.string().max(60),
              kind: z.enum(TASK_KINDS).describe("code, review, text, security, translation или general"),
              complexity: z.enum(COMPLEXITY),
              steps: z.number().int().min(1).max(3000).describe("Сколько запросов к модели займёт подзадача"),
            }),
          )
          .max(20)
          .optional()
          .describe("Разбивка задачи для модели auto"),
        steps: z.number().int().min(0).max(5000).optional().describe("Если без разбивки: сколько шагов агента"),
        model: z.string().max(80).optional().describe("Если без разбивки: на какой модели"),
        images: z.number().int().min(0).max(500).optional(),
        image_quality: z.enum(["standard", "hd"]).optional(),
        video_seconds: z.number().min(0).max(3600).optional(),
        video_quality: z.enum(["standard", "hd"]).optional(),
        audio_minutes: z.number().min(0).max(600).optional(),
        session_id: z.string().max(256).optional().describe("Текущая сессия, если задача её продолжает"),
      },
    },
    (a) =>
      guarded(() => {
        const media = {
          images: a.images ? [{ count: a.images, quality: a.image_quality }] : [],
          video: a.video_seconds ? [{ seconds: a.video_seconds, quality: a.video_quality }] : [],
          audio: a.audio_minutes ? [{ minutes: a.audio_minutes }] : [],
          session_id: a.session_id,
        };

        if (a.subtasks?.length) {
          const auto = estimateAuto(store, user.id, a.subtasks, media);
          const e = auto.best.estimate;
          lastEstimate.set(user.id, { estimate: e, at: Date.now() });
          const allTop = estimatePlan(store, user.id, {
            ...media,
            text: a.subtasks.map((t) => ({ steps: t.steps, model: "claude-opus-5.5" })),
          });
          const pct = Math.round(e.coverage * 100);
          const out = [
            "План auto (лучшее качество):",
            ...e.lines.map(lineText),
            `Итого: ${rub(e.lowKop)}–${rub(e.highKop)}, ожидаемо ${rub(e.midKop)}. Если всё делать на Opus 5.5: ≈ ${rub(allTop.midKop)}.`,
            `Баланс: ${rub(e.balanceKop)}.`,
          ];
          if (e.suggestedTopUpKop === 0) out.push("Баланса хватает на весь план. Используйте эти модели для подзадач.");
          else {
            out.push(`Баланса хватит примерно на ${pct}% плана. Чтобы хватило даже по верхней оценке, пополните на ${rub(e.suggestedTopUpKop)} (request_top_up без суммы).`);
            if (auto.budget) {
              const b = auto.budget.estimate;
              const changes = auto.budget.subtasks
                .map((s, i) => (s.model !== auto.best.subtasks[i]!.model ? `${s.title}: ${modelLabel(auto.best.subtasks[i]!.model)} → ${modelLabel(s.model)}` : null))
                .filter(Boolean);
              out.push(
                "",
                `План в рамках баланса: ${rub(b.lowKop)}–${rub(b.highKop)}${b.highKop <= b.balanceKop ? ", укладывается" : `, покрывает ≈ ${Math.round(b.coverage * 100)}%`}. Замены: ${changes.join("; ")}.`,
                "Спросите пользователя: пополнить и делать лучший план или продолжить дешевле без оплаты.",
              );
            }
          }
          return reply(out.join("\n"), {
            mode: "auto",
            best: planData(auto.best.subtasks, e),
            budget: auto.budget ? planData(auto.budget.subtasks, auto.budget.estimate) : null,
            all_top_model_rub: allTop.midKop / 100,
            balance_rub: e.balanceKop / 100,
            suggested_top_up_rub: e.suggestedTopUpKop / 100,
          });
        }

        const e = estimatePlan(store, user.id, {
          ...media,
          text: a.steps ? [{ steps: a.steps, model: a.model ?? "claude-sonnet-5.5" }] : [],
        });
        if (e.lines.length === 0)
          throw new ActionableError("Опишите задачу: передайте subtasks (лучше) или steps и model, и/или images, video_seconds, audio_minutes.");
        lastEstimate.set(user.id, { estimate: e, at: Date.now() });
        const pct = Math.round(e.coverage * 100);
        // The user picked the model; keep it. A cheaper option is only offered, never applied.
        const chosen = a.model ? modelSpec(a.model) : null;
        const alt =
          a.steps && chosen && chosen.tier === "frontier"
            ? estimatePlan(store, user.id, { ...media, text: [{ steps: a.steps, model: "claude-sonnet-5.5" }] })
            : null;
        const text = [
          ...e.lines.map(lineText),
          `Итого: ${rub(e.lowKop)}–${rub(e.highKop)}, ожидаемо ${rub(e.midKop)}. Баланс: ${rub(e.balanceKop)}.`,
          e.suggestedTopUpKop > 0
            ? `Баланса хватит примерно на ${pct}% задачи. Не хватает ${rub(e.shortfallLowKop)}–${rub(e.shortfallHighKop)}. Предложите пользователю пополнить на ${rub(e.suggestedTopUpKop)}: request_top_up без суммы возьмёт её отсюда и разобьёт счёт по статьям.`
            : "Баланса хватает на всю задачу с запасом.",
          ...(chosen
            ? [
                `Модель ${chosen.label} выбрал пользователь: не меняйте её без его согласия.` +
                  (e.suggestedTopUpKop > 0
                    ? ` Можно предложить альтернативу: ${alt ? `та же работа на Sonnet 5.5 ≈ ${rub(alt.midKop)}, или ` : ""}разбивка через auto (передайте subtasks), где сильная модель остаётся только на сложных частях.`
                    : ""),
              ]
            : []),
        ].join("\n");
        return reply(text, {
          mode: "single",
          ...planData([], e),
          balance_rub: e.balanceKop / 100,
          suggested_top_up_rub: e.suggestedTopUpKop / 100,
        });
      }),
  );

  server.registerTool(
    "request_top_up",
    {
      title: "Пополнить баланс",
      description:
        "Создаёт оплату через ЮKassa с чеком. method=link — счёт со ссылкой (по умолчанию); save_card — оплата с сохранением карты для автопополнения; saved_card — списание с сохранённой карты в пределах лимита, который задал пользователь. Без amount_rub берёт сумму из последнего estimate_task. Деньги списываются только с согласия пользователя.",
      inputSchema: {
        amount_rub: z.number().min(100).max(50000).optional().describe("Сумма в рублях; не выдумывайте её, берите из оценки или у пользователя"),
        reason: z.string().max(100).describe("Для чего пополнение, коротко, увидит пользователь"),
        method: z.enum(["link", "save_card", "saved_card"]).optional(),
      },
    },
    (a) =>
      guarded(async () => {
        const cached = lastEstimate.get(user.id);
        const estimate = cached && Date.now() - cached.at < ESTIMATE_TTL_MS ? cached.estimate : null;
        const amountKop = a.amount_rub !== undefined ? Math.round(a.amount_rub * 100) : estimate?.suggestedTopUpKop ?? 0;
        if (!amountKop)
          throw new ActionableError("Сумма не указана, а свежей оценки нет. Вызовите estimate_task или спросите сумму у пользователя.");
        const out = await billing.requestTopUp(user.id, {
          amountKop,
          reason: a.reason,
          method: (a.method ?? "link") as TopUpMethod,
          estimate,
        });
        if (out.kind === "needs_approval")
          return reply(`${out.message}\nПодтверждение: ${out.approveUrl}`, { status: "needs_approval", approve_url: out.approveUrl });
        if (out.kind === "charged")
          return reply(`${out.message}\ntopup_id: ${out.topUp.id}`, { status: out.topUp.status, topup_id: out.topUp.id, amount_rub: out.topUp.amount_kop / 100 });
        const cart = JSON.parse(out.topUp.cart_json) as { description: string; amountKop: number }[];
        return reply(
          [
            `Ссылка на оплату ${rub(out.topUp.amount_kop)}: ${out.payUrl}`,
            ...cart.map((c) => `• ${c.description}: ${rub(c.amountKop)}`),
            `topup_id: ${out.topUp.id}. ${out.message}`,
          ].join("\n"),
          { status: "pending", topup_id: out.topUp.id, pay_url: out.payUrl, amount_rub: out.topUp.amount_kop / 100 },
        );
      }),
  );

  server.registerTool(
    "check_payment",
    {
      title: "Проверить оплату",
      description: "Статус пополнения и чека. Когда оплата прошла, баланс уже зачислен и работу можно продолжать.",
      inputSchema: { topup_id: z.string().max(64) },
    },
    (a) =>
      guarded(async () => {
        const own = store.topUp(a.topup_id);
        if (!own || own.user_id !== user.id) throw new ActionableError("Такого пополнения нет. Возьмите topup_id из ответа request_top_up или get_balance.");
        const t = await billing.sync(a.topup_id);
        const u = store.user(user.id);
        const text =
          t.status === "succeeded"
            ? `Оплачено ${rub(t.amount_kop)}, баланс ${rub(u.balance_kop)}. Чек: ${receiptText(t.receipt_status)}. Можно продолжать задачу.`
            : t.status === "canceled"
              ? "Оплата отменена или счёт истёк. Предложите пользователю новый счёт, если пополнение ещё нужно."
              : "Ещё не оплачено. Подождите, пока пользователь оплатит, и проверьте снова; не создавайте второй счёт.";
        return reply(text, { status: t.status, amount_rub: t.amount_kop / 100, balance_rub: u.balance_kop / 100, receipt_status: t.receipt_status });
      }),
  );

  server.registerTool(
    "get_spending",
    {
      title: "На что ушли деньги",
      description: "Расход за период по моделям, медиа и сессиям, чтобы объяснить пользователю траты и подсказать, где сэкономить.",
      inputSchema: { period: z.enum(["hour", "day", "week"]).optional() },
    },
    (a) =>
      guarded(() => {
        const s = spending(store, user.id, a.period ?? "day");
        return reply(s.text, s.data);
      }),
  );

  server.registerTool(
    "request_refund",
    {
      title: "Вернуть остаток",
      description: "Возврат неиспользованного баланса на карту. Выполняется только после подтверждения пользователем по ссылке.",
      inputSchema: {
        amount_rub: z.number().positive().max(50000),
        reason: z.string().max(100).optional(),
      },
    },
    (a) =>
      guarded(() => {
        const { approveUrl } = billing.requestRefund(user.id, Math.round(a.amount_rub * 100), a.reason ?? "");
        return reply(`Возврат ${rub(Math.round(a.amount_rub * 100))} ждёт подтверждения пользователя: ${approveUrl}\nПокажите ссылку и не повторяйте запрос.`, {
          status: "needs_approval",
          approve_url: approveUrl,
        });
      }),
  );

  return server;
}

function receiptText(s: string | null): string {
  if (s === "succeeded") return "зарегистрирован";
  if (s === "pending") return "регистрируется";
  if (s === "canceled") return "не зарегистрирован";
  return "ещё не появился";
}

function plural(n: number, unit: string): string {
  if (unit !== "шаг") return unit;
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return "шаг";
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "шага";
  return "шагов";
}

function lineText(l: Estimate["lines"][number]): string {
  const range = l.highKop !== l.lowKop ? `${rub(l.lowKop)}–${rub(l.highKop)}` : rub(l.lowKop);
  return `• ${l.label}: ${l.quantity} ${plural(l.quantity, l.unit)} — ${range} (${l.basis})`;
}

function planData(subtasks: RoutedSubtask[], e: Estimate) {
  return {
    subtasks: subtasks.map((s, i) => ({
      title: s.title,
      kind: s.kind,
      complexity: s.complexity,
      steps: s.steps,
      model: s.model,
      low_rub: (e.lines[i]?.lowKop ?? 0) / 100,
      high_rub: (e.lines[i]?.highKop ?? 0) / 100,
    })),
    media: e.lines.slice(subtasks.length).map((l) => ({ item: l.label, quantity: l.quantity, unit: l.unit, rub: l.lowKop / 100 })),
    low_rub: e.lowKop / 100,
    expected_rub: e.midKop / 100,
    high_rub: e.highKop / 100,
    coverage_percent: Math.round(e.coverage * 100),
  };
}
