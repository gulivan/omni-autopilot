// "auto" model: picks a model per subtask by its kind and complexity, and when
// the balance does not cover the plan, steps down the subtasks where a cheaper
// model loses least. Only code and general work are downgraded: review,
// security, texts and translation already run on cheap specialist models.
import { modelSpec } from "./tariffs.ts";

export const TASK_KINDS = ["code", "review", "text", "security", "translation", "general"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const COMPLEXITY = ["low", "medium", "high"] as const;
export type Complexity = (typeof COMPLEXITY)[number];

export const KIND_LABEL: Record<TaskKind, string> = {
  code: "код",
  review: "ревью",
  text: "тексты",
  security: "безопасность",
  translation: "перевод",
  general: "общие задачи",
};

/** Preferred model first, then cheaper fallbacks. */
const ROUTES: Record<TaskKind, Record<Complexity, string[]>> = {
  code: {
    high: ["claude-opus-5.5", "claude-sonnet-5.5", "deepseek-v4.1-flash"],
    medium: ["claude-sonnet-5.5", "deepseek-v4.1-flash"],
    low: ["deepseek-v4.1-flash"],
  },
  general: {
    high: ["claude-opus-5.5", "claude-sonnet-5.5", "deepseek-v4.1-flash"],
    medium: ["deepseek-v4.1-flash"],
    low: ["deepseek-v4.1-flash"],
  },
  review: {
    high: ["codex-sol-6.2"],
    medium: ["codex-sol-6.2"],
    low: ["codex-sol-6.2"],
  },
  security: {
    high: ["glm-5.4"],
    medium: ["glm-5.4"],
    low: ["glm-5.4"],
  },
  text: {
    high: ["gemini-3.8-flash"],
    medium: ["gemini-3.8-flash"],
    low: ["gemini-3.8-flash"],
  },
  translation: {
    high: ["gpt-6-luna"],
    medium: ["gpt-6-luna"],
    low: ["gpt-6-luna"],
  },
};

/** Lower is downgraded first. */
const DOWNGRADE_ORDER: Record<TaskKind, number> = { general: 0, code: 1, text: 2, translation: 2, review: 3, security: 4 };
const COMPLEXITY_ORDER: Record<Complexity, number> = { low: 0, medium: 1, high: 2 };

export type Subtask = { title: string; kind: TaskKind; complexity: Complexity; steps: number };
export type RoutedSubtask = Subtask & { model: string; route: string[]; level: number };

export function routeBest(tasks: Subtask[]): RoutedSubtask[] {
  return tasks.map((t) => {
    const route = ROUTES[t.kind][t.complexity];
    return { ...t, route, level: 0, model: route[0]! };
  });
}

/**
 * Steps subtasks down their route until `cost(plan) <= budget`, or nothing is left to downgrade.
 * Each move takes the candidate with the lowest priority, then the largest saving.
 */
export function fitToBudget(
  plan: RoutedSubtask[],
  budgetKop: number,
  cost: (p: RoutedSubtask[]) => number,
): RoutedSubtask[] {
  let cur = plan.map((s) => ({ ...s }));
  for (let guard = 0; guard < 50 && cost(cur) > budgetKop; guard++) {
    const candidates = cur
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.level + 1 < s.route.length)
      .map(({ s, i }) => {
        const next = cur.map((x, j) => (j === i ? { ...x, level: x.level + 1, model: x.route[x.level + 1]! } : x));
        return { i, next, saving: cost(cur) - cost(next), prio: DOWNGRADE_ORDER[s.kind] * 3 + COMPLEXITY_ORDER[s.complexity] };
      })
      .filter((c) => c.saving > 0)
      .sort((a, b) => a.prio - b.prio || b.saving - a.saving);
    if (candidates.length === 0) break;
    cur = candidates[0]!.next;
  }
  return cur;
}

export const modelLabel = (id: string) => modelSpec(id).label;
