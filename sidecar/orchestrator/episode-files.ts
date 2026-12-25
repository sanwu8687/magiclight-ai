import fs from "node:fs";
import path from "node:path";

export type EpisodeFileKind =
  | "script"
  | "assets_manifest"
  | "storyboard"
  | "dialogue_source"
  | "prompts_draft"
  | "draw_queue"
  | "timeline_bundle";

export function formatEpisodeCnPrefix(episodeId: string): string {
  const m = episodeId.trim().match(/^EP?(\d+)$/i);
  if (m) {
    return `第${String(Number(m[1])).padStart(2, "0")}集`;
  }
  return episodeId.trim() || "未命名集";
}

function getCanonicalRelPath(episodeId: string, kind: EpisodeFileKind): string {
  const prefix = formatEpisodeCnPrefix(episodeId);
  switch (kind) {
    case "script":
      return path.join("01_script", `${prefix}_剧本.md`);
    case "assets_manifest":
      return path.join("02_assets", `${prefix}_资产清单.json`);
    case "storyboard":
      return path.join("03_storyboard", `${prefix}_电影级分镜脚本.md`);
    case "dialogue_source":
      return path.join("04_prompts", `${prefix}_原剧台词.txt`);
    case "prompts_draft":
      return path.join("04_prompts", `${prefix}_Seedance提示词.md`);
    case "draw_queue":
      return path.join("04_prompts", `${prefix}_抽卡队列.json`);
    case "timeline_bundle":
      return path.join("06_timeline", `${prefix}_粗剪工程.opentake`);
  }
}

function getLegacyRelPath(episodeId: string, kind: EpisodeFileKind): string {
  switch (kind) {
    case "script":
      return path.join("01_script", `${episodeId}_script.md`);
    case "assets_manifest":
      return path.join("02_assets", "assets_manifest.json");
    case "storyboard":
      return path.join("03_storyboard", `${episodeId}_storyboard.md`);
    case "dialogue_source":
      return path.join("04_prompts", "dialogue_source.txt");
    case "prompts_draft":
      return path.join("04_prompts", "draft.md");
    case "draw_queue":
      return path.join("04_prompts", "draw_queue.json");
    case "timeline_bundle":
      return path.join("06_timeline", `${episodeId}.opentake`);
  }
}

/**
 * Resolve an episode output path using the `第XX集_<中文名>` convention for new
 * projects, while seamlessly falling back to legacy filenames if they already exist
 * on disk (preventing duplicate/split state in older projects).
 */
export function resolveEpisodeFile(epDir: string, episodeId: string, kind: EpisodeFileKind): string {
  const canonical = path.join(epDir, getCanonicalRelPath(episodeId, kind));
  if (fs.existsSync(canonical)) {
    return canonical;
  }
  const legacy = path.join(epDir, getLegacyRelPath(episodeId, kind));
  if (fs.existsSync(legacy)) {
    return legacy;
  }
  return canonical;
}

export function buildTakeVideoFileName(
  episodeId: string,
  gid: string,
  takeNum: number,
  variantLabel?: string | null,
): string {
  const cleanVariant = (variantLabel || "")
    .trim()
    .replace(/[<>:"/\\|?*\s]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  if (cleanVariant) {
    return `${formatEpisodeCnPrefix(episodeId)}_${gid}_${cleanVariant}_卡${takeNum}.mp4`;
  }
  return `${formatEpisodeCnPrefix(episodeId)}_${gid}_卡${takeNum}.mp4`;
}

export function buildTimelineExportPath(
  epDir: string,
  episodeId: string,
  format: "fcpxml" | "xmeml",
): string {
  const ext = format === "fcpxml" ? "fcpxml" : "xml";
  const prefix = formatEpisodeCnPrefix(episodeId);
  return path.join(epDir, "06_timeline", `${prefix}_粗剪时间线.${ext}`);
}
