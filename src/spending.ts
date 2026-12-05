import type { Store } from "./db.ts";
import { TEXT_TIERS, rub, tierOf } from "./tariffs.ts";

const PERIOD_MS = { hour: 3600e3, day: 86400e3, week: 7 * 86400e3 } as const;
const PERIOD_LABEL = { hour: "за час", day: "за сутки", week: "за неделю" } as const;

export function spending(store: Store, userId: string, period: keyof typeof PERIOD_MS) {
  const since = new Date(Date.now() - PERIOD_MS[period]).toISOString();
  const rows = store.usageSince(userId, since);
  const total = rows.reduce((a, r) => a + r.cost_kop, 0);

  const group = (key: (r: (typeof rows)[number]) => string) => {
    const m = new Map<string, { kop: number; count: number }>();
    for (const r of rows) {
      const k = key(r);
      const g = m.get(k) ?? { kop: 0, count: 0 };
      g.kop += r.cost_kop;
      g.count += 1;
      m.set(k, g);
    }
    return [...m.entries()].sort((a, b) => b[1].kop - a[1].kop);
  };

  const byKind = group((r) => (r.kind === "text" ? TEXT_TIERS[tierOf(r.model)].label : r.kind === "image" ? "изображения" : r.kind === "video" ? "видео" : "аудио"));
  const bySession = group((r) => r.session_id).slice(0, 5);

  // Long sessions get expensive because every step re-reads the context.
  const sessionGrowth = bySession.map(([id]) => {
    const steps = rows.filter((r) => r.session_id === id && r.kind === "text");
    if (steps.length < 6) return null;
    const third = Math.floor(steps.length / 3);
    const avg = (xs: typeof steps) => xs.reduce((a, r) => a + r.cost_kop, 0) / xs.length;
    const first = avg(steps.slice(0, third));
    const last = avg(steps.slice(-third));
    return first > 0 ? { id, growth: last / first } : null;
  }).filter((x): x is { id: string; growth: number } => !!x && x.growth >= 1.8);

  const pct = (kop: number) => (total > 0 ? Math.round((kop / total) * 100) : 0);
  const lines = [
    `Расход ${PERIOD_LABEL[period]}: ${rub(total)}, ${rows.length} операций.`,
    "По типу: " + (byKind.map(([k, g]) => `${k} ${rub(g.kop)} (${pct(g.kop)}%)`).join(", ") || "нет"),
    "Самые дорогие сессии: " + (bySession.map(([k, g]) => `${k} — ${rub(g.kop)}, ${g.count} опер.`).join("; ") || "нет"),
  ];
  for (const s of sessionGrowth)
    lines.push(`В сессии ${s.id} шаг подорожал в ${s.growth.toFixed(1)} раза из-за длинного контекста: стоит начать новую сессию с кратким резюме.`);

  return {
    text: lines.join("\n"),
    data: {
      total_rub: total / 100,
      operations: rows.length,
      by_type: byKind.map(([k, g]) => ({ type: k, rub: g.kop / 100, count: g.count })),
      top_sessions: bySession.map(([k, g]) => ({ session_id: k, rub: g.kop / 100, steps: g.count })),
      growing_sessions: sessionGrowth,
    },
  };
}
