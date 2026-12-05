import type { Store, UsageRow } from "./db.ts";
import { fitToBudget, KIND_LABEL, routeBest, type RoutedSubtask, type Subtask } from "./router.ts";
import { mediaTariff, modelSpec } from "./tariffs.ts";

export type PlanInput = {
  text?: { steps: number; model: string; label?: string }[];
  images?: { count: number; quality?: "standard" | "hd" }[];
  video?: { seconds: number; quality?: "standard" | "hd" }[];
  audio?: { minutes: number }[];
  session_id?: string;
};

export type LineEstimate = {
  label: string;
  quantity: number;
  unit: string;
  lowKop: number;
  midKop: number;
  highKop: number;
  basis: string;
};

export type Estimate = {
  lines: LineEstimate[];
  lowKop: number;
  midKop: number;
  highKop: number;
  balanceKop: number;
  coverage: number; // share of the plan the balance covers at the expected cost, 0..1
  shortfallLowKop: number;
  shortfallHighKop: number;
  suggestedTopUpKop: number;
};

export type StepStats = { n: number; p50: number; mean: number; p90: number };

export function stats(values: number[]): StepStats | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))]!;
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return { n: s.length, p50: q(0.5), mean, p90: q(0.9) };
}

const MIN_HISTORY = 8;

/** Per-step cost for a model, from this user's own history when there is enough of it. */
export function stepCost(store: Store, userId: string, model: string, sessionId?: string): StepStats & { basis: string } {
  const spec = modelSpec(model);
  const recent = store.recentTextSteps(userId, 400);
  const same = recent.filter((r) => modelSpec(r.model).id === spec.id);
  const hist = stats(same.map((r) => r.cost_kop));

  let base: StepStats & { basis: string };
  if (hist && hist.n >= MIN_HISTORY) {
    base = { ...hist, basis: `ваша история: ${hist.n} шагов` };
  } else {
    base = { n: 0, ...spec.stepKop, basis: "средняя цена шага по OmniRouter" };
  }

  if (sessionId) {
    const sess = same.filter((r: UsageRow) => r.session_id === sessionId).slice(0, 20);
    const s = stats(sess.map((r) => r.cost_kop));
    // A running session already carries a large context, so its recent steps
    // are the best predictor of the next ones.
    if (s && s.n >= 5) {
      return {
        n: s.n,
        p50: Math.min(base.p50, s.p50),
        mean: s.mean,
        p90: Math.max(base.p90, s.p90),
        basis: `текущая сессия: ${s.n} последних шагов`,
      };
    }
  }
  return base;
}

const roundUp = (kop: number, step: number) => Math.ceil(kop / step) * step;

export function estimatePlan(store: Store, userId: string, plan: PlanInput): Estimate {
  const user = store.user(userId);
  const lines: LineEstimate[] = [];

  for (const t of plan.text ?? []) {
    if (!(t.steps > 0)) continue;
    const s = stepCost(store, userId, t.model, plan.session_id);
    lines.push({
      label: t.label ?? `Шаги агента, ${modelSpec(t.model).label}`,
      quantity: Math.round(t.steps),
      unit: "шаг",
      lowKop: Math.round(t.steps * s.p50),
      midKop: Math.round(t.steps * s.mean),
      highKop: Math.round(t.steps * s.p90),
      basis: s.basis,
    });
  }
  const fixed = (label: string, quantity: number, unit: string, priceKop: number) =>
    lines.push({
      label,
      quantity,
      unit,
      lowKop: Math.round(quantity * priceKop),
      midKop: Math.round(quantity * priceKop),
      highKop: Math.round(quantity * priceKop),
      basis: "фиксированный тариф",
    });
  for (const i of plan.images ?? []) if (i.count > 0) {
    const t = mediaTariff("image", i.quality);
    fixed(t.label, i.count, t.unit, t.priceKop);
  }
  for (const v of plan.video ?? []) if (v.seconds > 0) {
    const t = mediaTariff("video", v.quality);
    fixed(t.label, v.seconds, t.unit, t.priceKop);
  }
  for (const a of plan.audio ?? []) if (a.minutes > 0) {
    const t = mediaTariff("audio");
    fixed(t.label, a.minutes, t.unit, t.priceKop);
  }

  const sum = (k: "lowKop" | "midKop" | "highKop") => lines.reduce((a, l) => a + l[k], 0);
  const lowKop = sum("lowKop");
  const midKop = sum("midKop");
  const highKop = sum("highKop");
  const balanceKop = user.balance_kop;
  const coverage = midKop <= 0 ? 1 : Math.max(0, Math.min(1, balanceKop / midKop));
  const shortfallLowKop = Math.max(0, lowKop - balanceKop);
  const shortfallHighKop = Math.max(0, highKop - balanceKop);
  // Top up to the pessimistic end so the task does not stop halfway; round to 100 ₽.
  const suggestedTopUpKop = shortfallHighKop > 0 ? Math.max(10_000, roundUp(shortfallHighKop, 10_000)) : 0;

  return { lines, lowKop, midKop, highKop, balanceKop, coverage, shortfallLowKop, shortfallHighKop, suggestedTopUpKop };
}

