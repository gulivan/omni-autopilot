// Demo stand-in for OmniRouter's metering feed: a coding session that keeps
// spending while the presenter talks to the agent.
import type { Store } from "./db.ts";
import { stepCostKop } from "./seed.ts";

let timer: ReturnType<typeof setInterval> | null = null;
let current: { sessionId: string; model: string; step: number; startedAt: string; stopReason: string | null } | null = null;

export function simulationState() {
  return current ? { running: timer !== null, ...current } : { running: false };
}

export function startSimulation(store: Store, userId: string, model: string, speed: number) {
  stopSimulation();
  current = { sessionId: `ses_live_${Date.now().toString(36)}`, model, step: 0, startedAt: new Date().toISOString(), stopReason: null };
  store.log(userId, "session", `Агент начал сессию ${current.sessionId}`);
  let seed = 7;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  timer = setInterval(() => {
    if (!current) return;
    const balance = store.user(userId).balance_kop;
    if (balance <= 0) {
      current.stopReason = "Баланс исчерпан, сессия остановлена";
      store.log(userId, "session", current.stopReason);
      stopSimulation(false);
      return;
    }
    // Every step costs more: the context grows. Scaled up so the demo moves in minutes, not hours.
    const cost = stepCostKop(current.model, current.step + 40, rand) * 2;
    store.recordUsage({
      user_id: userId,
      session_id: current.sessionId,
      kind: "text",
      model: current.model,
      units: 1,
      input_tokens: 40_000 + current.step * 1500,
      output_tokens: 800,
      cost_kop: cost,
    });
    current.step += 1;
  }, Math.max(200, 1500 / Math.max(0.1, speed)));
}

export function stopSimulation(clear = false) {
  if (timer) clearInterval(timer);
  timer = null;
  if (clear) current = null;
}
