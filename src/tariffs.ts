// Demo retail tariffs in kopecks. In production these come from the
// OmniRouter catalogue; the forecast only needs a per-unit price and,
// for text, the user's own history of cost per agent step.

export type TextTier = "frontier" | "standard" | "economy";

export const TEXT_TIERS: Record<TextTier, { label: string; defaultStepKop: number; examples: string[] }> = {
  frontier: { label: "полная модель", defaultStepKop: 900, examples: ["opus", "gpt-5", "gemini-3-pro"] },
  standard: { label: "стандартная модель", defaultStepKop: 300, examples: ["sonnet", "gpt-5-mini", "gemini-3-flash"] },
  economy: { label: "экономная модель", defaultStepKop: 60, examples: ["haiku", "deepseek", "glm", "qwen"] },
};

export function tierOf(model: string): TextTier {
  const m = model.toLowerCase();
  for (const tier of ["economy", "standard", "frontier"] as const) {
    if (TEXT_TIERS[tier].examples.some((e) => m.includes(e))) return tier;
  }
  return "standard";
}

export type MediaTariff = { label: string; unit: string; priceKop: number };

export const MEDIA: Record<string, MediaTariff> = {
  "image:standard": { label: "Изображение", unit: "шт.", priceKop: 400 },
  "image:hd": { label: "Изображение HD", unit: "шт.", priceKop: 1200 },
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