export type Runway = {
  spentLastHourKop: number;
  spentLast24hKop: number;
  ratePerHourKop: number;
  hoursLeft: number | null;
  runsOutAt: string | null;
};

/** How long the balance lasts at the current pace (last hour, or last day when idle). */
export function runway(store: Store, userId: string, now = new Date()): Runway {
  const user = store.user(userId);
  const hourAgo = new Date(now.getTime() - 3600e3).toISOString();
  const dayAgo = new Date(now.getTime() - 24 * 3600e3).toISOString();
  const day = store.usageSince(userId, dayAgo);
  const spentLast24hKop = day.reduce((a, r) => a + r.cost_kop, 0);
  const spentLastHourKop = day.filter((r) => r.created_at >= hourAgo).reduce((a, r) => a + r.cost_kop, 0);
  const ratePerHourKop = spentLastHourKop > 0 ? spentLastHourKop : spentLast24hKop / 24;
  if (ratePerHourKop <= 0 || user.balance_kop <= 0) {
    return { spentLastHourKop, spentLast24hKop, ratePerHourKop, hoursLeft: user.balance_kop <= 0 ? 0 : null, runsOutAt: null };
  }
  const hoursLeft = user.balance_kop / ratePerHourKop;
  return {
    spentLastHourKop,
    spentLast24hKop,
    ratePerHourKop,
    hoursLeft,
    runsOutAt: new Date(now.getTime() + hoursLeft * 3600e3).toISOString(),
  };
}

export type AutoPlan = {
  subtasks: RoutedSubtask[];
  estimate: Estimate;
};

export type AutoEstimate = {
  best: AutoPlan;
  /** Present when the best plan does not fit the balance: the same work, cheaper models where it hurts least. */
  budget: AutoPlan | null;
};

type Media = Pick<PlanInput, "images" | "video" | "audio" | "session_id">;

function planFor(store: Store, userId: string, subtasks: RoutedSubtask[], media: Media): Estimate {
  return estimatePlan(store, userId, {
    ...media,
    text: subtasks.map((s) => ({ steps: s.steps, model: s.model, label: `${s.title} (${KIND_LABEL[s.kind]}) → ${modelSpec(s.model).label}` })),
  });
}

/** Model "auto": route each subtask, then offer a plan that fits the balance if the best one does not. */
export function estimateAuto(store: Store, userId: string, tasks: Subtask[], media: Media = {}): AutoEstimate {
  const routed = routeBest(tasks);
  const bestEstimate = planFor(store, userId, routed, media);
  const best = { subtasks: routed, estimate: bestEstimate };
  if (bestEstimate.highKop <= bestEstimate.balanceKop) return { best, budget: null };

  const cost = (p: RoutedSubtask[]) => planFor(store, userId, p, media).highKop;
  const cheaper = fitToBudget(routed, bestEstimate.balanceKop, cost);
  if (cheaper.every((s, i) => s.model === routed[i]!.model)) return { best, budget: null };
  return { best, budget: { subtasks: cheaper, estimate: planFor(store, userId, cheaper, media) } };
}
