import { useEffect, useState } from "react";
import { BookTemplate, Film, FileText, FolderOpen, Layers, Plus, Sparkles, Trash2, Upload, Video, X } from "lucide-react";
import { studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type { CreativeSourceType } from "../types";
import { DialogueLanguageSelect } from "./DialogueLanguageSelect";

interface VideoQueueEntry {
  id: string;
  title: string;
  videoPath?: string;
  file?: File;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

function stripExt(name: string): string {
  return name.replace(/\.[^/.]+$/, "").trim() || name;
}

function looksLikeMultiEpisodeScript(txt: string): boolean {
  const trimmed = txt.trim();
  if (!trimmed) return false;
  if (trimmed.length >= 800) return true;
  const explicitCount = (
    trimmed.match(/^(?:#{1,3}\s*)?(?:第\s*[0-9一二三四五六七八九十百零两]+\s*[集话回]|(?:EPISODE|EP\.?)\s*\d+)/gim) ||
    []
  ).length;
  if (explicitCount >= 2) return true;
  const epNums = new Set<string>();
  for (const m of trimmed.matchAll(/^[ \t]*(\d{1,3})\s*[-—–\.]\s*\d{1,2}(?=\s|$|[：:\u4e00-\u9fa5])/gm)) {
    epNums.add(m[1]);
  }
  return epNums.size >= 2;
}

export function CreateCreativeModal() {
  const {
    createCreativeModalOpen,
    createCreativeInitialSource,
    setCreateCreativeModalOpen,
    setCreativeBatchModalOpen,
    activeProject,
    creativeCategories,
    creativeTemplates,
    scriptEpisodes,
    refreshCreativeTemplates,
    refreshProjectEpisodes,
    refreshScriptEpisodes,
    refreshCreativeBatchStatus,
    openEpisode,
    openTemplateModal,
    setBusy,
    setError,
  } = useStudioStore();

  const [categoryId, setCategoryId] = useState("drama_promo");
  const [sourceType, setSourceType] = useState<CreativeSourceType | "TEMPLATE_REMIX">("MANUAL_BRIEF");
  const [title, setTitle] = useState("");
  const [briefText, setBriefText] = useState("");
  const [selectedTemplateUid, setSelectedTemplateUid] = useState("");
  const [templateRemixMode, setTemplateRemixMode] = useState<"ai_remix" | "slot_swap">("ai_remix");
  const [dialogueLanguage, setDialogueLanguage] = useState("中文");
  const [videoQueue, setVideoQueue] = useState<VideoQueueEntry[]>([]);
  const [singleVideoPath, setSingleVideoPath] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [autoSegment, setAutoSegment] = useState(true);
  const [autoAnalyze, setAutoAnalyze] = useState(false);
  const [autoLock, setAutoLock] = useState(false);
  const [concurrency, setConcurrency] = useState(2);
  const [dragOver, setDragOver] = useState(false);
  const [scriptFileName, setScriptFileName] = useState("");
  const [docxBase64, setDocxBase64] = useState("");
  const [scriptSplitInfo, setScriptSplitInfo] = useState("");
  const [splittingScript, setSplittingScript] = useState(false);
  const [pickedScriptEpNums, setPickedScriptEpNums] = useState<number[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (createCreativeModalOpen && activeProject) {
      const initCategory = activeProject.default_category || creativeCategories[0]?.id || "drama_promo";
      setCategoryId(initCategory);
      setSourceType(createCreativeInitialSource || "MANUAL_BRIEF");
      setTitle("");
      setBriefText("");
      setSelectedTemplateUid("");
      setVideoQueue([]);
      setSingleVideoPath("");
      setFolderPath("");
      setAutoSegment(true);
      setAutoAnalyze(false);
      setAutoLock(false);
      setConcurrency(2);
      setDragOver(false);
      setScriptFileName("");
      setDocxBase64("");
      setScriptSplitInfo("");
      setSplittingScript(false);
      setPickedScriptEpNums([]);
      void refreshCreativeTemplates();
      void refreshScriptEpisodes(activeProject.project_code);
    }
  }, [createCreativeModalOpen, createCreativeInitialSource, activeProject, creativeCategories, refreshCreativeTemplates, refreshScriptEpisodes]);

  if (!createCreativeModalOpen || !activeProject) return null;

  const selectedCategory = creativeCategories.find((c) => c.id === categoryId) || creativeCategories[0];
  const filteredTemplates = creativeTemplates.filter(
    (tpl) => !tpl.category_id || tpl.category_id === categoryId,
  );

  function addBrowserFiles(files: FileList | File[]) {
    const arr = Array.from(files).filter((f) => /\.(mp4|mov|mkv|webm|m4v|avi)$/i.test(f.name) || f.type.startsWith("video/"));
    if (arr.length === 0) return;
    setVideoQueue((prev) => [
      ...prev,
      ...arr.map((file, idx) => ({
        id: `F_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        title: stripExt(file.name),
        file,
      })),
    ]);
  }

  function addPathInputLines() {
    const lines = singleVideoPath
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
    if (lines.length === 0) return;
    setVideoQueue((prev) => [
      ...prev,
      ...lines.map((p, idx) => {
        const base = p.split(/[\\/]/).pop() || `视频_${prev.length + idx + 1}`;
        return {
          id: `P_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
          title: stripExt(base),
          videoPath: p,
        };
      }),
    ]);
    setSingleVideoPath("");
  }

  async function runImmediateScriptSplit(payload: {
    rawText?: string;
    docxBase64?: string;
    filename?: string;
  }) {
    if (!activeProject || splittingScript) return null;
    setSplittingScript(true);
    setError(null);
    setScriptSplitInfo("正在自动识别并按集拆解剧本...");
    try {
      const res = await studioApi.importProjectScriptLibrary(activeProject.project_code, {
        ...payload,
        replaceExisting: true,
      });
      await refreshScriptEpisodes(activeProject.project_code);
      const modeLabel =
        res.parseMode === "scene_prefix"
          ? "场次号(如1-1/2-1)"
          : res.parseMode === "explicit_header"
            ? "集标题"
            : "智能分段";
      setScriptSplitInfo(
        `已自动拆解为 ${res.totalEpisodes} 集（共 ${res.totalWords} 字 · 识别模式：${modeLabel}）`,
      );
      if (res.episodes[0]) {
        setPickedScriptEpNums([res.episodes[0].episode_num]);
      }
      return res;
    } catch (e) {
      setScriptSplitInfo("");
      setError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setSplittingScript(false);
    }
  }

  async function handleCreate() {
    if (!activeProject || submitting) return;
    setSubmitting(true);
    try {
      setError(null);

      if (sourceType === "VIDEO_REMIX") {
        const pendingPathLines = singleVideoPath
          .split(/\r?\n/)
          .map((l) => l.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean)
          .map((p, idx) => {
            const base = p.split(/[\\/]/).pop() || `视频_${idx + 1}`;
            return { id: `TMP_${idx}`, title: stripExt(base), videoPath: p } as VideoQueueEntry;
          });
        const mergedQueue = [...videoQueue, ...pendingPathLines];
        const cleanFolder = folderPath.trim();

        // If user entered nothing, still create a blank VIDEO_REMIX task cleanly
        if (mergedQueue.length === 0 && !cleanFolder) {
          setBusy("正在创建视频二创任务...");
          const created = await studioApi.createCreative(activeProject.project_code, {
            title: title.trim() || `${selectedCategory?.short_name || "视频二创"}任务`,
            category_id: categoryId,
            source_type: "VIDEO_REMIX",
            brief_text: briefText.trim(),
          });
          await refreshProjectEpisodes();
          setCreateCreativeModalOpen(false);
          await openEpisode(created.ep_uid, 2);
          return;
        }

        const browserEntries = mergedQueue.filter((q) => Boolean(q.file));
        const localEntries = mergedQueue.filter((q) => !q.file && Boolean(q.videoPath));
        const allCreatedEpUids: string[] = [];

        // 1. Upload browser files sequentially to keep payloads safe
        for (let i = 0; i < browserEntries.length; i += 1) {
          const entry = browserEntries[i];
          setBusy(`正在上传${autoSegment ? "并 FFmpeg 拉片" : ""} (${i + 1}/${browserEntries.length})：${entry.title}...`);
          const base64Data = await readFileAsBase64(entry.file!);
          if (autoSegment) {
            const ep = await studioApi.createCreative(activeProject.project_code, {
              title: entry.title || (mergedQueue.length === 1 && title.trim() ? title.trim() : entry.file!.name),
              category_id: categoryId,
              source_type: "VIDEO_REMIX",
              brief_text: briefText.trim(),
            });
            await studioApi.uploadReferenceVideo(ep.ep_uid, {
              base64Data,
              filename: entry.file!.name,
            });
            allCreatedEpUids.push(ep.ep_uid);
          } else {
            const res = await studioApi.batchCreateVideoCreatives(activeProject.project_code, {
              category_id: categoryId,
              items: [
                {
                  title: entry.title,
                  base64Data,
                  filename: entry.file!.name,
                  briefText: briefText.trim(),
                },
              ],
              autoSegment: false,
            });
            allCreatedEpUids.push(...res.epUids);
          }
        }

        // 2. Batch create from local paths / folder scan
        if (localEntries.length > 0 || cleanFolder) {
          setBusy(
            autoSegment
              ? "正在扫描目录并批量执行 FFmpeg 物理拉片..."
              : "正在批量创建视频二创任务...",
          );
          const batchRes = await studioApi.batchCreateVideoCreatives(activeProject.project_code, {
            category_id: categoryId,
            folderPath: cleanFolder || undefined,
            items: localEntries.map((le) => ({
              title: le.title,
              videoPath: le.videoPath,
              briefText: briefText.trim(),
            })),
            autoSegment,
            autoAnalyze: browserEntries.length === 0 && autoAnalyze,
            autoLock,
            concurrency,
            extraInstruction: briefText.trim() || undefined,
          });
          allCreatedEpUids.push(...batchRes.epUids);
        }

        // 3. If both browser files & autoAnalyze, start batch analysis for all created items
        if (browserEntries.length > 0 && autoAnalyze && allCreatedEpUids.length > 0) {
          setBusy("正在启动后台批量反推队列...");
          await studioApi.startCreativeBatch(activeProject.project_code, {
            mode: "video_pipeline",
            epUids: allCreatedEpUids,
            concurrency,
            skipExisting: false,
            autoLock,
            extraInstruction: briefText.trim() || undefined,
          });
        }

        await refreshProjectEpisodes();
        await refreshCreativeBatchStatus(activeProject.project_code);
        setCreateCreativeModalOpen(false);
        if (autoAnalyze && allCreatedEpUids.length > 1) {
          setCreativeBatchModalOpen(true);
        } else if (allCreatedEpUids.length > 0) {
          await openEpisode(allCreatedEpUids[0], 2);
        }
        return;
      }

      if (sourceType === "SCRIPT_EXTEND") {
        let initialBrief = briefText.trim();
        let currentEpisodes = scriptEpisodes;
        if (currentEpisodes.length === 0 && (docxBase64 || initialBrief.length > 0)) {
          setBusy("正在自动拆解剧本全集并入库项目剧本库...");
          const imported = await studioApi.importProjectScriptLibrary(activeProject.project_code, {
            rawText: docxBase64 ? undefined : initialBrief,
            docxBase64: docxBase64 || undefined,
            filename: scriptFileName || undefined,
            replaceExisting: true,
          });
          currentEpisodes = imported.episodes;
          await refreshScriptEpisodes(activeProject.project_code);
        }

        const chosenEpNums =
          pickedScriptEpNums.length > 0
            ? pickedScriptEpNums
            : currentEpisodes[0]
              ? [currentEpisodes[0].episode_num]
              : [];
        const finalTitle =
          title.trim() ||
          (scriptFileName ? `${stripExt(scriptFileName)}_创意衍生` : `${selectedCategory?.short_name || "剧本"}衍生创意`);

        setBusy("正在创建剧本延申创意台...");
        const created = await studioApi.createCreative(activeProject.project_code, {
          title: finalTitle,
          category_id: categoryId,
          source_type: "SCRIPT_EXTEND",
          brief_text:
            currentEpisodes.length > 0
              ? `全剧已拆为 ${currentEpisodes.length} 集${chosenEpNums.length > 0 ? `（预选第 ${chosenEpNums.join("、")} 集）` : ""}`
              : initialBrief,
          blueprint:
            chosenEpNums.length > 0
              ? {
                  category_id: categoryId,
                  source_type: "SCRIPT_EXTEND",
                  title: finalTitle,
                  hook: "",
                  style_dna: "",
                  target_total_seconds: 35,
                  selected_episode_nums: chosenEpNums,
                  beats: [],
                }
              : undefined,
        });
        await refreshProjectEpisodes();
        setCreateCreativeModalOpen(false);
        await openEpisode(created.ep_uid, 2);
        return;
      }

      // TEMPLATE_REMIX: call backend remixProjectFromTemplate directly (never persists TEMPLATE_REMIX into SQLite)
      if (sourceType === "TEMPLATE_REMIX") {
        if (!selectedTemplateUid) {
          throw new Error("请先选择一个爆款模板，或点击下方去模板库查看/沉淀模板");
        }
        setBusy(
          templateRemixMode === "ai_remix"
            ? "正在基于爆款模板与剧本剧情进行 AI 二创..."
            : "正在套用爆款模板结构生成创意单...",
        );
        const remixed = await studioApi.remixProjectFromTemplate(activeProject.project_code, {
          templateUid: selectedTemplateUid,
          mode: templateRemixMode,
          scriptEpisodeNums: pickedScriptEpNums,
          customBrief: briefText.trim() || undefined,
          title: title.trim() || undefined,
          dialogueLanguage,
          storyboardOnly: true,
        });
        await refreshProjectEpisodes();
        setCreateCreativeModalOpen(false);
        await openEpisode(remixed.episode.ep_uid, 3);
        return;
      }

      // MANUAL_BRIEF
      setBusy("正在创建创意单...");
      const created = await studioApi.createCreative(activeProject.project_code, {
        title: title.trim() || `${selectedCategory?.short_name || "创意"}视频`,
        category_id: categoryId,
        source_type: "MANUAL_BRIEF",
        brief_text: briefText.trim(),
      });
      if (selectedTemplateUid) {
        setBusy("正在套用爆款模板结构...");
        await studioApi.applyCreativeTemplate(created.ep_uid, { templateUid: selectedTemplateUid });
      }
      await refreshProjectEpisodes();
      setCreateCreativeModalOpen(false);
      await openEpisode(created.ep_uid, 2);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      setSubmitting(false);
    }
  }

  const sourceOptions: Array<{
    id: CreativeSourceType | "TEMPLATE_REMIX";
    title: string;
    desc: string;
    icon: JSX.Element;
  }> = [
    {
      id: "MANUAL_BRIEF",
      title: "手动创意方案",
      desc: "输入创意灵感/结构 Brief 或套用爆款模板，结合资产库自动拆解短节拍并生成首帧与抽卡任务。",
      icon: <Sparkles size={15} color="#60A5FA" />,
    },
    {
      id: "VIDEO_REMIX",
      title: "批量视频反推二创",
      desc: "支持一次多选/拖拽多个视频或扫描本地文件夹，批量建单 + FFmpeg 拉片 + 后台并发反推生成。",
      icon: <Video size={15} color="#A855F7" />,
    },
    {
      id: "SCRIPT_EXTEND",
      title: "剧本全集智能选集延申",
      desc: "支持 .txt/.md/.docx 全集导入自动拆集，人工勾选或 AI 推荐黄金单集/跨集组合再发散创意。",
      icon: <FileText size={15} color="#34D399" />,
    },
    {
      id: "TEMPLATE_REMIX",
      title: "爆款模板二创",
      desc: "选择已保存的爆款模板骨架，结合本项目剧本剧情与资产库直接 AI 二创或换角复刻。",
      icon: <BookTemplate size={15} color="#F472B6" />,
    },
  ];

  const pendingLineCount = singleVideoPath
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean).length;
  const totalQueuedVideos = videoQueue.length + pendingLineCount;

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 80,
        background: "rgba(5, 8, 13, 0.78)",
        backdropFilter: "blur(4px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
      }}
      onClick={() => setCreateCreativeModalOpen(false)}
    >
      <div
        className="ot-panel ot-studio-scroll"
        style={{
          width: "min(820px, 100%)",
          maxHeight: "90vh",
          overflowY: "auto",
          padding: 20,
          display: "flex",
          flexDirection: "column",
          gap: 16,
          boxShadow: "0 20px 50px rgba(0, 0, 0, 0.65)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Film size={17} color="#60A5FA" />
            <div>
              <div style={{ fontSize: 16, fontWeight: 700 }}>新建 AI 创意视频</div>
              <div style={{ fontSize: 11.5, color: "#9AA7BD" }}>
                项目：{activeProject.project_name} ({activeProject.project_code}) · 手动选定创作大类与创意来源
              </div>
            </div>
          </div>
          <button type="button" className="ot-btn" onClick={() => setCreateCreativeModalOpen(false)}>
            <X size={14} />
          </button>
        </div>

        {/* Step 1: Category */}
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8, color: "#E2E8F0" }}>
            ① 手动选择创作大类
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
            {creativeCategories.map((cat) => {
              const selected = cat.id === categoryId;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCategoryId(cat.id)}
                  style={{
                    textAlign: "left",
                    padding: "10px 12px",
                    borderRadius: 8,
                    border: `1px solid ${selected ? cat.badge_color : "#263145"}`,
                    background: selected ? "rgba(37, 99, 235, 0.14)" : "#0F141E",
                    color: "#EEF2F8",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 700 }}>
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: "50%",
                          background: cat.badge_color,
                          display: "inline-block",
                        }}
                      />
                      {cat.name}
                    </span>
                    <span style={{ fontSize: 10.5, color: "#9AA7BD" }}>
                      {cat.allowed_shot_seconds.join("/")}s · {cat.prefer_keyframe_first ? "先图后视频" : "多图参考"}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: "#9AA7BD", lineHeight: 1.45 }}>{cat.description}</div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Step 2: Source */}
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8, color: "#E2E8F0" }}>
            ② 选择创意来源
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
            {sourceOptions.map((opt) => {
              const selected = sourceType === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSourceType(opt.id)}
                  style={{
                    textAlign: "left",
                    padding: "10px 11px",
                    borderRadius: 8,
                    border: `1px solid ${selected ? "#3B82F6" : "#232C3D"}`,
                    background: selected ? "rgba(37, 99, 235, 0.16)" : "#0E131C",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 5,
                    color: "#EEF2F8",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12.5, fontWeight: 700 }}>
                    {opt.icon} {opt.title}
                  </div>
                  <div style={{ fontSize: 11, color: "#8F9BB0", lineHeight: 1.45 }}>{opt.desc}</div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Step 3: Source-Specific Inputs */}
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {sourceType !== "VIDEO_REMIX" && (
            <label style={{ fontSize: 12, color: "#CBD5E1" }}>
              ③ 作品标题
              <input
                className="ot-input"
                style={{ width: "100%", marginTop: 4 }}
                placeholder={`例如：${selectedCategory?.short_name || "创意"}测试_爆款前3秒`}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
          )}

          {sourceType === "MANUAL_BRIEF" && (
            <>
              <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                可选：起步套用已有爆款模板（留空则直接自由创作）
                <select
                  className="ot-input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={selectedTemplateUid}
                  onChange={(e) => setSelectedTemplateUid(e.target.value)}
                >
                  <option value="">-- 不套用模板（从零 AI 编排） --</option>
                  {filteredTemplates.map((tpl) => {
                    let beatsCount = 0;
                    try {
                      beatsCount = (JSON.parse(tpl.blueprint_json) as { beats?: unknown[] })?.beats?.length || 0;
                    } catch {
                      beatsCount = 0;
                    }
                    return (
                      <option key={tpl.template_uid} value={tpl.template_uid}>
                        {tpl.name}（{beatsCount} 镜 · {tpl.created_at.slice(0, 10)}）
                      </option>
                    );
                  })}
                </select>
              </label>
              <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                初始创意方案 / 灵感描述（可在进入编排台后再继续修改并 AI 编译）
                <textarea
                  className="ot-input ot-studio-scroll"
                  style={{ width: "100%", height: 96, marginTop: 4, lineHeight: 1.55 }}
                  placeholder="例如：3秒高能开场——雨夜街头主角手持发光精华液特写，镜头急速拉远切换至霓虹实验室场景对比使用前后质感，结尾给出行动钩子..."
                  value={briefText}
                  onChange={(e) => setBriefText(e.target.value)}
                />
              </label>
            </>
          )}

          {sourceType === "TEMPLATE_REMIX" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "flex-end", gap: 8 }}>
                <label style={{ flex: 1, fontSize: 12, color: "#CBD5E1" }}>
                  选择爆款模板骨架
                  <select
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={selectedTemplateUid}
                    onChange={(e) => setSelectedTemplateUid(e.target.value)}
                  >
                    <option value="">-- 请选择一个爆款模板 --</option>
                    {filteredTemplates.map((tpl) => {
                      let beatsCount = 0;
                      try {
                        beatsCount = (JSON.parse(tpl.blueprint_json) as { beats?: unknown[] })?.beats?.length || 0;
                      } catch {
                        beatsCount = 0;
                      }
                      return (
                        <option key={tpl.template_uid} value={tpl.template_uid}>
                          {tpl.name}（{beatsCount} 镜 · {tpl.created_at.slice(0, 10)}）
                        </option>
                      );
                    })}
                  </select>
                </label>
                <button
                  type="button"
                  className="ot-btn"
                  style={{ height: 32, borderColor: "#A855F7", color: "#D8B4FE" }}
                  onClick={() => {
                    setCreateCreativeModalOpen(false);
                    openTemplateModal(null);
                  }}
                >
                  <BookTemplate size={12} /> 去模板库精确映射槽位 →
                </button>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 220px", gap: 10 }}>
                <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                  二创模式
                  <select
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={templateRemixMode}
                    onChange={(e) => setTemplateRemixMode(e.target.value as "ai_remix" | "slot_swap")}
                  >
                    <option value="ai_remix">AI 融合剧本与资产深度二创（保留爆款节奏改写剧情）</option>
                    <option value="slot_swap">仅替换资产槽位极速复刻（0 LLM 等待）</option>
                  </select>
                </label>
                <div>
                  <div style={{ fontSize: 12, color: "#CBD5E1", marginBottom: 4 }}>对白语言</div>
                  <DialogueLanguageSelect label="" value={dialogueLanguage} onChange={setDialogueLanguage} />
                </div>
              </div>

              {scriptEpisodes.length > 0 && templateRemixMode === "ai_remix" && (
                <div>
                  <div style={{ fontSize: 11.5, color: "#9AA7BD", marginBottom: 4 }}>
                    可选：融合本项目剧本分集（已选 {pickedScriptEpNums.length} 集）
                  </div>
                  <div className="ot-studio-scroll" style={{ maxHeight: 80, overflowY: "auto", display: "flex", gap: 5, flexWrap: "wrap" }}>
                    {scriptEpisodes.map((se) => {
                      const picked = pickedScriptEpNums.includes(se.episode_num);
                      return (
                        <button
                          key={se.script_ep_uid}
                          type="button"
                          onClick={() =>
                            setPickedScriptEpNums((prev) =>
                              prev.includes(se.episode_num)
                                ? prev.filter((n) => n !== se.episode_num)
                                : [...prev, se.episode_num].sort((a, b) => a - b),
                            )
                          }
                          style={{
                            height: 22,
                            padding: "0 7px",
                            borderRadius: 5,
                            fontSize: 11,
                            cursor: "pointer",
                            border: `1px solid ${picked ? "#F472B6" : "#263145"}`,
                            background: picked ? "rgba(244,114,182,0.16)" : "#10141D",
                            color: picked ? "#FBCFE8" : "#CBD5E1",
                          }}
                        >
                          {se.episode_label} ({se.hook_score}分)
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                补充二创要求（可选）
                <input
                  type="text"
                  className="ot-input"
                  style={{ width: "100%", marginTop: 4 }}
                  placeholder="例如：把主角换成本项目 @女主，反转剧情改在雨夜发生..."
                  value={briefText}
                  onChange={(e) => setBriefText(e.target.value)}
                />
              </label>
            </div>
          )}

          {sourceType === "VIDEO_REMIX" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {/* Multi-file Drop Zone */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  if (e.dataTransfer.files?.length) addBrowserFiles(e.dataTransfer.files);
                }}
                style={{
                  border: `1.5px dashed ${dragOver ? "#A855F7" : "#334155"}`,
                  borderRadius: 8,
                  padding: "12px 14px",
                  background: dragOver ? "rgba(168, 85, 247, 0.12)" : "#0B0E14",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ fontSize: 12, color: "#CBD5E1" }}>
                  <div style={{ fontWeight: 700, color: "#F1F5F9" }}>③ 批量导入参考视频（支持多选 / 拖拽 MP4 / MOV）</div>
                  <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 2 }}>
                    每个视频将自动创建为一条独立的创意单任务，支持随后一键后台批量拉片反推。
                  </div>
                </div>
                <label className="ot-btn ot-btn-primary" style={{ cursor: "pointer", whiteSpace: "nowrap" }}>
                  <Upload size={13} /> 批量选择视频文件
                  <input
                    type="file"
                    accept="video/*"
                    multiple
                    style={{ display: "none" }}
                    onChange={(e) => {
                      if (e.target.files?.length) addBrowserFiles(e.target.files);
                      e.target.value = "";
                    }}
                  />
                </label>
              </div>

              {/* Local folder + multi-line local paths */}
              <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 8 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <FolderOpen size={14} color="#60A5FA" />
                  <input
                    className="ot-input"
                    style={{ flex: 1 }}
                    placeholder="批量扫描本地视频文件夹路径（可选），例如 F:\Videos\对标爆款合集"
                    value={folderPath}
                    onChange={(e) => setFolderPath(e.target.value)}
                  />
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <textarea
                    className="ot-input ot-studio-scroll"
                    style={{ flex: 1, height: 54, fontSize: 11.5, lineHeight: 1.45 }}
                    placeholder="或者逐行粘贴多个本地视频文件路径（每行一个 MP4/MOV 路径）..."
                    value={singleVideoPath}
                    onChange={(e) => setSingleVideoPath(e.target.value)}
                  />
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 54, padding: "0 10px", fontSize: 11.5 }}
                    disabled={pendingLineCount === 0}
                    onClick={addPathInputLines}
                  >
                    <Plus size={12} /> 加入队列
                  </button>
                </div>
              </div>

              {/* Video Queue List */}
              {videoQueue.length > 0 && (
                <div
                  className="ot-studio-scroll"
                  style={{
                    maxHeight: 160,
                    overflowY: "auto",
                    border: "1px solid #263145",
                    borderRadius: 8,
                    padding: 8,
                    background: "#0B0E14",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5, color: "#9AA7BD" }}>
                    <span>待建单视频队列（{videoQueue.length} 个）</span>
                    <button
                      type="button"
                      className="ot-btn"
                      style={{ height: 20, fontSize: 10.5 }}
                      onClick={() => setVideoQueue([])}
                    >
                      清空队列
                    </button>
                  </div>
                  {videoQueue.map((item, idx) => (
                    <div
                      key={item.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "4px 6px",
                        borderRadius: 5,
                        background: "#10141D",
                      }}
                    >
                      <span style={{ fontSize: 11, color: "#647188", fontFamily: "monospace", width: 22 }}>
                        #{idx + 1}
                      </span>
                      <input
                        className="ot-input"
                        style={{ flex: 1, height: 24, fontSize: 11.5 }}
                        value={item.title}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setVideoQueue((prev) => prev.map((q) => (q.id === item.id ? { ...q, title: nextVal } : q)));
                        }}
                      />
                      <span style={{ fontSize: 10.5, color: "#8F9BB0", maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {item.file ? item.file.name : item.videoPath}
                      </span>
                      <button
                        type="button"
                        className="ot-btn ot-btn-danger"
                        style={{ height: 24, padding: "0 6px" }}
                        onClick={() => setVideoQueue((prev) => prev.filter((q) => q.id !== item.id))}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Batch automation checkboxes */}
              <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "center", fontSize: 12, color: "#CBD5E1" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                  <input type="checkbox" checked={autoSegment} onChange={(e) => setAutoSegment(e.target.checked)} />
                  创建时自动 FFmpeg 物理拉片切镜
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                  <input type="checkbox" checked={autoAnalyze} onChange={(e) => setAutoAnalyze(e.target.checked)} />
                  创建后后台并发多模态反推蓝图
                </label>
                {autoAnalyze && (
                  <>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                      <input type="checkbox" checked={autoLock} onChange={(e) => setAutoLock(e.target.checked)} />
                      反推完成自动锁本
                    </label>
                    <select
                      className="ot-input"
                      style={{ height: 24, fontSize: 11.5 }}
                      value={concurrency}
                      onChange={(e) => setConcurrency(Number(e.target.value))}
                    >
                      <option value={1}>并发 1 路</option>
                      <option value={2}>并发 2 路</option>
                      <option value={3}>并发 3 路</option>
                    </select>
                  </>
                )}
              </div>

              <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                统一二创目标 / 补充说明（可选，会随批量反推一并传入）
                <textarea
                  className="ot-input ot-studio-scroll"
                  style={{ width: "100%", height: 64, marginTop: 4, lineHeight: 1.5 }}
                  placeholder="例如：保留原片前三秒快切节奏与运镜张力，把主角和核心道具替换成当前资产库品牌元素..."
                  value={briefText}
                  onChange={(e) => setBriefText(e.target.value)}
                />
              </label>
            </div>
          )}

          {sourceType === "SCRIPT_EXTEND" && (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "#CBD5E1" }}>
                  导入或粘贴剧本即**自动按集拆解**（支持 `.txt/.md/.docx`，识别 `第X集` 与 `1-1/2-1`）
                </span>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {briefText.trim().length > 0 && !docxBase64 && (
                    <button
                      type="button"
                      className="ot-btn"
                      style={{ height: 26, fontSize: 11 }}
                      disabled={splittingScript}
                      onClick={() =>
                        void runImmediateScriptSplit({
                          rawText: briefText,
                          filename: scriptFileName || undefined,
                        })
                      }
                    >
                      {splittingScript ? "拆集中..." : "按当前文本拆集"}
                    </button>
                  )}
                  <label
                    className="ot-btn ot-btn-primary"
                    style={{ cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11 }}
                  >
                    <Upload size={12} />
                    {splittingScript ? "拆集中..." : scriptFileName || "导入 .txt / .md / .docx 自动拆集"}
                    <input
                      type="file"
                      accept=".txt,.md,.docx,text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                      style={{ display: "none" }}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        e.target.value = "";
                        setScriptFileName(f.name);
                        if (/\.docx$/i.test(f.name)) {
                          void readFileAsBase64(f).then((b64) => {
                            setDocxBase64(b64);
                            setBriefText("");
                            void runImmediateScriptSplit({ docxBase64: b64, filename: f.name });
                          });
                        } else {
                          setDocxBase64("");
                          void f.text().then((txt) => {
                            setBriefText(txt);
                            void runImmediateScriptSplit({ rawText: txt, filename: f.name });
                          });
                        }
                      }}
                    />
                  </label>
                </div>
              </div>
              <textarea
                className="ot-input ot-studio-scroll"
                style={{ width: "100%", height: 96, lineHeight: 1.55 }}
                placeholder="直接粘贴全集剧本或 1-1/2-1 场景本（粘贴后自动识别拆集），也可点击上方导入 Word/文本文件..."
                value={briefText}
                onPaste={(e) => {
                  const pasted = e.clipboardData.getData("text");
                  if (looksLikeMultiEpisodeScript(pasted)) {
                    setDocxBase64("");
                    void runImmediateScriptSplit({ rawText: pasted });
                  }
                }}
                onChange={(e) => {
                  setBriefText(e.target.value);
                  if (docxBase64) setDocxBase64("");
                }}
              />

              {(scriptSplitInfo || scriptEpisodes.length > 0) && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: 7,
                    background: "#0B0E14",
                    border: "1px solid #263145",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 11.5, color: "#34D399", fontWeight: 700 }}>
                      {scriptSplitInfo || `当前项目剧本库已拆解 ${scriptEpisodes.length} 集（可直接点选预选集数）`}
                    </span>
                    <span style={{ fontSize: 10.5, color: "#8F9BB0" }}>
                      已预选 {pickedScriptEpNums.length} 集（进入创意台可随时增减或让 AI 推荐组合）
                    </span>
                  </div>
                  {scriptEpisodes.length > 0 && (
                    <div
                      className="ot-studio-scroll"
                      style={{ maxHeight: 84, overflowY: "auto", display: "flex", gap: 5, flexWrap: "wrap" }}
                    >
                      {scriptEpisodes.map((se) => {
                        const picked = pickedScriptEpNums.includes(se.episode_num);
                        return (
                          <button
                            key={se.script_ep_uid}
                            type="button"
                            onClick={() =>
                              setPickedScriptEpNums((prev) =>
                                prev.includes(se.episode_num)
                                  ? prev.filter((n) => n !== se.episode_num)
                                  : [...prev, se.episode_num].sort((a, b) => a - b),
                              )
                            }
                            style={{
                              height: 22,
                              padding: "0 7px",
                              borderRadius: 5,
                              fontSize: 11,
                              cursor: "pointer",
                              border: `1px solid ${picked ? "#34D399" : "#263145"}`,
                              background: picked ? "rgba(16,185,129,0.16)" : "#10141D",
                              color: picked ? "#6EE7B7" : "#CBD5E1",
                            }}
                          >
                            {se.episode_label} ({se.hook_score}分)
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <div style={{ fontSize: 11.5, color: "#9AA7BD" }}>
            {sourceType === "VIDEO_REMIX" && (totalQueuedVideos > 0 || folderPath.trim()) && (
              <span style={{ color: "#D8B4FE", display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Layers size={12} /> 即将批量创建{" "}
                {folderPath.trim() ? `${totalQueuedVideos} + 目录扫描` : totalQueuedVideos} 条视频二创任务
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="ot-btn" onClick={() => setCreateCreativeModalOpen(false)}>
              取消
            </button>
            <button type="button" className="ot-btn ot-btn-primary" disabled={submitting} onClick={() => void handleCreate()}>
              <Sparkles size={13} />{" "}
              {submitting
                ? "处理中..."
                : sourceType === "VIDEO_REMIX" && (totalQueuedVideos > 1 || Boolean(folderPath.trim()))
                  ? "批量创建视频二创任务"
                  : "创建并进入创意编排台"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
