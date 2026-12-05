import { describe, expect, test } from "bun:test";
import { openDb, Store } from "../src/db.ts";
import { estimateAuto } from "../src/forecast.ts";
import { routeBest, type Subtask } from "../src/router.ts";

const tasks: Subtask[] = [
  { title: "Рефакторинг оплаты", kind: "code", complexity: "high", steps: 60 },
  { title: "Тесты", kind: "code", complexity: "low", steps: 40 },
  { title: "Ревью", kind: "review", complexity: "medium", steps: 15 },
  { title: "Аудит", kind: "security", complexity: "high", steps: 10 },
  { title: "Текст лендинга", kind: "text", complexity: "medium", steps: 10 },
];

function user(balanceRub: number) {
  const store = new Store(openDb(":memory:"));
  const u = store.createUser({ name: "t", email: "t@example.com", apiKey: "omni_t", balanceKop: balanceRub * 100 });
  return { store, id: u.id };
}

describe("auto routing", () => {
  test("routes each kind to its specialist model", () => {
    const r = routeBest(tasks).map((s) => s.model);
    expect(r).toEqual(["claude-opus-5.5", "deepseek-v4.1-flash", "codex-sol-6.2", "glm-5.4", "gemini-3.8-flash"]);
  });

  test("no budget plan when the best plan fits", () => {
    const { store, id } = user(100_000);
    const a = estimateAuto(store, id, tasks);
    expect(a.budget).toBeNull();
    expect(a.best.estimate.suggestedTopUpKop).toBe(0);
  });

  test("budget plan downgrades code before review and security, and costs less", () => {
    const { store, id } = user(500);
    const a = estimateAuto(store, id, tasks);
    expect(a.budget).not.toBeNull();
    const b = a.budget!;
    expect(b.estimate.highKop).toBeLessThan(a.best.estimate.highKop);
    const byTitle = Object.fromEntries(b.subtasks.map((s) => [s.title, s.model]));
    expect(byTitle["Рефакторинг оплаты"]).not.toBe("claude-opus-5.5");
    expect(byTitle["Ревью"]).toBe("codex-sol-6.2");
    expect(byTitle["Аудит"]).toBe("glm-5.4");
  });
});
