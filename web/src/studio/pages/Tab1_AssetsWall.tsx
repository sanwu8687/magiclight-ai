import { useEffect, useState, type ChangeEvent } from "react";
import { AlertTriangle, CheckCircle2, FileText, RefreshCw, Upload, ArrowRight, User, Image as ImageIcon, Lock, Wand2 } from "lucide-react";
import { mediaStreamUrl, studioApi } from "../api";
import { AssetRemixModal } from "../components/AssetRemixModal";
import { useStudioStore } from "../store/useStudioStore";
import { StatusBadge } from "../components/StatusBadge";
import type { StudioAssetCategory } from "../types";

export function Tab1AssetsWall() {
  const {
    episodeDetail,
    globalAssets,
    setActiveTab,
    setMainMode,
    openProject,
    refreshActiveEpisode,
    setBusy,
    setError,
  } = useStudioStore();

  const [showScriptEditor, setShowScriptEditor] = useState(false);
  const [scriptDraft, setScriptDraft] = useState("");
  const [batchMessage, setBatchMessage] = useState<string | null>(null);
  const [remixOpen, setRemixOpen] = useState(false);

  useEffect(() => {
    if (episodeDetail) {
      setScriptDraft(episodeDetail.script_text);
    }
  }, [episodeDetail?.episode.ep_uid, episodeDetail?.script_text]);

  if (!episodeDetail) {
    return (
      <div style={{ padding: 36, color: "#9AA7BD" }}>
        请先在左侧选择一集，或点击【切集】导入剧本。
      </div>
    );
  }

  const { episode, project, assets } = episodeDetail;
  const readyAssets = assets.filter((a) => a.status === "READY" || a.status === "EXEMPT");
  const missingAssets = assets.filter((a) => a.status === "MISSING");
  const charCount = assets.filter((a) => a.category === "character").length;
  const sceneCount = assets.filter((a) => a.category === "scene").length;

  async function runBusy(label: string, fn: () => Promise<unknown>) {
    try {
      setError(null);
      setBusy(label);
      await fn();
      await refreshActiveEpisode();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  function handleUploadMissing(alias: string, cat: StudioAssetCategory) {
    return (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        void runBusy(`上传补图 ${file.name}...`, () =>
          studioApi.uploadAsset(project.project_code, {
            episode_id: episode.episode_id,
            category: cat,
            script_alias: alias,
            filename: file.name,
            base64Data: String(reader.result || ""),
          }),
        );
      };
      reader.readAsDataURL(file);
    };
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Page Header */}
      <div style={{ padding: "16px 20px 12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>
            {episode.episode_id} 本集资产归档与真实白名单对照墙
          </h2>
          <div style={{ fontSize: 12, color: "#9AA7BD", marginTop: 4 }}>
            全本资产映射与剧本需求核验 ｜ 红卡清零后解锁分镜师提示词生成
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            className="ot-btn"
            style={{ borderColor: "#8B5CF6", color: "#C4B5FD" }}
            onClick={() => setRemixOpen(true)}
          >
            <Wand2 size={13} /> AI 资产二创 / 定帧
          </button>
          <button type="button" className="ot-btn" onClick={() => setShowScriptEditor((v) => !v)}>
            <FileText size={13} /> {showScriptEditor ? "收起剧本" : "编辑本集剧本"}
          </button>
          <button
            type="button"
            className="ot-btn"
            onClick={() => void runBusy("正在扫描剧本需求...", () => studioApi.scanEpisodeAssets(episode.ep_uid))}
          >
            <RefreshCw size={13} /> 扫描剧本需求
          </button>
          <button type="button" className="ot-btn" onClick={() => setMainMode("global_assets")}>
            同步全本资产库
          </button>
        </div>
      </div>

      {/* Collapsible Script Editor */}
      {showScriptEditor && (
        <div style={{ padding: "0 20px 12px" }}>
          <div className="ot-panel" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 12, fontWeight: 700 }}>{episode.episode_id}_script.md</span>
              <button
                type="button"
                className="ot-btn ot-btn-primary"
                onClick={() =>
                  void runBusy("保存剧本并重扫资产...", async () => {
                    await studioApi.saveEpisodeScript(episode.ep_uid, scriptDraft);
                    await studioApi.scanEpisodeAssets(episode.ep_uid);
                    setShowScriptEditor(false);
                  })
                }
              >
                保存并自动扫描
              </button>
            </div>
            <textarea
              className="ot-input ot-studio-scroll"
              style={{ height: 140, fontFamily: "monospace", lineHeight: 1.55 }}
              placeholder={"示例：\n场景：顶楼办公室_夜内\n顾沉：合同签好了吗？"}
              value={scriptDraft}
              onChange={(e) => setScriptDraft(e.target.value)}
            />
          </div>
        </div>
      )}

      {/* Main 2-Column Wall */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          padding: "0 20px 16px",
          display: "grid",
          gridTemplateColumns: "290px 1fr",
          gap: 14,
          overflow: "hidden",
        }}
      >
        {/* Left: Scanned Requirements */}
        <div className="ot-panel ot-studio-scroll" style={{ padding: 14, overflowY: "auto", display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 13.5, fontWeight: 700 }}>
            本集剧本扫描需求 ({episode.episode_id}_script.md)
          </div>

          <div style={{ fontSize: 11.5, color: "#9AA7BD", lineHeight: 1.7 }}>
            <div>
              角色：{assets.filter((a) => a.category === "character").map((a) => a.script_alias || a.tag_name).join("、") || "暂未提取"}
            </div>
            <div>
              场景：{assets.filter((a) => a.category === "scene").map((a) => a.script_alias || a.tag_name).join("、") || "暂未提取"}
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
            {assets.map((a) => {
              const isMiss = a.status === "MISSING";
              return (
                <div
                  key={a.asset_uid}
                  style={{
                    padding: "7px 10px",
                    borderRadius: 7,
                    background: isMiss ? "rgba(245, 158, 11, 0.12)" : "rgba(37, 99, 235, 0.14)",
                    border: `1px solid ${isMiss ? "rgba(245, 158, 11, 0.48)" : "rgba(59, 130, 246, 0.35)"}`,
                    color: isMiss ? "#FCD34D" : "#93C5FD",
                    fontSize: 12,
                    fontWeight: 500,
                    display: "flex",
                    alignItems: "center",
                    gap: 7,
                  }}
                >
                  {isMiss ? (
                    <AlertTriangle size={13} color="#FBBF24" />
                  ) : a.category === "character" ? (
                    <User size={13} color="#60A5FA" />
                  ) : (
                    <ImageIcon size={13} color="#60A5FA" />
                  )}
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {a.tag_name} {isMiss ? "(缺失)" : ""}
                  </span>
                </div>
              );
            })}
          </div>

          <div style={{ marginTop: "auto", paddingTop: 10, borderTop: "1px solid #1E2636", fontSize: 11.5, color: "#647188" }}>
            已提取：{charCount} 角色 / {sceneCount} 场景
          </div>
        </div>

        {/* Right: Physical Asset Whitelist Cards */}
        <div className="ot-panel ot-studio-scroll" style={{ padding: 14, overflowY: "auto", display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 13.5, fontWeight: 700 }}>
            本地物理资产白名单 ({episode.episode_id}/02_assets/)
          </div>

          {assets.length === 0 ? (
            <div style={{ padding: 32, textAlign: "center", color: "#647188", fontSize: 12.5 }}>
              尚无资产条目。点击右上角【编辑本集剧本】填入对白或点击【扫描剧本需求】。
            </div>
          ) : (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(310px, 1fr))",
                gap: 12,
                alignContent: "start",
              }}
            >
              {assets.map((a) => {
                const isMissing = a.status === "MISSING";
                return (
                  <div
                    key={a.asset_uid}
                    className={`ot-card ${isMissing ? "is-missing" : "is-ready"}`}
                    style={{ display: "flex", gap: 12, alignItems: "stretch" }}
                  >
                    {/* Left Thumbnail / Missing Placeholder */}
                    {isMissing ? (
                      <div
                        style={{
                          width: 82,
                          minHeight: 106,
                          borderRadius: 7,
                          border: "1px dashed rgba(239,68,68,0.65)",
                          background: "rgba(239,68,68,0.08)",
                          display: "flex",
                          flexDirection: "column",
                          alignItems: "center",
                          justifyContent: "center",
                          gap: 4,
                          flexShrink: 0,
                          padding: 6,
                          textAlign: "center",
                        }}
                      >
                        <AlertTriangle size={20} color="#F87171" />
                        <span style={{ fontSize: 10, color: "#FCA5A5" }}>未检测到物理文件</span>
                      </div>
                    ) : (
                      <img
                        src={mediaStreamUrl(a.abs_path) || ""}
                        alt={a.tag_name}
                        style={{
                          width: 82,
                          height: 106,
                          objectFit: "cover",
                          borderRadius: 7,
                          background: "#0B0E14",
                          flexShrink: 0,
                        }}
                      />
                    )}

                    {/* Right Metadata */}
                    <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 6 }}>
                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <StatusBadge
                          status={isMissing ? "BLOCKED" : a.status === "EXEMPT" ? "LOCKED" : "SYNCED"}
                          text={isMissing ? "缺失参考图 MISSING_ASSET" : a.status === "EXEMPT" ? "纯文生免垫图" : "已就绪"}
                        />
                      </div>

                      <div>
                        <div style={{ fontSize: 14, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis" }}>
                          {a.tag_name}
                        </div>
                        <div style={{ fontSize: 11.5, color: "#9AA7BD", marginTop: 2 }}>
                          {a.category === "character"
                            ? "人物"
                            : a.category === "product"
                              ? "商品"
                              : a.category === "scene"
                                ? "场景"
                                : a.category === "style_ref"
                                  ? "风格卡"
                                  : a.category === "keyframe"
                                    ? "首尾帧"
                                    : a.category === "video_frame"
                                      ? "视频帧"
                                      : "道具"}：{a.script_alias || "-"}
                        </div>
                        <div style={{ fontSize: 11, color: "#647188", marginTop: 2 }}>
                          {isMissing
                            ? `本地 02_assets/ 未找到文件`
                            : `引用归档 ｜ MD5 ${a.file_md5?.slice(0, 8) || "已校验"}`}
                        </div>
                      </div>

                      {isMissing && (
                        <div style={{ display: "flex", gap: 5, flexWrap: "wrap", marginTop: 2 }}>
                          {globalAssets.length > 0 && (
                            <select
                              className="ot-input"
                              style={{ height: 24, padding: "0 6px", fontSize: 11, maxWidth: 115 }}
                              defaultValue=""
                              onChange={(e) => {
                                if (!e.target.value) return;
                                void runBusy("从全本库映射...", () =>
                                  studioApi.mapEpisodeAsset(episode.ep_uid, {
                                    global_asset_uid: e.target.value,
                                    script_alias: a.script_alias || undefined,
                                  }),
                                );
                              }}
                            >
                              <option value="">从全本库映射</option>
                              {globalAssets.map((g) => (
                                <option key={g.asset_uid} value={g.asset_uid}>
                                  {g.tag_name}
                                </option>
                              ))}
                            </select>
                          )}
                          <label className="ot-btn" style={{ height: 24, padding: "0 8px", fontSize: 11, cursor: "pointer" }}>
                            <Upload size={11} /> 补图
                            <input
                              type="file"
                              accept="image/*"
                              hidden
                              onChange={handleUploadMissing(a.script_alias || a.tag_name.slice(1), a.category)}
                            />
                          </label>
                          <button
                            type="button"
                            className="ot-btn"
                            style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                            onClick={() =>
                              void runBusy("标记免垫图...", () =>
                                studioApi.updateAsset(a.asset_uid, { status: "EXEMPT" }),
                              )
                            }
                          >
                            标记纯文生
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Sticky Gate Bar */}
      <div className="ot-bottom-bar">
        <div style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 12 }}>
          <span style={{ color: "#9AA7BD", fontWeight: 600 }}>ContextSignal 门禁体检：</span>
          <span style={{ color: "#34D399", display: "inline-flex", alignItems: "center", gap: 4 }}>
            <CheckCircle2 size={13} /> 已就绪 {readyAssets.length}/{assets.length}
          </span>
          {missingAssets.length > 0 && (
            <span style={{ color: "#FBBF24", display: "inline-flex", alignItems: "center", gap: 4 }}>
              <AlertTriangle size={13} /> 待消红 {missingAssets.length} 项
            </span>
          )}
          {batchMessage && <span style={{ color: "#93C5FD" }}>{batchMessage}</span>}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="ot-btn"
            style={{ height: 34, padding: "0 14px" }}
            onClick={() =>
              void runBusy("批量锁定全剧已就绪分集...", async () => {
                const res = await studioApi.lockAllProjectAssets(project.project_code);
                await openProject(project.project_code, false);
                setBatchMessage(
                  `全剧已锁定 ${res.locked.length}/${res.total} 集` +
                    (res.skipped.length > 0 ? `（跳过 ${res.skipped.length} 集）` : ""),
                );
              })
            }
          >
            <Lock size={13} /> 批量锁定全剧已就绪分集
          </button>

          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ height: 34, padding: "0 16px" }}
            disabled={missingAssets.length > 0}
            onClick={() =>
              void runBusy("锁定本集白名单...", async () => {
                await studioApi.lockEpisodeAssets(episode.ep_uid);
                await openProject(project.project_code, false);
                setActiveTab(2);
              })
            }
          >
            <span>锁定本集白名单并解锁提示词</span>
            <ArrowRight size={14} />
          </button>
        </div>
      </div>

      <AssetRemixModal
        open={remixOpen}
        projectCode={project.project_code}
        episodeId={episode.episode_id}
        defaultRatio={project.aspect_ratio}
        assets={[...assets, ...globalAssets]}
        initialMode="variation"
        onClose={() => setRemixOpen(false)}
        onSuccess={async () => {
          await openProject(project.project_code, false);
          await refreshActiveEpisode();
        }}
      />
    </div>
  );
}
