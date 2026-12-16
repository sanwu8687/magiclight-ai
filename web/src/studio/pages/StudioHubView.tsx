import { useEffect, useState } from "react";
import {
  Clapperboard,
  FolderPlus,
  FolderOpen,
  Film,
  Settings,
  RefreshCw,
  Plus,
  CheckCircle2,
  AlertTriangle,
  Cpu,
  ArrowRight,
  Clock,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { useRecentStore } from "../../store/recentStore";
import { studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import { StatusBadge } from "../components/StatusBadge";

export function StudioHubView() {
  const setAppView = useEditorUiStore((s) => s.setView);
  const openSettingsPane = useEditorUiStore((s) => s.openSettingsPane);
  const recents = useRecentStore((s) => s.recents);

  const {
    projects,
    activeProject,
    llmSnapshot,
    tickets,
    openProject,
    loadProjects,
    setStudioPage,
    setStudioShellActive,
    refreshLlmProviders,
    selectLlmProvider,
    setError,
  } = useStudioStore();

  const [formMode, setFormMode] = useState<"none" | "new" | "mount">("none");
  const [showCustomApi, setShowCustomApi] = useState(false);

  const [form, setForm] = useState({
    project_code: "FS26",
    project_name: "现代短剧项目",
    nas_root_path: "F:/AI/魔光AI制作/Dramas",
    aspect_ratio: "9:16",
    resolution: "720P",
    fps: 25,
    default_capacity: 30 as 15 | 30,
    default_model: "seedance_2.5",
    default_takes_per_group: 1,
    credit_ceiling_per_take: 300,
    total_episodes: 10,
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
          resolution: s.defaultResolution || prev.resolution,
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

  async function handleNewStandaloneTimeline() {
    setStudioShellActive(true);
    const { newProjectAndEnter } = await import("../../store/projectActions");
    await newProjectAndEnter();
  }

  async function handleOpenStandaloneTimeline() {
    setStudioShellActive(true);
    const { openProjectViaDialog } = await import("../../store/projectActions");
    await openProjectViaDialog();
  }

  async function handleOpenRecentPath(p: string) {
    setStudioShellActive(true);
    const { openProjectPath } = await import("../../store/projectActions");
    await openProjectPath(p);
    setAppView("editor");
  }

  const openTickets = tickets.filter((t) => t.status === "OPEN");

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", overflow: "hidden" }}>
      {/* Unified Left Sidebar (Fuses OpenTake Home Sidebar + Studio Actions) */}
      <aside className="ot-sidebar">
        <div style={{ padding: "14px 12px 10px", borderBottom: "1px solid #1C2331" }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#EEF2F8" }}>项目与剪辑中心</div>
          <div style={{ fontSize: 11, color: "#647188", marginTop: 2 }}>
            短剧全流程制片 / 独立时间线
          </div>
        </div>

        <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ width: "100%", height: 34, justifyContent: "flex-start" }}
            onClick={() => setFormMode("new")}
          >
            <FolderPlus size={14} /> 新建短剧立项
          </button>
          <button
            type="button"
            className="ot-btn"
            style={{ width: "100%", height: 32, justifyContent: "flex-start" }}
            onClick={() => setFormMode("mount")}
          >
            <FolderOpen size={14} /> 挂载已有剧目目录
          </button>

          <div style={{ height: 1, background: "#1C2331", margin: "4px 0" }} />

          <button
            type="button"
            className="ot-btn"
            style={{ width: "100%", height: 32, justifyContent: "flex-start" }}
            onClick={() => void handleNewStandaloneTimeline()}
          >
            <Film size={14} color="#60A5FA" /> 新建独立剪辑工程
          </button>
          <button
            type="button"
            className="ot-btn"
            style={{ width: "100%", height: 32, justifyContent: "flex-start" }}
            onClick={() => void handleOpenStandaloneTimeline()}
          >
            <FolderOpen size={14} /> 打开 .opentake 工程
          </button>
        </div>

        <div style={{ marginTop: "auto", padding: 12, borderTop: "1px solid #1C2331", display: "flex", flexDirection: "column", gap: 6 }}>
          {activeProject && (
            <button
              type="button"
              className="ot-btn ot-btn-primary"
              style={{ width: "100%", height: 32 }}
              onClick={() => setStudioPage("workspace")}
            >
              回到《{activeProject.project_name}》 <ArrowRight size={13} />
            </button>
          )}
          <button
            type="button"
            className="ot-btn"
            style={{ width: "100%", height: 30, justifyContent: "flex-start" }}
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
          padding: 20,
          display: "grid",
          gridTemplateColumns: "1fr 310px",
          gap: 16,
          alignContent: "start",
        }}
      >
        {/* Left/Center Column */}
        <div style={{ display: "flex", flexDirection: "column", gap: 18, minWidth: 0 }}>
          {formMode === "new" && (
            <div className="ot-card is-running" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 15, fontWeight: 700 }}>新建短剧立项</div>
              <div style={{ display: "grid", gridTemplateColumns: "150px 1fr", gap: 10 }}>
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
                  剧目名称
                  <input
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={form.project_name}
                    onChange={(e) => setForm({ ...form, project_name: e.target.value })}
                  />
                </label>
              </div>
              <label style={{ fontSize: 12 }}>
                存储根目录（本地盘或局域网 NAS 目录）
                <input
                  className="ot-input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={form.nas_root_path}
                  onChange={(e) => setForm({ ...form, nas_root_path: e.target.value })}
                />
              </label>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 10 }}>
                <label style={{ fontSize: 12 }}>
                  画幅
                  <select
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={form.aspect_ratio}
                    onChange={(e) => setForm({ ...form, aspect_ratio: e.target.value })}
                  >
                    <option value="9:16">9:16 竖屏</option>
                    <option value="16:9">16:9 横屏</option>
                    <option value="3:4">3:4</option>
                    <option value="1:1">1:1</option>
                  </select>
                </label>
                <label style={{ fontSize: 12 }}>
                  容量上限
                  <select
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={form.default_capacity}
                    onChange={(e) => setForm({ ...form, default_capacity: Number(e.target.value) as 15 | 30 })}
                  >
                    <option value={30}>30 秒 (2.5)</option>
                    <option value={15}>15 秒 (2.0/2.5)</option>
                  </select>
                </label>
                <label style={{ fontSize: 12 }}>
                  默认模型
                  <select
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={form.default_model}
                    onChange={(e) => setForm({ ...form, default_model: e.target.value })}
                  >
                    <option value="seedance_2.5">seedance_2.5</option>
                    <option value="seedance_2.5_draft">seedance_2.5_draft</option>
                    <option value="seedance_2.5_flash">seedance_2.5_flash</option>
                    <option value="seedance_2.0_vip">seedance_2.0_vip</option>
                  </select>
                </label>
                <label style={{ fontSize: 12 }}>
                  初始集数
                  <input
                    type="number"
                    min={1}
                    max={120}
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={form.total_episodes}
                    onChange={(e) => setForm({ ...form, total_episodes: Number(e.target.value) })}
                  />
                </label>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" className="ot-btn" onClick={() => setFormMode("none")}>取消</button>
                <button type="button" className="ot-btn ot-btn-primary" onClick={() => void handleCreate()}>
                  创建并进入四步工作台
                </button>
              </div>
            </div>
          )}

          {formMode === "mount" && (
            <div className="ot-card is-running" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 15, fontWeight: 700 }}>挂载已有剧目目录</div>
              <input
                className="ot-input"
                placeholder="输入项目目录绝对路径（如 F:/AI/魔光AI制作/Dramas/FS26_现代短剧项目）"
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

          {/* Drama Projects Grid */}
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <div>
                <div style={{ fontSize: 16, fontWeight: 700 }}>AI 短剧制片项目 ({projects.length})</div>
                <div style={{ fontSize: 12, color: "#9AA7BD" }}>
                  点击任意项目进入 1.资产 → 2.提示词（仅分镜师） → 3.即梦抽卡 → 4.粗剪时间线
                </div>
              </div>
            </div>

            {projects.length === 0 ? (
              <div className="ot-panel" style={{ padding: 40, textAlign: "center" }}>
                <Clapperboard size={28} color="#60A5FA" style={{ marginBottom: 10 }} />
                <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 6 }}>欢迎使用 魔光 AI（MagicLight AI）</div>
                <div style={{ fontSize: 12.5, color: "#9AA7BD", marginBottom: 16 }}>
                  尚未创建短剧项目，点击左侧【新建短剧立项】开始全流程制片，或直接打开 `.opentake` 剪辑工程进入粗剪。
                </div>
                <div style={{ display: "inline-flex", gap: 8 }}>
                  <button type="button" className="ot-btn ot-btn-primary" onClick={() => setFormMode("new")}>
                    <FolderPlus size={13} /> 新建第一个短剧项目
                  </button>
                  <button type="button" className="ot-btn" onClick={() => void handleOpenStandaloneTimeline()}>
                    <FolderOpen size={13} /> 打开 .opentake 工程
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(290px, 1fr))", gap: 12 }}>
                {projects.map((p) => {
                  const isCurrent = activeProject?.project_code === p.project_code;
                  return (
                    <div
                      key={p.project_code}
                      onClick={() => void openProject(p.project_code, true)}
                      className={`ot-card${isCurrent ? " is-running" : ""}`}
                      style={{ cursor: "pointer", display: "flex", flexDirection: "column", gap: 8 }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span
                            style={{
                              background: "rgba(37,99,235,0.22)",
                              color: "#93C5FD",
                              padding: "2px 7px",
                              borderRadius: 5,
                              fontSize: 11,
                              fontWeight: 700,
                            }}
                          >
                            {p.project_code}
                          </span>
                          <span style={{ fontWeight: 700, fontSize: 14 }}>{p.project_name}</span>
                        </div>
                        {isCurrent && <StatusBadge status="RUNNING" text="当前" />}
                      </div>

                      <div style={{ fontSize: 11, color: "#647188", wordBreak: "break-all" }}>
                        {p.project_dir}
                      </div>

                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", fontSize: 11.5, color: "#CBD5E1" }}>
                        <span>{p.aspect_ratio}</span>
                        <span>· {p.default_capacity}s 上限</span>
                        <span>· {p.default_model}</span>
                        <span>· 共 {p.episode_count ?? 0} 集</span>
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

          {/* Standalone Recent .opentake Timelines (from OpenTake core) */}
          {recents.length > 0 && (
            <div>
              <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8, display: "flex", alignItems: "center", gap: 6 }}>
                <Clock size={14} color="#9AA7BD" /> 最近打开的独立剪辑工程 (.opentake)
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 10 }}>
                {recents.slice(0, 6).map((r) => (
                  <div
                    key={r.path}
                    className="ot-card"
                    style={{ padding: 10, cursor: "pointer", display: "flex", flexDirection: "column", gap: 4 }}
                    onClick={() => void handleOpenRecentPath(r.path)}
                  >
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{r.name}</div>
                    <div style={{ fontSize: 11, color: "#647188", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {r.path}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Right Column: Local Model Discovery + Open Tickets */}
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="ot-panel" style={{ padding: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 700 }}>
                <Cpu size={14} color="#60A5FA" /> 本机模型工具检索
              </span>
              <div style={{ display: "flex", gap: 5 }}>
                <button type="button" className="ot-btn" style={{ height: 24, padding: "0 8px", fontSize: 11 }} onClick={() => setShowCustomApi((v) => !v)}>
                  <Plus size={11} /> API
                </button>
                <button type="button" className="ot-btn" style={{ height: 24, padding: "0 8px", fontSize: 11 }} onClick={() => void refreshLlmProviders(true)}>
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
    </div>
  );
}
