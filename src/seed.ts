import type { Store } from "./db.ts";
import { mediaTariff, modelSpec } from "./tariffs.ts";

/** Deterministic pseudo-random so the demo history looks the same on every run. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Cost of one agent step: grows with context length inside a session. */
export function stepCostKop(model: string, stepInSession: number, rand: () => number): number {
  const base = modelSpec(model).stepKop.mean;
  // Context grows with every step, so later steps cost more.
  const growth = 0.45 + Math.min(2.4, stepInSession / 25);
  return Math.max(5, Math.round(base * growth * (0.75 + rand() * 0.5)));
}

/** Three days of coding sessions and some media, so forecasts have history to learn from. */
export function seedHistory(store: Store, userId: string, now = Date.now()) {
  const rand = rng(42);
  const sessions = [
    { id: "ses_landing", model: "gemini-3.8-flash", steps: 40, dayOffset: 3, hour: 11 },
    { id: "ses_refactor", model: "claude-opus-5.5", steps: 45, dayOffset: 2, hour: 15 },
    { id: "ses_tests", model: "deepseek-v4.1-flash", steps: 120, dayOffset: 2, hour: 18 },
    { id: "ses_review", model: "codex-sol-6.2", steps: 30, dayOffset: 2, hour: 20 },
    { id: "ses_api", model: "claude-sonnet-5.5", steps: 60, dayOffset: 1, hour: 10 },
    { id: "ses_audit", model: "glm-5.4", steps: 25, dayOffset: 1, hour: 13 },
    { id: "ses_bugfix", model: "claude-opus-5.5", steps: 30, dayOffset: 1, hour: 16 },
  ];
  for (const s of sessions) {
    const start = now - s.dayOffset * 86400e3 + (s.hour - 12) * 3600e3;
    for (let i = 0; i < s.steps; i++) {
      store.recordUsage({
        user_id: userId,
        session_id: s.id,
        kind: "text",
        model: s.model,
        units: 1,
        input_tokens: 4000 + i * 900,
        output_tokens: 600,
        cost_kop: stepCostKop(s.model, i, rand),
        created_at: new Date(start + i * 50e3).toISOString(),
      });
    }
  }
  const media: { kind: "image" | "video" | "audio"; units: number; dayOffset: number }[] = [
    { kind: "image", units: 6, dayOffset: 3 },
    { kind: "image", units: 4, dayOffset: 1 },
    { kind: "video", units: 15, dayOffset: 2 },
    { kind: "audio", units: 3, dayOffset: 1 },
  ];
  for (const m of media) {
    const t = mediaTariff(m.kind);
    store.recordUsage({
      user_id: userId,
      session_id: "ses_media",
      kind: m.kind,
      model: m.kind,
      units: m.units,
      input_tokens: 0,
      output_tokens: 0,
      cost_kop: Math.round(m.units * t.priceKop),
      created_at: new Date(now - m.dayOffset * 86400e3).toISOString(),
    });
  }
}
