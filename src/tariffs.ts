// Retail prices in kopecks. Per-step text prices are calibrated on 30 days of
// real OmniRouter traffic (average cost of one agent request per model) and
// are replaced by the user's own history as soon as there is enough of it.

export type Tier = "frontier" | "standard" | "economy";

export type ModelSpec = {
  id: string;
  label: string;
  tier: Tier;
  /** Cost of one agent step: median, mean, 90th percentile. */
  stepKop: { p50: number; mean: number; p90: number };
  aliases: string[];
};

export const MODELS: ModelSpec[] = [
  { id: "claude-opus-5.5", label: "Opus 5.5", tier: "frontier", stepKop: { p50: 650, mean: 1900, p90: 3900 }, aliases: ["opus"] },
  { id: "claude-sonnet-5.5", label: "Sonnet 5.5", tier: "standard", stepKop: { p50: 520, mean: 650, p90: 1460 }, aliases: ["sonnet"] },
  { id: "codex-sol-6.2", label: "Codex Sol 6.2", tier: "standard", stepKop: { p50: 135, mean: 300, p90: 850 }, aliases: ["codex", "sol"] },
  { id: "glm-5.4", label: "GLM 5.4", tier: "standard", stepKop: { p50: 112, mean: 155, p90: 300 }, aliases: ["glm"] },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", tier: "economy", stepKop: { p50: 83, mean: 114, p90: 300 }, aliases: ["gemini"] },
  { id: "gpt-6-luna", label: "Luna 6", tier: "economy", stepKop: { p50: 28, mean: 67, p90: 240 }, aliases: ["luna"] },
  { id: "claude-haiku-5.5", label: "Haiku 5.5", tier: "economy", stepKop: { p50: 17, mean: 77, p90: 143 }, aliases: ["haiku"] },
  { id: "deepseek-v4.1-flash", label: "DeepSeek v4.1 Flash", tier: "economy", stepKop: { p50: 15, mean: 33, p90: 77 }, aliases: ["deepseek"] },
];

const FALLBACK: ModelSpec = MODELS.find((m) => m.id === "claude-sonnet-5.5")!;

export function modelSpec(model: string): ModelSpec {
  const m = model.toLowerCase();
  return (
    MODELS.find((x) => x.id === m) ??
    MODELS.find((x) => x.aliases.some((a) => m.includes(a))) ??
    { ...FALLBACK, id: model, label: model }
  );
}

export const TIER_LABEL: Record<Tier, string> = {
  frontier: "сильная модель",
  standard: "стандартная модель",
  economy: "экономная модель",
};

export type MediaTariff = { label: string; unit: string; priceKop: number };

export const MEDIA: Record<string, MediaTariff> = {
  "image:standard": { label: "Изображение", unit: "шт.", priceKop: 1000 },
  "image:hd": { label: "Изображение HD", unit: "шт.", priceKop: 2500 },
  "video:standard": { label: "Видео", unit: "сек.", priceKop: 900 },
  "video:hd": { label: "Видео HD", unit: "сек.", priceKop: 2500 },
  "audio:standard": { label: "Аудио", unit: "мин.", priceKop: 600 },
};

export function mediaTariff(kind: "image" | "video" | "audio", quality: "standard" | "hd" = "standard"): MediaTariff {
  return MEDIA[`${kind}:${quality}`] ?? MEDIA[`${kind}:standard`]!;
}

export const rub = (kop: number) =>
  `${(kop / 100).toLocaleString("ru-RU", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ₽`;

export const toMoney = (kop: number) => ({ value: (kop / 100).toFixed(2), currency: "RUB" as const });
