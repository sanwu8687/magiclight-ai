import { useEffect, useState } from "react";
import {
  BookTemplate,
  Clapperboard,
  FolderPlus,
  FolderOpen,
  Settings,
  RefreshCw,
  Plus,
  CheckCircle2,
  AlertTriangle,
  Cpu,
  ArrowRight,
  Edit3,
  Trash2,
  X,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import { StatusBadge } from "../components/StatusBadge";
import type { StudioProject, WorkspaceMode } from "../types";
import {
  ALL_ASPECT_RATIOS,
  DEFAULT_VIDEO_MODEL,
  DEFAULT_VIDEO_RESOLUTION,
  ensureModelList,
  formatResolutionLabel,
  getModelDisplayName,
  getModelSupportedResolutions,
  normalizeResolutionKey,
  pickValidResolution,
  withSelectedModelOption,
} from "../utils/dreaminaModels";

export function StudioHubView() {
  const openSettingsPane = useEditorUiStore((s) => s.openSettingsPane);

  const {
    projects,
    creativeCategories,
    activeProject,
    llmSnapshot,
    dreaminaModels,
    tickets,
    openProject,
    loadProjects,
    clearActiveProject,
    setStudioPage,
    openTemplateModal,
    refreshLlmProviders,
    selectLlmProvider,
    setError,
  } = useStudioStore();

  const [formMode, setFormMode] = useState<"none" | "new" | "mount">("none");
  const [showNewAdvanced, setShowNewAdvanced] = useState(false);
  const [showCustomApi, setShowCustomApi] = useState(false);
  const [editingProject, setEditingProject] = useState<{
    project_code: string;
    project_name: string;
    default_category: string;
    aspect_ratio: string;
    resolution: string;
    default_model: string;
    credit_ceiling_per_take: number;
  } | null>(null);
  const [deletingProject, setDeletingProject] = useState<StudioProject | null>(null);
  const [deleteFilesChecked, setDeleteFilesChecked] = useState(false);
  const [mutatingProject, setMutatingProject] = useState(false);

  const [form, setForm] = useState({
    project_code: "CR26",
    project_name: "AI创意视频项目",
    workspace_mode: "creative" as WorkspaceMode,
    default_category: "drama_promo",
    nas_root_path: "",
    aspect_ratio: "9:16",
    resolution: DEFAULT_VIDEO_RESOLUTION,
    fps: 25,
    default_capacity: 15 as 15 | 30,
    default_model: DEFAULT_VIDEO_MODEL,
    default_takes_per_group: 1,
    credit_ceiling_per_take: 300,
    total_episodes: 0,
  });
  const [mountPath, setMountPath] = useState("");

  useEffect(() => {
    let alive = true;
    void studioApi.getStudioSettings().then(
      (s) => {
        if (!alive) return;
        setForm((prev) => ({
          ...prev,
          nas_root_path: s.defaultNasRoot || prev.nas_root_path,
          aspect_ratio: s.defaultAspectRatio || prev.aspect_ratio,
          resolution: normalizeResolutionKey(s.defaultResolution || prev.resolution),
          default_capacity: s.defaultCapacity === 15 ? 15 : 30,
          default_model: s.defaultVideoModel || prev.default_model,
          default_takes_per_group: s.defaultTakesPerGroup || prev.default_takes_per_group,
          credit_ceiling_per_take: s.creditCeilingPerTake || prev.credit_ceiling_per_take,
        }));
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);
  const [customApi, setCustomApi] = useState({
    id: "custom:deepseek",
    label: "DeepSeek / 豆包自定义",
    kind: "openai_compatible" as "openai_compatible" | "anthropic",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "",
    model: "deepseek-chat",
  });

  async function handleCreate() {
    try {
      const p = await studioApi.createProject(form);
      setFormMode("none");
      await loadProjects();
      await openProject(p.project_code, true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleMount() {
    try {
      const p = await studioApi.mountProject(mountPath);
      setMountPath("");
      setFormMode("none");
      await loadProjects();
      await openProject(p.project_code, true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSaveCustomApi() {
    try {
      await studioApi.selectLlmProvider({ custom: customApi });
      await refreshLlmProviders(false);
      setShowCustomApi(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSaveEditProject() {
    if (!editingProject || mutatingProject) return;
    setMutatingProject(true);
    try {
      setError(null);
      await studioApi.updateProject(editingProject.project_code, {
        project_name: editingProject.project_name,
        default_category: editingProject.default_category,
        aspect_ratio: editingProject.aspect_ratio,
        resolution: editingProject.resolution,
        default_model: editingProject.default_model,
        credit_ceiling_per_take: editingProject.credit_ceiling_per_take,
      });
      const code = editingProject.project_code;
      setEditingProject(null);
      await loadProjects();
      if (activeProject?.project_code === code) {
        await openProject(code, false);
        setStudioPage("hub");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMutatingProject(false);
    }
  }

  async function handleConfirmDeleteProject() {
    if (!deletingProject || mutatingProject) return;
    setMutatingProject(true);
    try {
      setError(null);
      const code = deletingProject.project_code;
      await studioApi.deleteProject(code, deleteFilesChecked);
      setDeletingProject(null);
      setDeleteFilesChecked(false);
      if (activeProject?.project_code === code) {
        clearActiveProject();
      }
      await loadProjects();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMutatingProject(false);
    }
  }

  const modelOptions = ensureModelList(dreaminaModels);
  const openTickets = tickets.filter((t) => t.status === "OPEN");

  function openNewProjectForm() {
    const existingCodes = new Set(projects.map((p) => p.project_code.toUpperCase()));
    let num = 26;
    while (existingCodes.has(`CR${num}`)) num += 1;
    setForm((prev) => ({
      ...prev,
      project_code: `CR${num}`,
      project_name: `AI创意视频项目_${num}`,
    }));
    setShowNewAdvanced(false);
    setFormMode("new");
  }

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", overflow: "hidden" }}>
      {/* Unified Left Sidebar */}
      <aside className="ot-sidebar">
        <div style={{ padding: "14px 14px 12px", borderBottom: "1px solid var(--st-border)" }}>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: "#F1F5F9" }}>项目中心</div>
          <div style={{ fontSize: 11.5, color: "#64748B", marginTop: 2 }}>
            创意项目与模型管理
          </div>
        </div>

        <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ width: "100%", height: 34, justifyContent: "flex-start" }}
            onClick={openNewProjectForm}
          >
            <FolderPlus size={14} /> 新建创意项目
          </button>
          <button
            type="button"
            className="ot-btn"
            style={{ width: "100%", height: 32, justifyContent: "flex-start" }}
            onClick={() => setFormMode("mount")}
          >
            <FolderOpen size={14} /> 挂载已有目录
          </button>
        </div>

        <div style={{ marginTop: "auto", padding: 10, borderTop: "1px solid var(--st-border)", display: "flex", flexDirection: "column", gap: 3 }}>
          {activeProject && (
            <button
              type="button"
              className="ot-btn ot-btn-subtle ot-btn-sm"
              style={{ width: "100%", marginBottom: 4 }}
              onClick={() => setStudioPage("workspace")}
            >
              回到《{activeProject.project_name}》 <ArrowRight size={13} />
            </button>
          )}
          <button
            type="button"
            className="ot-btn ot-btn-ghost ot-btn-sm"
            style={{ width: "100%", justifyContent: "flex-start" }}
            onClick={() => setStudioPage("engines")}
          >
            <Cpu size={13} color="#60A5FA" /> AI 引擎中心
          </button>
          <button
            type="button"
            className="ot-btn ot-btn-ghost ot-btn-sm"
            style={{ width: "100%", justifyContent: "flex-start" }}
            onClick={() => openTemplateModal(null)}
          >
            <BookTemplate size={13} color="#C084FC" /> 爆款模板库
          </button>
          <button
            type="button"
            className="ot-btn ot-btn-ghost ot-btn-sm"
            style={{ width: "100%", justifyContent: "flex-start" }}
            onClick={() => openSettingsPane("studio")}
          >
            <Settings size={13} /> 系统与偏好设置
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main
        className="ot-studio-scroll"
        style={{
          flex: 1,
          minWidth: 0,
          overflowY: "auto",
          padding: "28px 32px",
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr) 296px",
          gap: 24,
          alignContent: "start",
        }}
      >
        {/* Left/Center Column */}
        <div style={{ display: "flex", flexDirection: "column", gap: 18, minWidth: 0 }}>
          {formMode === "new" && (
            <div className="ot-card is-running" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div style={{ fontSize: 15, fontWeight: 700 }}>新建创意视频项目</div>
                <span style={{ fontSize: 11, color: "#9AA7BD" }}>
                  自动生成代号：{form.project_code}
                </span>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 220px 140px", gap: 10 }}>
                <label style={{ fontSize: 12 }}>
                  项目名称
                  <input
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={form.project_name}
                    onChange={(e) => setForm({ ...form, project_name: e.target.value })}
                  />
                </label>
                <label style={{ fontSize: 12 }}>
                  默认创作大类
                  <select
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={form.default_category}
                    onChange={(e) => setForm({ ...form, default_category: e.target.value })}
                  >
                    {(creativeCategories.length > 0
                      ? creativeCategories
                      : [
                          { id: "drama_promo", name: "短剧宣发 / 投流爆款" },
                          { id: "commercial_ad", name: "商业 / 带货 / 品牌广告" },
                          { id: "visual_creative", name: "泛娱乐 / 视觉奇观 / 脑洞" },
                        ]
                    ).map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ fontSize: 12 }}>
                  画幅
                  <select
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={form.aspect_ratio}
                    onChange={(e) => setForm({ ...form, aspect_ratio: e.target.value })}
                  >
                    {ALL_ASPECT_RATIOS.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label style={{ fontSize: 12 }}>
                存储根目录（本地盘或局域网 NAS 目录）
                <input
                  className="ot-input"
                  style={{ width: "100%", marginTop: 4 }}
                  placeholder="如 C:/Users/用户名/Documents/MagicLightProjects"
                  value={form.nas_root_path}
                  onChange={(e) => setForm({ ...form, nas_root_path: e.target.value })}
                />
              </label>

              <div>
                <button
                  type="button"
                  onClick={() => setShowNewAdvanced((v) => !v)}
                  style={{
                    background: "transparent",
                    border: "none",
                    padding: 0,
                    color: "#9AA7BD",
                    fontSize: 11.5,
                    cursor: "pointer",
                  }}
                >
                  {showNewAdvanced ? "▾ 收起高级参数设置" : "▸ 展开高级参数设置（项目代号 / 默认模型 / 积分上限）"}
                </button>
              </div>

              {showNewAdvanced && (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
                  <label style={{ fontSize: 12 }}>
                    项目代号
                    <input
                      className="ot-input"
                      style={{ width: "100%", marginTop: 4 }}
                      value={form.project_code}
                      onChange={(e) => setForm({ ...form, project_code: e.target.value })}
                    />
                  </label>
                  <label style={{ fontSize: 12 }}>
                    默认模型
                    <select
                      className="ot-input"
                      style={{ width: "100%", marginTop: 4 }}
                      value={form.default_model}
                      onChange={(e) => {
                        const nextModel = e.target.value;
                        setForm({
                          ...form,
                          default_model: nextModel,
                          resolution: pickValidResolution(modelOptions, nextModel, form.resolution),
                        });
                      }}
                    >
                      {withSelectedModelOption(modelOptions, form.default_model).map((m) => (
                        <option key={m.model} value={m.model}>
                          {m.displayName || m.model}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontSize: 12 }}>
                    单卡积分上限
                    <input
                      type="number"
                      min={0}
                      max={5000}
                      className="ot-input"
                      style={{ width: "100%", marginTop: 4 }}
                      value={form.credit_ceiling_per_take}
                      onChange={(e) => setForm({ ...form, credit_ceiling_per_take: Number(e.target.value) })}
                    />
                  </label>
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" className="ot-btn" onClick={() => setFormMode("none")}>取消</button>
                <button type="button" className="ot-btn ot-btn-primary" onClick={() => void handleCreate()}>
                  创建创意工作台
                </button>
              </div>
            </div>
          )}

          {formMode === "mount" && (
            <div className="ot-card is-running" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 15, fontWeight: 700 }}>挂载已有项目目录</div>
              <input
                className="ot-input"
                placeholder="输入项目目录绝对路径（如 D:/MagicLightProjects/CR26_项目名）"
                value={mountPath}
                onChange={(e) => setMountPath(e.target.value)}
              />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" className="ot-btn" onClick={() => setFormMode("none")}>取消</button>
                <button type="button" className="ot-btn ot-btn-primary" onClick={() => void handleMount()}>
                  确认挂载
                </button>
              </div>
            </div>
          )}

          {/* Creative Projects Grid */}
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
              <div>
                <div style={{ fontSize: 17, fontWeight: 700, color: "#F1F5F9" }}>我的创意项目 ({projects.length})</div>
                <div style={{ fontSize: 12, color: "#94A3B8", marginTop: 3 }}>
                  点击卡片进入工作台：资产准备 → 创意策划 → 分镜提示词 → 即梦成片
                </div>
              </div>
            </div>

            {projects.length === 0 ? (
              <div className="ot-panel" style={{ padding: 48, textAlign: "center" }}>
                <Clapperboard size={28} color="#60A5FA" style={{ marginBottom: 10 }} />
                <div style={{ fontSize: 15.5, fontWeight: 700, marginBottom: 6 }}>欢迎使用魔光 AI</div>
                <div style={{ fontSize: 12.5, color: "#94A3B8", marginBottom: 18 }}>
                  点击左侧「新建创意项目」即可开始批量制作 AI 创意视频。
                </div>
                <div style={{ display: "inline-flex", gap: 8 }}>
                  <button type="button" className="ot-btn ot-btn-primary" onClick={openNewProjectForm}>
                    <FolderPlus size={13} /> 新建第一个创意项目
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(310px, 1fr))", gap: 14 }}>
                {projects.map((p) => {
                  const isCurrent = activeProject?.project_code === p.project_code;
                  const cat = creativeCategories.find((c) => c.id === p.default_category);
                  return (
                    <div
                      key={p.project_code}
                      onClick={() => void openProject(p.project_code, true)}
                      className={`ot-card${isCurrent ? " is-running" : ""}`}
                      style={{ cursor: "pointer", display: "flex", flexDirection: "column", gap: 10 }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                        <div style={{ display: "flex", flexDirection: "column", gap: 5, minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                            <span style={{ fontWeight: 700, fontSize: 15, color: "#F8FAFC", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {p.project_name}
                            </span>
                            {isCurrent && <StatusBadge status="RUNNING" text="当前" />}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span
                              style={{
                                background: "rgba(148,163,184,0.1)",
                                color: "#CBD5E1",
                                padding: "1px 6px",
                                borderRadius: 4,
                                fontSize: 10.5,
                                fontWeight: 600,
                                fontFamily: "monospace",
                              }}
                            >
                              {p.project_code}
                            </span>
                            {cat && (
                              <span style={{ fontSize: 11, color: cat.badge_color, fontWeight: 500 }}>
                                {cat.short_name}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="ot-hover-reveal" style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="ot-btn ot-btn-ghost ot-btn-xs"
                            style={{ padding: "0 6px" }}
                            title="编辑项目配置"
                            onClick={(e) => {
                              e.stopPropagation();
                              const nextModel = p.default_model || DEFAULT_VIDEO_MODEL;
                              setEditingProject({
                                project_code: p.project_code,
                                project_name: p.project_name,
                                default_category: p.default_category || creativeCategories[0]?.id || "drama_promo",
                                aspect_ratio: p.aspect_ratio || "9:16",
                                resolution: pickValidResolution(modelOptions, nextModel, p.resolution || DEFAULT_VIDEO_RESOLUTION),
                                default_model: nextModel,
                                credit_ceiling_per_take: p.credit_ceiling_per_take || 300,
                              });
                            }}
                          >
                            <Edit3 size={12} />
                          </button>
                          <button
                            type="button"
                            className="ot-btn ot-btn-ghost ot-btn-xs"
                            style={{ padding: "0 6px", color: "#FCA5A5" }}
                            title="移除项目"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeletingProject(p);
                              setDeleteFilesChecked(false);
                            }}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>

                      <div
                        style={{ fontSize: 11.5, color: "#64748B", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                        title={p.project_dir}
                      >
                        {p.project_dir}
                      </div>

                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", fontSize: 12, color: "#94A3B8", paddingTop: 2, borderTop: "1px solid var(--st-border)" }}>
                        <span>{p.aspect_ratio}</span>
                        <span>· {(p.resolution || DEFAULT_VIDEO_RESOLUTION).toLowerCase()}</span>
                        <span>· {getModelDisplayName(modelOptions, p.default_model)}</span>
                        <span style={{ marginLeft: "auto", color: "#CBD5E1", fontWeight: 600 }}>
                          {p.episode_count ?? 0} 条创意
                        </span>
                      </div>

                      {(p.open_tickets ?? 0) > 0 && (
                        <StatusBadge status="BLOCKED" text={`${p.open_tickets} 待返工工单`} />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right Column: Local Model Discovery + Open Tickets */}
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div className="ot-panel" style={{ padding: 16 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 700 }}>
                <Cpu size={14} color="#60A5FA" /> 本机大模型引擎
              </span>
              <div style={{ display: "flex", gap: 4 }}>
                <button type="button" className="ot-btn ot-btn-ghost ot-btn-xs" onClick={() => setShowCustomApi((v) => !v)}>
                  <Plus size={11} /> API
                </button>
                <button type="button" className="ot-btn ot-btn-ghost ot-btn-xs" onClick={() => void refreshLlmProviders(true)}>
                  <RefreshCw size={11} /> 检索
                </button>
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {(llmSnapshot?.providers || []).map((pv) => (
                <div
                  key={pv.id}
                  onClick={() => pv.available && void selectLlmProvider(pv.id)}
                  style={{
                    padding: "7px 9px",
                    borderRadius: 6,
                    border: `1px solid ${llmSnapshot?.selectedId === pv.id ? "#3B82F6" : "#232C3D"}`,
                    background: llmSnapshot?.selectedId === pv.id ? "rgba(37,99,235,0.16)" : "#10141D",
                    opacity: pv.available ? 1 : 0.55,
                    cursor: pv.available ? "pointer" : "not-allowed",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 600 }}>
                    <span>{pv.label}</span>
                    {pv.available ? <CheckCircle2 size={13} color="#34D399" /> : <AlertTriangle size={13} color="#F87171" />}
                  </div>
                  <div style={{ fontSize: 10.5, color: "#8F9BB0", marginTop: 2 }}>{pv.reason}</div>
                </div>
              ))}
            </div>

            {showCustomApi && (
              <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid #232C3D", display: "flex", flexDirection: "column", gap: 6 }}>
                <input className="ot-input" placeholder="名称" value={customApi.label} onChange={(e) => setCustomApi({ ...customApi, label: e.target.value })} />
                <input className="ot-input" placeholder="Base URL" value={customApi.baseUrl} onChange={(e) => setCustomApi({ ...customApi, baseUrl: e.target.value })} />
                <input className="ot-input" placeholder="Model ID" value={customApi.model} onChange={(e) => setCustomApi({ ...customApi, model: e.target.value })} />
                <input className="ot-input" type="password" placeholder="API Key" value={customApi.apiKey} onChange={(e) => setCustomApi({ ...customApi, apiKey: e.target.value })} />
                <button type="button" className="ot-btn ot-btn-primary" onClick={() => void handleSaveCustomApi()}>
                  保存并启用
                </button>
              </div>
            )}
          </div>

          <div className="ot-panel" style={{ padding: 14 }}>
            <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>
              待处理返工工单 ({openTickets.length})
            </div>
            {openTickets.length === 0 ? (
              <div style={{ fontSize: 12, color: "#647188" }}>暂无待处理工单</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {openTickets.slice(0, 8).map((tk) => (
                  <div key={tk.ticket_id} className="ot-card" style={{ padding: 8, fontSize: 11 }}>
                    <div style={{ fontWeight: 600, color: "#FBBF24" }}>{tk.ep_uid} · {tk.reason_category}</div>
                    <div style={{ color: "#CBD5E1", marginTop: 2 }}>{tk.comment}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </main>

      {/* Edit Project Modal */}
      {editingProject && (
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
          onClick={() => !mutatingProject && setEditingProject(null)}
        >
          <div
            className="ot-panel"
            style={{ width: "min(520px, 100%)", padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 15.5, fontWeight: 700 }}>
                编辑项目配置 · {editingProject.project_code}
              </div>
              <button type="button" className="ot-btn" disabled={mutatingProject} onClick={() => setEditingProject(null)}>
                <X size={14} />
              </button>
            </div>

            <label style={{ fontSize: 12, color: "#CBD5E1" }}>
              项目名称（修改后会同步重命名本地项目文件夹）
              <input
                className="ot-input"
                style={{ width: "100%", marginTop: 4 }}
                value={editingProject.project_name}
                onChange={(e) => setEditingProject({ ...editingProject, project_name: e.target.value })}
              />
            </label>

            <label style={{ fontSize: 12, color: "#CBD5E1" }}>
              默认创作大类
              <select
                className="ot-input"
                style={{ width: "100%", marginTop: 4 }}
                value={editingProject.default_category}
                onChange={(e) => setEditingProject({ ...editingProject, default_category: e.target.value })}
              >
                {(creativeCategories.length > 0
                  ? creativeCategories
                  : [
                      { id: "drama_promo", name: "短剧宣发 / 投流爆款" },
                      { id: "commercial_ad", name: "商业 / 带货 / 品牌广告" },
                      { id: "visual_creative", name: "泛娱乐 / 视觉奇观 / 脑洞" },
                    ]
                ).map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}
                  </option>
                ))}
              </select>
            </label>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                画幅
                <select
                  className="ot-input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={editingProject.aspect_ratio}
                  onChange={(e) => setEditingProject({ ...editingProject, aspect_ratio: e.target.value })}
                >
                  {ALL_ASPECT_RATIOS.map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                默认分辨率
                <select
                  className="ot-input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={normalizeResolutionKey(editingProject.resolution)}
                  onChange={(e) => setEditingProject({ ...editingProject, resolution: e.target.value })}
                >
                  {getModelSupportedResolutions(modelOptions, editingProject.default_model).map((res) => (
                    <option key={res} value={res}>
                      {formatResolutionLabel(res)}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                默认模型
                <select
                  className="ot-input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={editingProject.default_model}
                  onChange={(e) => {
                    const nextModel = e.target.value;
                    setEditingProject({
                      ...editingProject,
                      default_model: nextModel,
                      resolution: pickValidResolution(modelOptions, nextModel, editingProject.resolution),
                    });
                  }}
                >
                  {withSelectedModelOption(modelOptions, editingProject.default_model).map((m) => (
                    <option key={m.model} value={m.model}>
                      {m.displayName || m.model}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                单卡积分上限
                <input
                  type="number"
                  min={0}
                  max={5000}
                  className="ot-input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={editingProject.credit_ceiling_per_take}
                  onChange={(e) =>
                    setEditingProject({ ...editingProject, credit_ceiling_per_take: Number(e.target.value) })
                  }
                />
              </label>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <button type="button" className="ot-btn" disabled={mutatingProject} onClick={() => setEditingProject(null)}>
                取消
              </button>
              <button
                type="button"
                className="ot-btn ot-btn-primary"
                disabled={mutatingProject || !editingProject.project_name.trim()}
                onClick={() => void handleSaveEditProject()}
              >
                {mutatingProject ? "保存中..." : "保存修改"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Project Confirmation Modal */}
      {deletingProject && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 85,
            background: "rgba(5, 8, 13, 0.8)",
            backdropFilter: "blur(4px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
          onClick={() => !mutatingProject && setDeletingProject(null)}
        >
          <div
            className="ot-panel"
            style={{ width: "min(480px, 100%)", padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 15.5, fontWeight: 700, color: "#FCA5A5" }}>
                移除项目 · {deletingProject.project_code}
              </div>
              <button type="button" className="ot-btn" disabled={mutatingProject} onClick={() => setDeletingProject(null)}>
                <X size={14} />
              </button>
            </div>

            <div style={{ fontSize: 12.5, color: "#CBD5E1", lineHeight: 1.6 }}>
              确认将 <strong>《{deletingProject.project_name}》</strong> 从当前工作台移除吗？
              <div style={{ fontSize: 11.5, color: "#9AA7BD", marginTop: 4, wordBreak: "break-all" }}>
                本地路径：{deletingProject.project_dir}
              </div>
            </div>

            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                padding: "9px 10px",
                borderRadius: 7,
                background: deleteFilesChecked ? "rgba(239,68,68,0.14)" : "#0E131C",
                border: `1px solid ${deleteFilesChecked ? "rgba(239,68,68,0.45)" : "#263145"}`,
                cursor: "pointer",
                fontSize: 12,
                color: deleteFilesChecked ? "#FCA5A5" : "#9AA7BD",
              }}
            >
              <input
                type="checkbox"
                checked={deleteFilesChecked}
                onChange={(e) => setDeleteFilesChecked(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                同时永久删除本地项目文件夹（默认不勾选，仅从工作台列表移除并保留磁盘原素材与工程文件）
              </span>
            </label>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="ot-btn" disabled={mutatingProject} onClick={() => setDeletingProject(null)}>
                取消
              </button>
              <button
                type="button"
                className="ot-btn ot-btn-danger"
                disabled={mutatingProject}
                onClick={() => void handleConfirmDeleteProject()}
              >
                <Trash2 size={12} /> {mutatingProject ? "移除中..." : "确认移除"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
