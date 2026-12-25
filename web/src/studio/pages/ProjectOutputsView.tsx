import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Copy,
  Eye,
  FileCode2,
  FileText,
  Film,
  FolderOpen,
  FolderOutput,
  Image as ImageIcon,
  RefreshCw,
  Search,
} from "lucide-react";
import { mediaStreamUrl, studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type { OutputFileItem, OutputStageId, ProjectOutputsReport, ProjectTextPreview } from "../types";

const STAGE_FILTERS: Array<{ id: "all" | OutputStageId; label: string }> = [
  { id: "all", label: "全部" },
  { id: "global_assets", label: "全本资产" },
  { id: "script", label: "剧本" },
  { id: "storyboard", label: "分镜脚本" },
  { id: "prompts", label: "提示词" },
  { id: "takes", label: "视频成片" },
  { id: "exports", label: "根产物" },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fileIcon(file: OutputFileItem) {
  if (file.kind === "video") return <Film size={13} color="#60A5FA" />;
  if (file.kind === "image") return <ImageIcon size={13} color="#34D399" />;
  if (file.kind === "xml" || file.kind === "json" || file.kind === "opentake") {
    return <FileCode2 size={13} color="#FBBF24" />;
  }
  return <FileText size={13} color="#9AA7BD" />;
}

export function ProjectOutputsView() {
  const { activeProject, projectEpisodes, setMainMode, setError } = useStudioStore();
  const [report, setReport] = useState<ProjectOutputsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [stageFilter, setStageFilter] = useState<"all" | OutputStageId>("all");
  const [epFilter, setEpFilter] = useState<string>("all");
  const [searchText, setSearchText] = useState("");
  const [selectedFile, setSelectedFile] = useState<OutputFileItem | null>(null);
  const [textPreview, setTextPreview] = useState<ProjectTextPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);

  const isCreativeMode = activeProject?.workspace_mode === "creative";
  const formatEpisodeHeading = useCallback(
    (ep: { ep_uid: string; episode_id: string; episode_num: number }) => {
      if (isCreativeMode || ep.episode_id.startsWith("CR")) {
        const match = projectEpisodes.find((item) => item.ep_uid === ep.ep_uid);
        const title = match?.title?.trim();
        return title ? `${ep.episode_id} · ${title}` : `${ep.episode_id} · 创意作品`;
      }
      return `第${String(ep.episode_num).padStart(2, "0")}集 (${ep.episode_id})`;
    },
    [isCreativeMode, projectEpisodes],
  );

  const loadOutputs = useCallback(async () => {
    if (!activeProject) return;
    setLoading(true);
    try {
      const data = await studioApi.listProjectOutputs(activeProject.project_code);
      setReport(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [activeProject, setError]);

  useEffect(() => {
    void loadOutputs();
  }, [loadOutputs]);

  async function handleSelectFile(item: OutputFileItem) {
    setSelectedFile(item);
    setTextPreview(null);
    if (!item.previewable) return;
    setPreviewLoading(true);
    try {
      const res = await studioApi.readProjectText(item.absPath);
      setTextPreview(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPreviewLoading(false);
    }
  }

  async function handleReveal(targetPath: string) {
    try {
      await studioApi.revealInExplorer(targetPath);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function handleCopyPath(p: string) {
    void navigator.clipboard?.writeText(p);
    setCopiedPath(true);
    setTimeout(() => setCopiedPath(false), 1600);
  }

  const sections = useMemo(() => {
    if (!report) return [] as Array<{ key: string; title: string; subtitle: string; dirPath: string; items: OutputFileItem[] }>;
    const q = searchText.trim().toLowerCase();
    const matchItem = (f: OutputFileItem) => {
      if (f.stage === "timeline") return false;
      if (stageFilter !== "all" && f.stage !== stageFilter) return false;
      if (!q) return true;
      return f.name.toLowerCase().includes(q) || f.relPath.toLowerCase().includes(q) || f.stageLabel.toLowerCase().includes(q);
    };

    const list: Array<{ key: string; title: string; subtitle: string; dirPath: string; items: OutputFileItem[] }> = [];
    if (epFilter === "all" || epFilter === "__root__") {
      const rootItems = [...report.root_exports, ...report.global_assets].filter(matchItem);
      if (rootItems.length > 0) {
        list.push({
          key: "__root__",
          title: "项目根目录与 00_全本资产库",
          subtitle: `${rootItems.length} 个文件`,
          dirPath: report.project_dir,
          items: rootItems,
        });
      }
    }

    for (const ep of report.episodes) {
      if (epFilter !== "all" && epFilter !== ep.episode_id) continue;
      const items = ep.files.filter(matchItem);
      if (items.length === 0) continue;
      list.push({
        key: ep.ep_uid,
        title: formatEpisodeHeading(ep),
        subtitle: `${items.length} 个文件 · ${ep.current_gate}`,
        dirPath: ep.ep_dir,
        items,
      });
    }
    return list;
  }, [report, stageFilter, epFilter, searchText, formatEpisodeHeading]);

  if (!activeProject) {
    return (
      <div style={{ padding: 24, color: "#9AA7BD" }}>请先打开或创建一个项目。</div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Header */}
      <div style={{ padding: "16px 20px 10px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div>
          <div style={{ fontSize: 18, fontWeight: 700, display: "flex", alignItems: "center", gap: 8 }}>
            <FolderOutput size={18} color="#60A5FA" /> 项目产出文件中心
          </div>
          <div style={{ fontSize: 12, color: "#9AA7BD", marginTop: 2 }}>
            {activeProject.project_name} ({activeProject.project_code}) · {report?.project_dir || activeProject.nas_root_path}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            className="ot-btn"
            disabled={!report}
            onClick={() => report && void handleReveal(report.project_dir)}
          >
            <FolderOpen size={12} /> 打开项目目录
          </button>
          <button type="button" className="ot-btn ot-btn-primary" disabled={loading} onClick={() => void loadOutputs()}>
            <RefreshCw size={12} /> {loading ? "扫描中..." : "刷新扫描"}
          </button>
          <button type="button" className="ot-btn" onClick={() => setMainMode("episode")}>
            <ArrowLeft size={12} /> {isCreativeMode ? "返回当前创意" : "返回当前集"}
          </button>
        </div>
      </div>

      {/* Summary & Filters */}
      <div style={{ padding: "0 20px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
        {report && (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(5, minmax(0, 1fr))", gap: 8 }}>
            {[
              { label: "全项目总文件", value: `${report.summary.total_files}`, sub: formatBytes(report.summary.total_size_bytes), accent: "#60A5FA" },
              { label: "全本资产图", value: `${report.summary.global_assets}`, sub: "00_global_assets", accent: "#34D399" },
              { label: "剧本与分镜", value: `${report.summary.scripts + report.summary.storyboards}`, sub: `${report.summary.scripts} 剧本 / ${report.summary.storyboards} 分镜`, accent: "#CBD5E1" },
              { label: "提示词文件", value: `${report.summary.prompts}`, sub: "04_prompts", accent: "#A78BFA" },
              { label: "视频成片", value: `${report.summary.videos}`, sub: "05_takes (*.mp4)", accent: "#FBBF24" },
            ].map((card) => (
              <div key={card.label} className="ot-panel" style={{ padding: "8px 10px" }}>
                <div style={{ fontSize: 11, color: "#9AA7BD" }}>{card.label}</div>
                <div style={{ fontSize: 16, fontWeight: 700, color: card.accent, marginTop: 2 }}>{card.value}</div>
                <div style={{ fontSize: 10.5, color: "#647188", marginTop: 1 }}>{card.sub}</div>
              </div>
            ))}
          </div>
        )}

        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            {STAGE_FILTERS.map((st) => (
              <button
                key={st.id}
                type="button"
                className={`ot-btn${stageFilter === st.id ? " ot-btn-primary" : ""}`}
                style={{ height: 26, padding: "0 9px", fontSize: 11.5 }}
                onClick={() => setStageFilter(st.id)}
              >
                {st.label}
              </button>
            ))}
          </div>
          <select
            className="ot-input"
            style={{ height: 26, fontSize: 11.5 }}
            value={epFilter}
            onChange={(e) => setEpFilter(e.target.value)}
          >
            <option value="all">全部目录/分集</option>
            <option value="__root__">仅根产物与全本资产</option>
            {(report?.episodes || []).map((ep) => (
              <option key={ep.ep_uid} value={ep.episode_id}>
                {formatEpisodeHeading(ep)} ({ep.files.length})
              </option>
            ))}
          </select>
          <div style={{ position: "relative", flex: 1, minWidth: 180 }}>
            <Search size={12} color="#647188" style={{ position: "absolute", left: 8, top: 7 }} />
            <input
              className="ot-input"
              style={{ width: "100%", height: 26, paddingLeft: 26, fontSize: 11.5 }}
              placeholder="搜索文件名或相对路径..."
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>
        </div>
      </div>

      {/* Main Split View: File List + Preview */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          padding: "0 20px 18px",
          display: "grid",
          gridTemplateColumns: "1.15fr 0.85fr",
          gap: 12,
        }}
      >
        <div className="ot-panel ot-studio-scroll" style={{ overflowY: "auto", padding: 12 }}>
          {sections.length === 0 ? (
            <div style={{ padding: 32, textAlign: "center", fontSize: 12.5, color: "#647188" }}>
              {loading ? "正在扫描项目产出文件..." : "当前筛选条件下没有找到产出文件"}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {sections.map((sec) => (
                <div key={sec.key} className="ot-card" style={{ padding: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                    <div>
                      <span style={{ fontSize: 13, fontWeight: 700, color: "#EEF2F8" }}>{sec.title}</span>
                      <span style={{ fontSize: 11, color: "#9AA7BD", marginLeft: 8 }}>{sec.subtitle}</span>
                    </div>
                    <button
                      type="button"
                      className="ot-btn"
                      style={{ height: 22, padding: "0 7px", fontSize: 10.5 }}
                      onClick={() => void handleReveal(sec.dirPath)}
                    >
                      <FolderOpen size={11} /> 打开目录
                    </button>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {sec.items.map((item) => {
                      const active = selectedFile?.absPath === item.absPath;
                      return (
                        <div
                          key={item.absPath}
                          onClick={() => void handleSelectFile(item)}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            padding: "6px 8px",
                            borderRadius: 6,
                            cursor: "pointer",
                            border: `1px solid ${active ? "#3B82F6" : "#232C3D"}`,
                            background: active ? "rgba(37,99,235,0.16)" : "#0D1118",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                            {fileIcon(item)}
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 12, fontWeight: 600, color: "#EEF2F8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {item.name}
                              </div>
                              <div style={{ fontSize: 10.5, color: "#647188", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {item.stageLabel} · {item.relPath}
                              </div>
                            </div>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                            <span style={{ fontSize: 10.5, color: "#9AA7BD" }}>{formatBytes(item.sizeBytes)}</span>
                            <button
                              type="button"
                              className="ot-btn"
                              style={{ height: 22, padding: "0 6px", fontSize: 10.5 }}
                              title="在资源管理器中定位"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleReveal(item.absPath);
                              }}
                            >
                              <FolderOpen size={11} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right Preview Panel */}
        <div className="ot-panel" style={{ display: "flex", flexDirection: "column", overflow: "hidden" }}>
          {!selectedFile ? (
            <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", color: "#647188", fontSize: 12.5, padding: 24, textAlign: "center" }}>
              <Eye size={24} style={{ marginBottom: 8, opacity: 0.7 }} />
              点击左侧任意产出文件，可在线预览剧本、分镜、提示词、FCPXML/XML 或播放成片视频。
            </div>
          ) : (
            <>
              <div style={{ padding: "10px 12px", borderBottom: "1px solid #232C3D", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {selectedFile.name}
                  </div>
                  <div style={{ fontSize: 10.5, color: "#647188", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {selectedFile.absPath}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                    onClick={() => handleCopyPath(selectedFile.absPath)}
                  >
                    <Copy size={11} /> {copiedPath ? "已复制" : "复制路径"}
                  </button>
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                    onClick={() => void handleReveal(selectedFile.absPath)}
                  >
                    <FolderOpen size={11} /> 定位文件
                  </button>
                </div>
              </div>

              <div className="ot-studio-scroll" style={{ flex: 1, overflow: "auto", padding: 12 }}>
                {selectedFile.kind === "video" ? (
                  <video
                    key={selectedFile.absPath}
                    src={mediaStreamUrl(selectedFile.absPath)}
                    controls
                    style={{ width: "100%", maxHeight: 460, borderRadius: 6, background: "#000" }}
                  />
                ) : selectedFile.kind === "image" ? (
                  <img
                    src={mediaStreamUrl(selectedFile.absPath)}
                    alt={selectedFile.name}
                    style={{ maxWidth: "100%", maxHeight: 500, borderRadius: 6, objectFit: "contain" }}
                  />
                ) : selectedFile.previewable ? (
                  previewLoading ? (
                    <div style={{ color: "#9AA7BD", fontSize: 12 }}>正在读取文件内容...</div>
                  ) : textPreview ? (
                    <>
                      {textPreview.truncated && (
                        <div style={{ fontSize: 11, color: "#FBBF24", marginBottom: 6 }}>
                          文件较大，仅展示前 256 KB 预览内容。
                        </div>
                      )}
                      <pre
                        className="ot-studio-selectable"
                        style={{
                          margin: 0,
                          fontSize: 11.5,
                          lineHeight: 1.55,
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                          color: "#E2E8F0",
                          fontFamily: "var(--font-mono, Consolas, monospace)",
                        }}
                      >
                        {textPreview.content}
                      </pre>
                    </>
                  ) : null
                ) : (
                  <div style={{ fontSize: 12, color: "#9AA7BD", padding: 12 }}>
                    该文件类型为 `{selectedFile.kind}`（{formatBytes(selectedFile.sizeBytes)}），请点击右上角【定位文件】在系统中打开。
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
