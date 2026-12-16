import { useState, type ChangeEvent } from "react";
import { Upload, Scissors, ArrowLeft, Link2, Lock } from "lucide-react";
import { mediaStreamUrl, studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type { SplitPreviewItem } from "../types";

export function GlobalAssetsView({ initialTab }: { initialTab: "assets" | "split" }) {
  const { activeProject, globalAssets, openProject, refreshActiveEpisode, setMainMode, setBusy, setError } =
    useStudioStore();
  const [tab, setTab] = useState<"assets" | "split">(initialTab);
  const [rawScript, setRawScript] = useState("");
  const [customPattern, setCustomPattern] = useState("");
  const [splitPreview, setSplitPreview] = useState<SplitPreviewItem[]>([]);

  const [externalDir, setExternalDir] = useState("");
  const [linkSummary, setLinkSummary] = useState<string | null>(null);
  const [assetCategory, setAssetCategory] = useState<"character" | "scene" | "prop">("character");
  const [assetAlias, setAssetAlias] = useState("");
  const [assetVoice, setAssetVoice] = useState("");

  if (!activeProject) return null;
  const project = activeProject;

  async function handlePreviewSplit() {
    try {
      const res = await studioApi.splitScripts(project.project_code, {
        text: rawScript,
        pattern: customPattern || undefined,
        commit: false,
      });
      setSplitPreview(res.preview);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleCommitSplit() {
    try {
      setBusy("正在切集落盘...");
      await studioApi.splitScripts(project.project_code, {
        text: rawScript,
        pattern: customPattern || undefined,
        commit: true,
      });
      await openProject(project.project_code, true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleLinkExternalDir() {
    if (!externalDir.trim()) return;
    try {
      setError(null);
      setLinkSummary(null);
      setBusy("正在零拷贝链接本地资产目录...");
      const res = await studioApi.linkAssetsDir(project.project_code, externalDir.trim());
      await openProject(project.project_code, false);
      await refreshActiveEpisode();
      setLinkSummary(
        `已链接 ${res.externalDir}：入库全本标准资产 ${res.linkedGlobalCount} 项，按集绑定 ${res.linkedEpisodeCount} 项（涉及 ${res.episodesTouched.length} 集）`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleLockAllProjectAssets() {
    try {
      setError(null);
      setBusy("正在批量校验并锁定全剧已就绪分集...");
      const res = await studioApi.lockAllProjectAssets(project.project_code);
      await openProject(project.project_code, false);
      await refreshActiveEpisode();
      setLinkSummary(
        `批量锁定完成：已锁定 ${res.locked.length}/${res.total} 集` +
          (res.skipped.length > 0 ? `，跳过 ${res.skipped.length} 集（仍存在缺失或空白）` : "，全剧已就绪！"),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  function handleScriptFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setRawScript(String(reader.result || ""));
    reader.readAsText(file, "utf-8");
  }

  function handleAssetUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        setBusy(`上传资产 ${file.name}...`);
        const res = await studioApi.uploadAsset(project.project_code, {
          category: assetCategory,
          script_alias: assetAlias || undefined,
          voice_profile: assetCategory === "character" ? assetVoice || undefined : undefined,
          filename: file.name,
          base64Data: String(reader.result || ""),
        });
        await openProject(project.project_code, false);
        setAssetAlias("");
        setAssetVoice("");
        if (res.affectedUnits > 0) {
          setError(`已替换资产图，有 ${res.affectedUnits} 个单元标黄待重抽`);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
    };
    reader.readAsDataURL(file);
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div style={{ padding: "16px 20px 12px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>
            {tab === "assets" ? "00_全本标准资产与声线库" : "全本剧本智能切集器"}
          </div>
          <div style={{ fontSize: 12, color: "#9AA7BD", marginTop: 2 }}>
            {project.project_name} ({project.project_code}) · 全本资产自动按引用路径映射至各集，无需重复拷贝
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className={`ot-btn${tab === "assets" ? " ot-btn-primary" : ""}`} onClick={() => setTab("assets")}>
            <Upload size={12} /> 资产与声线库 ({globalAssets.length})
          </button>
          <button type="button" className={`ot-btn${tab === "split" ? " ot-btn-primary" : ""}`} onClick={() => setTab("split")}>
            <Scissors size={12} /> 剧本切集器
          </button>
          <button type="button" className="ot-btn" onClick={() => setMainMode("episode")}>
            <ArrowLeft size={12} /> 返回当前集
          </button>
        </div>
      </div>

      {tab === "assets" ? (
        <div style={{ flex: 1, minHeight: 0, padding: "0 20px 20px", display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="ot-panel" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: "#93C5FD", display: "inline-flex", alignItems: "center", gap: 5 }}>
                <Link2 size={13} /> 链接本地/NAS 已有资产目录（零拷贝自动按集绑定）：
              </span>
              <input
                className="ot-input"
                style={{ flex: 1, minWidth: 280 }}
                placeholder="粘贴本地或 NAS 资产根目录，如 E:\Gadis Desa Jadi Nyonya CEO"
                value={externalDir}
                onChange={(e) => setExternalDir(e.target.value)}
              />
              <button
                type="button"
                className="ot-btn ot-btn-primary"
                disabled={!externalDir.trim()}
                onClick={() => void handleLinkExternalDir()}
              >
                <Link2 size={12} /> 一键链接并自动绑定
              </button>
              <button
                type="button"
                className="ot-btn"
                onClick={() => void handleLockAllProjectAssets()}
                title="自动用全本库消红后，批量锁定所有无缺失分集"
              >
                <Lock size={12} /> 一键批量锁定全剧资产
              </button>
            </div>
            {linkSummary && (
              <div style={{ fontSize: 11.5, color: "#34D399" }}>{linkSummary}</div>
            )}
          </div>

          <div className="ot-panel" style={{ padding: 12, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <select
              className="ot-input"
              value={assetCategory}
              onChange={(e) => setAssetCategory(e.target.value as "character" | "scene" | "prop")}
            >
              <option value="character">角色定妆图</option>
              <option value="scene">场景概念图</option>
              <option value="prop">道具参考图</option>
            </select>
            <input
              className="ot-input"
              style={{ width: 150 }}
              placeholder="剧本称呼 (如 顾沉)"
              value={assetAlias}
              onChange={(e) => setAssetAlias(e.target.value)}
            />
            {assetCategory === "character" && (
              <input
                className="ot-input"
                style={{ flex: 1, minWidth: 220 }}
                placeholder="固定声线 (如 30岁男性，嗓音低沉冷峻，语速干脆)"
                value={assetVoice}
                onChange={(e) => setAssetVoice(e.target.value)}
              />
            )}
            <label className="ot-btn ot-btn-primary" style={{ cursor: "pointer" }}>
              <Upload size={12} /> 上传图片入库
              <input type="file" accept="image/*" hidden onChange={handleAssetUpload} />
            </label>
          </div>

          <div
            className="ot-studio-scroll"
            style={{
              flex: 1,
              overflowY: "auto",
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
              gap: 12,
              alignContent: "start",
            }}
          >
            {globalAssets.map((a) => (
              <GlobalAssetItem
                key={a.asset_uid}
                asset={a}
                onSave={async (voice, alias) => {
                  await studioApi.updateAsset(a.asset_uid, { voice_profile: voice, script_alias: alias });
                  await openProject(project.project_code, false);
                }}
              />
            ))}
          </div>
        </div>
      ) : (
        <div style={{ flex: 1, minHeight: 0, padding: "0 20px 20px", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
          <div className="ot-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 13, fontWeight: 700 }}>粘贴或加载全本剧本 (.txt / .md)</span>
              <label className="ot-btn" style={{ cursor: "pointer" }}>
                导入文件
                <input type="file" accept=".txt,.md" hidden onChange={handleScriptFile} />
              </label>
            </div>
            <input
              className="ot-input"
              placeholder="可选：自定义切集正则（默认匹配 第1集 / EP01）"
              value={customPattern}
              onChange={(e) => setCustomPattern(e.target.value)}
            />
            <textarea
              className="ot-input ot-studio-scroll"
              style={{ flex: 1, resize: "none", fontFamily: "monospace", lineHeight: 1.55 }}
              placeholder={"示例：\n第1集\n场景：顶楼办公室_夜内\n顾沉：合同签好了吗？\n\n第2集\n..."}
              value={rawScript}
              onChange={(e) => setRawScript(e.target.value)}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="ot-btn" onClick={() => void handlePreviewSplit()}>预览切集</button>
              <button type="button" className="ot-btn ot-btn-primary" disabled={splitPreview.length === 0} onClick={() => void handleCommitSplit()}>
                写入分集目录 ({splitPreview.length} 集)
              </button>
            </div>
          </div>

          <div className="ot-panel ot-studio-scroll" style={{ padding: 14, overflowY: "auto" }}>
            <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 10 }}>切集预览 ({splitPreview.length} 集)</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {splitPreview.map((item) => (
                <div key={item.episode_id} className="ot-card" style={{ padding: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 700 }}>
                    <span>{item.episode_id} · {item.title}</span>
                    <span style={{ color: "#9AA7BD" }}>{item.word_count} 字</span>
                  </div>
                  <div style={{ fontSize: 11, color: "#647188", marginTop: 4, whiteSpace: "pre-wrap" }}>
                    {item.content.slice(0, 150)}...
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function GlobalAssetItem({
  asset,
  onSave,
}: {
  asset: {
    asset_uid: string;
    category: string;
    tag_name: string;
    script_alias: string | null;
    voice_profile: string | null;
    abs_path: string | null;
    file_md5: string | null;
  };
  onSave: (voice: string, alias: string) => Promise<void>;
}) {
  const [alias, setAlias] = useState(asset.script_alias || "");
  const [voice, setVoice] = useState(asset.voice_profile || "");

  return (
    <div className="ot-card is-ready" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", gap: 10 }}>
        <img
          src={mediaStreamUrl(asset.abs_path) || ""}
          alt={asset.tag_name}
          style={{ width: 64, height: 86, objectFit: "cover", borderRadius: 6, background: "#0B0E14", flexShrink: 0 }}
        />
        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 5 }}>
          <div style={{ fontSize: 13, fontWeight: 700 }}>{asset.tag_name}</div>
          <div style={{ fontSize: 11, color: "#9AA7BD" }}>
            {asset.category} · MD5 {asset.file_md5?.slice(0, 8) || "-"}
          </div>
          <input
            className="ot-input"
            placeholder="剧本称呼"
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
          />
        </div>
      </div>
      {asset.category === "character" && (
        <input
          className="ot-input"
          placeholder="固定声线描述"
          value={voice}
          onChange={(e) => setVoice(e.target.value)}
        />
      )}
      <button type="button" className="ot-btn" onClick={() => void onSave(voice, alias)}>
        保存资产属性
      </button>
    </div>
  );
}
