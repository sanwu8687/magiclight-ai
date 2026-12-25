import { describe, expect, it } from "vitest";
import {
  DEFAULT_VIDEO_MODEL,
  DEFAULT_VIDEO_RESOLUTION,
  FALLBACK_DREAMINA_MODELS,
  formatResolutionLabel,
  getModelDisplayName,
  getModelSupportedResolutions,
  pickValidResolution,
} from "./dreaminaModels";

describe("dreaminaModels helpers", () => {
  it("defaults to HappyWan (dreamina_happywan) and 480P", () => {
    expect(DEFAULT_VIDEO_MODEL).toBe("dreamina_happywan");
    expect(DEFAULT_VIDEO_RESOLUTION).toBe("480P");
    expect(getModelDisplayName(FALLBACK_DREAMINA_MODELS, DEFAULT_VIDEO_MODEL)).toBe("HappyWan");
    expect(pickValidResolution(FALLBACK_DREAMINA_MODELS, DEFAULT_VIDEO_MODEL)).toBe("480P");
  });

  it("filters supported resolutions per model and falls back safely", () => {
    expect(getModelSupportedResolutions(FALLBACK_DREAMINA_MODELS, "dreamina_happywan")).toEqual([
      "480P",
      "720P",
      "1080P",
    ]);
    expect(getModelSupportedResolutions(FALLBACK_DREAMINA_MODELS, "dreamina_happywan_prime")).toEqual([
      "480P",
      "720P",
      "1080P",
      "4K",
    ]);
    expect(getModelSupportedResolutions(FALLBACK_DREAMINA_MODELS, "dreamina_kling_45_preview")).toEqual(["1080P"]);

    // Case-insensitive match
    expect(pickValidResolution(FALLBACK_DREAMINA_MODELS, "seedance_2.5", "480p")).toBe("480P");
    // Unsupported 480P falls back cleanly for 1080P-only model
    expect(pickValidResolution(FALLBACK_DREAMINA_MODELS, "dreamina_kling_45_preview", "480P")).toBe("1080P");
  });

  it("formats clear UI resolution labels", () => {
    expect(formatResolutionLabel("480P")).toContain("480p");
    expect(formatResolutionLabel("480P")).toContain("推荐");
    expect(formatResolutionLabel("1080P")).toBe("1080p");
    expect(formatResolutionLabel("4K")).toBe("4K");
  });
});
