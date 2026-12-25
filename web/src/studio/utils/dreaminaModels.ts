export const DEFAULT_VIDEO_MODEL = "dreamina_happywan";
export const DEFAULT_VIDEO_RESOLUTION = "480P";

export interface DreaminaModelFlagSpec {
  flag?: string;
  values?: string[];
  defaultValue?: string;
  min?: number;
  max?: number;
}

export interface DreaminaModelModeSpec {
  name?: string;
  flags?: DreaminaModelFlagSpec[];
}

export interface DreaminaVideoModelOption {
  type?: string;
  model: string;
  displayName?: string;
  modes?: DreaminaModelModeSpec[];
}

export const ALL_ASPECT_RATIOS: Array<{ value: string; label: string }> = [
  { value: "9:16", label: "9:16 竖屏" },
  { value: "16:9", label: "16:9 横屏" },
  { value: "3:4", label: "3:4" },
  { value: "4:3", label: "4:3" },
  { value: "1:1", label: "1:1" },
  { value: "21:9", label: "21:9 电影宽屏" },
];

function makeFallbackModes(resolutions: string[]): DreaminaModelModeSpec[] {
  return [{ name: "m2v", flags: [{ flag: "--resolution", values: resolutions }] }];
}

export const FALLBACK_DREAMINA_MODELS: DreaminaVideoModelOption[] = [
  { model: "dreamina_happywan", displayName: "HappyWan", modes: makeFallbackModes(["480P", "720P", "1080P"]) },
  {
    model: "dreamina_happywan_prime",
    displayName: "HappyWan Prime",
    modes: makeFallbackModes(["480P", "720P", "1080P", "4K"]),
  },
  { model: "seedance_2.5", displayName: "即梦 Seedance 2.5", modes: makeFallbackModes(["480p", "720p", "1080p", "4k"]) },
  { model: "seedance_2.5_draft", displayName: "即梦 Seedance 2.5 (样片模式)", modes: makeFallbackModes(["480p"]) },
  { model: "seedance_2.5_flash", displayName: "即梦 Seedance 2.5 Flash", modes: makeFallbackModes(["480p", "720p"]) },
  { model: "seedance_2.6", displayName: "即梦 Seedance 2.6", modes: makeFallbackModes(["720p", "1080p", "4k"]) },
  { model: "seedance_2.6_flash", displayName: "即梦 Seedance 2.6 Flash", modes: makeFallbackModes(["480p", "720p", "1080p"]) },
  { model: "seedance_2.0_vip", displayName: "即梦 Seedance 2.0 VIP", modes: makeFallbackModes(["480p", "720p", "1080p", "4k"]) },
  { model: "dreamina_kling_45_preview", displayName: "Kling 4.5 Preview", modes: makeFallbackModes(["1080P"]) },
  {
    model: "dreamina_kling_45_preview_draft",
    displayName: "Kling 4.5 Preview（样片模式）",
    modes: makeFallbackModes(["480p"]),
  },
  { model: "dreamina_vidu_q4", displayName: "Vidu Q4", modes: makeFallbackModes(["720P", "1080P", "2K", "4K"]) },
  { model: "pixverse_v7", displayName: "PixVerse V7", modes: makeFallbackModes(["480P", "720P", "1080P", "2K"]) },
  { model: "wan_3.0", displayName: "Wan 3.0", modes: makeFallbackModes(["720P", "1080P"]) },
];

export function normalizeResolutionKey(raw?: string | null): string {
  const s = (raw || "").trim().toUpperCase();
  if (s === "480P" || s === "720P" || s === "1080P" || s === "2K" || s === "4K") {
    return s;
  }
  return DEFAULT_VIDEO_RESOLUTION;
}

export function formatResolutionLabel(resKey: string): string {
  const norm = normalizeResolutionKey(resKey);
  if (norm === "480P") return "480p（推荐·低消耗）";
  if (norm === "720P") return "720p";
  if (norm === "1080P") return "1080p";
  return norm;
}

export function ensureModelList(models?: DreaminaVideoModelOption[] | null): DreaminaVideoModelOption[] {
  return Array.isArray(models) && models.length > 0 ? models : FALLBACK_DREAMINA_MODELS;
}

export function withSelectedModelOption(
  models: DreaminaVideoModelOption[],
  selectedModel?: string | null,
): DreaminaVideoModelOption[] {
  const cur = (selectedModel || "").trim();
  if (!cur || models.some((m) => m.model === cur)) return models;
  return [...models, { model: cur, displayName: cur }];
}

export function getModelSupportedResolutions(
  models: DreaminaVideoModelOption[] | null | undefined,
  modelId?: string | null,
): string[] {
  const list = ensureModelList(models);
  const target = (modelId || "").trim();
  const matched =
    list.find((m) => m.model === target) ||
    FALLBACK_DREAMINA_MODELS.find((m) => m.model === target);
  if (matched?.modes && matched.modes.length > 0) {
    const mode = matched.modes.find((m) => m.name === "m2v") || matched.modes[0];
    const resFlag = mode?.flags?.find((f) => f.flag === "--resolution");
    if (Array.isArray(resFlag?.values) && resFlag.values.length > 0) {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const v of resFlag.values) {
        const key = (v || "").trim().toUpperCase();
        if (key && !seen.has(key)) {
          seen.add(key);
          out.push(key);
        }
      }
      if (out.length > 0) return out;
    }
  }
  return ["480P", "720P", "1080P"];
}

export function pickValidResolution(
  models: DreaminaVideoModelOption[] | null | undefined,
  modelId: string,
  preferred?: string | null,
): string {
  const supported = getModelSupportedResolutions(models, modelId);
  const prefKey = (preferred || "").trim().toUpperCase();
  if (prefKey && supported.includes(prefKey)) return prefKey;
  if (supported.includes(DEFAULT_VIDEO_RESOLUTION)) return DEFAULT_VIDEO_RESOLUTION;
  return supported[0] || DEFAULT_VIDEO_RESOLUTION;
}

export function getModelDisplayName(
  models: DreaminaVideoModelOption[] | null | undefined,
  modelId?: string | null,
): string {
  const id = (modelId || "").trim();
  if (!id) return "HappyWan";
  const found =
    ensureModelList(models).find((m) => m.model === id) ||
    FALLBACK_DREAMINA_MODELS.find((m) => m.model === id);
  return found?.displayName || id;
}
