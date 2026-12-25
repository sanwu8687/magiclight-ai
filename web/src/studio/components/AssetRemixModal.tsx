import { useEffect, useState } from "react";
import { Check, RefreshCw, Sparkles, Wand2, X } from "lucide-react";
import { mediaStreamUrl, studioApi } from "../api";
import type { RemixAssetResult, RemixMode, RoleCastingEntry, StudioAsset, StudioAssetCategory } from "../types";

export interface AssetRemixAutoDraftRequest {
  epUid: string;
  targetType: "casting_role" | "shot_scene" | "shot_staging";
  roleName?: string;
  roleType?: RoleCastingEntry["role_type"];
  roleDesc?: string;
  gid?: string;
  providerId?: string;
}

interface AssetRemixModalProps {
  open: boolean;
  projectCode: string;
  episodeId?: string | null;
  defaultRatio?: string;
  assets: StudioAsset[];
  initialMode?: RemixMode;
  initialParentUids?: string[];
  initialPrompt?: string;
  initialTagName?: string;
  initialCategory?: StudioAssetCategory;
  initialEngine?: "auto" | "ark_seedream" | "dreamina_cli";
  bindGroupUid?: string;
  bindSlot?: "first" | "last";
  autoDraftRequest?: AssetRemixAutoDraftRequest | null;
  onSubmitViaTaskCenter?: (params: {
    prompt: string;
    tagName: string;
    targetCategory: StudioAssetCategory;
    ratio: string;
    resolution: string;
    engine: "auto" | "ark_seedream" | "dreamina_cli";
  }) => Promise<void>;
  onClose: () => void;
  onSuccess: (res: RemixAssetResult) => Promise<void> | void;
}

export function AssetRemixModal({
  open,
  projectCode,
  episodeId,
  defaultRatio = "9:16",
  assets,
  initialMode = "variation",
  initialParentUids = [],
  initialPrompt = "",
  initialTagName = "",
  initialCategory,
  initialEngine = "auto",
  bindGroupUid,
  bindSlot,
  autoDraftRequest,
  onSubmitViaTaskCenter,
  onClose,
  onSuccess,
}: AssetRemixModalProps) {
  const [remixMode, setRemixMode] = useState<RemixMode>(initialMode);
  const [selectedParentUids, setSelectedParentUids] = useState<string[]>(initialParentUids);
  const [prompt, setPrompt] = useState(initialPrompt);
  const [tagName, setTagName] = useState(initialTagName);
  const [targetCategory, setTargetCategory] = useState<StudioAssetCategory>(initialCategory || "character");
  const [ratio, setRatio] = useState(defaultRatio);
  const [resolution, setResolution] = useState("1.5K");
  const [engine, setEngine] = useState<"auto" | "ark_seedream" | "dreamina_cli">(initialEngine);
  const [draftingPrompt, setDraftingPrompt] = useState(false);
  const [draftSourceInfo, setDraftSourceInfo] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const autoDraftKey = autoDraftRequest
    ? `${autoDraftRequest.epUid}|${autoDraftRequest.targetType}|${autoDraftRequest.roleName || ""}|${autoDraftRequest.roleType || ""}|${autoDraftRequest.gid || ""}`
    : "";

  async function runAutoDraft(reqSpec: AssetRemixAutoDraftRequest, isCancelled?: () => boolean) {
    setDraftingPrompt(true);
    setLocalError(null);
    try {
      const res = await studioApi.draftCreativeAssetPrompt(reqSpec.epUid, {
        targetType: reqSpec.targetType,
        roleName: reqSpec.roleName,
        roleType: reqSpec.roleType,
        roleDesc: reqSpec.roleDesc,
        gid: reqSpec.gid,
        providerId: reqSpec.providerId,
      });
      if (isCancelled?.()) return;
      setPrompt(res.prompt);
      if (res.suggestedTagName) setTagName(res.suggestedTagName);
      if (res.targetCategory) setTargetCategory(res.targetCategory);
      if (res.ratio) setRatio(res.ratio);
      setDraftSourceInfo(
        res.usedProviderId === "fallback_sanitizer"
          ? "已自动清洗时间码/字幕并锁定单幅电影画面（规则净化）"
          : `已由 AI (${res.usedProviderId}) 提炼纯净单图提示词，严禁九宫格/字幕`,
      );
    } catch (e) {
      if (isCancelled?.()) return;
      setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!isCancelled?.()) setDraftingPrompt(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    setRemixMode(initialMode);
    setSelectedParentUids(initialParentUids);
    setPrompt(initialPrompt);
    setTagName(initialTagName);
    setTargetCategory(
      initialCategory || (initialMode === "keyframe_staging" || initialMode === "frame_replace" ? "keyframe" : "character"),
    );
    setRatio(defaultRatio || "9:16");
    setResolution("1.5K");
    setEngine(initialEngine || "auto");
    setDraftSourceInfo(null);
    setLocalError(null);

    if (!autoDraftRequest) {
      setDraftingPrompt(false);
      return;
    }
    let cancelled = false;
    void runAutoDraft(autoDraftRequest, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [open, initialMode, initialPrompt, initialTagName, initialCategory, initialEngine, defaultRatio, initialParentUids.join(","), autoDraftKey]);

  if (!open) return null;

  const readyAssets = assets.filter((a) => a.status === "READY" && a.abs_path && a.category !== "audio_bgm");

  function toggleParent(uid: string) {
    setSelectedParentUids((prev) => {
      if (prev.includes(uid)) return prev.filter((id) => id !== uid);
      if (prev.length >= 4) return [...prev.slice(1), uid];
      return [...prev, uid];
    });
  }

  async function handleSubmit() {
    if (!prompt.trim()) {
      setLocalError("请填写二创或定妆提示词");
      return;
    }
    if (!onSubmitViaTaskCenter && remixMode !== "t2i" && selectedParentUids.length === 0) {
      setLocalError("变体二创与定帧模式需至少勾选 1 张参考母体/风格资产（或切换为“纯文生新资产”）");
      return;
    }
    setSubmitting(true);
    setLocalError(null);
    try {
      if (onSubmitViaTaskCenter) {
        await onSubmitViaTaskCenter({
          prompt: prompt.trim(),
          tagName: tagName.trim(),
          targetCategory,
          ratio,
          resolution,
          engine,
        });
        onClose();
        return;
      }
      const res = await studioApi.remixAsset(projectCode, {
        episodeId,
        remixMode,
        parentAssetUids: remixMode === "t2i" ? [] : selectedParentUids,
        prompt: prompt.trim(),
        targetCategory,
        tagName: tagName.trim() || undefined,
        ratio,
        resolution,
        engine,
        bindGroupUid,
        bindSlot,
      });
      await onSuccess(res);
      onClose();
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  const slotTitle = bindGroupUid
    ? bindSlot === "last"
      ? "镜头尾帧定妆（Seedream 5.5 · 1.5K）"
      : "镜头首帧定妆（Seedream 5.5 · 1.5K）"
    : "AI 资产生成与二创工坊（Seedream 5.5 · 1.5K）";

  return (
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
      onClick={() => !submitting && onClose()}
    >
      <div
        className="ot-panel ot-studio-scroll"
        style={{
          width: "min(820px, 100%)",
          maxHeight: "90vh",
          overflowY: "auto",
          padding: 18,
          display: "flex",
          flexDirection: "column",
          gap: 14,
          boxShadow: "0 20px 55px rgba(0,0,0,0.7)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Wand2 size={17} color="#60A5FA" />
            <div>
              <div style={{ fontSize: 15.5, fontWeight: 700 }}>{slotTitle}</div>
              <div style={{ fontSize: 11.5, color: "#9AA7BD" }}>
                先通过低成本图片生成确认主体细节、构图与画风，再送入 Seedance 生视频，可大幅降低抽卡废片率
              </div>
            </div>
          </div>
          <button type="button" className="ot-btn" disabled={submitting} onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        {/* Mode + Engine + Specs */}
        <div style={{ display: "grid", gridTemplateColumns: "1.3fr 1fr 1fr 0.65fr 0.65fr", gap: 8 }}>
          <label style={{ fontSize: 11.5, color: "#CBD5E1" }}>
            生图模式
            <select
              className="ot-input"
              style={{ width: "100%", marginTop: 4 }}
              value={remixMode}
              onChange={(e) => {
                const m = e.target.value as RemixMode;
                setRemixMode(m);
                if (m === "keyframe_staging" || m === "frame_replace") setTargetCategory("keyframe");
              }}
            >
              <option value="variation">母体形态/风格二创 (variation)</option>
              <option value="keyframe_staging">多资产融合镜头定帧 (keyframe_staging)</option>
              <option value="t2i">纯文生新参考图 (t2i)</option>
            </select>
          </label>
          <label style={{ fontSize: 11.5, color: "#CBD5E1" }}>
            生图引擎
            <select
              className="ot-input"
              style={{ width: "100%", marginTop: 4 }}
              value={engine}
              onChange={(e) => setEngine(e.target.value as "auto" | "ark_seedream" | "dreamina_cli")}
            >
              <option value="auto">自动推荐 (方舟/即梦)</option>
              <option value="ark_seedream">方舟 Seedream API</option>
              <option value="dreamina_cli">即梦 CLI</option>
            </select>
          </label>
          <label style={{ fontSize: 11.5, color: "#CBD5E1" }}>
            入库资产类别
            <select
              className="ot-input"
              style={{ width: "100%", marginTop: 4 }}
              value={targetCategory}
              onChange={(e) => setTargetCategory(e.target.value as StudioAssetCategory)}
            >
              <option value="keyframe">镜头首尾帧 (keyframe)</option>
              <option value="character">人物/模特 (character)</option>
              <option value="product">商品/核心主体 (product)</option>
              <option value="scene">场景 (scene)</option>
              <option value="prop">生物/动物/道具 (prop)</option>
              <option value="style_ref">视觉风格卡 (style_ref)</option>
            </select>
          </label>
          <label style={{ fontSize: 11.5, color: "#CBD5E1" }}>
            画幅
            <select className="ot-input" style={{ width: "100%", marginTop: 4 }} value={ratio} onChange={(e) => setRatio(e.target.value)}>
              <option value="9:16">9:16</option>
              <option value="16:9">16:9</option>
              <option value="3:4">3:4</option>
              <option value="1:1">1:1</option>
            </select>
          </label>
          <label style={{ fontSize: 11.5, color: "#CBD5E1" }}>
            分辨率
            <select className="ot-input" style={{ width: "100%", marginTop: 4 }} value={resolution} onChange={(e) => setResolution(e.target.value)}>
              <option value="1.5K">1.5K（省额推荐）</option>
              <option value="1K">1K</option>
              <option value="2K">2K</option>
            </select>
          </label>
        </div>

        {/* Parent assets picker */}
        {remixMode !== "t2i" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: "#E2E8F0" }}>
                选择参考母体 / 风格资产（已选 {selectedParentUids.length}/4，点击标签可插入提示词）
              </span>
              {selectedParentUids.length > 0 && (
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                  {selectedParentUids.map((uid) => {
                    const a = readyAssets.find((x) => x.asset_uid === uid);
                    if (!a) return null;
                    return (
                      <button
                        key={uid}
                        type="button"
                        className="ot-btn"
                        style={{ height: 22, padding: "0 7px", fontSize: 11, color: "#93C5FD" }}
                        onClick={() => setPrompt((p) => (p ? `${p} ${a.tag_name}` : a.tag_name))}
                      >
                        + {a.tag_name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {readyAssets.length === 0 ? (
              <div className="ot-card" style={{ padding: 12, fontSize: 12, color: "#9AA7BD" }}>
                暂无已就绪参考图，可先上传母体资产或切为「纯文生新资产 (t2i)」模式。
              </div>
            ) : (
              <div
                className="ot-studio-scroll"
                style={{
                  maxHeight: 170,
                  overflowY: "auto",
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(128px, 1fr))",
                  gap: 8,
                  padding: 4,
                }}
              >
                {readyAssets.map((a) => {
                  const active = selectedParentUids.includes(a.asset_uid);
                  return (
                    <div
                      key={a.asset_uid}
                      onClick={() => toggleParent(a.asset_uid)}
                      style={{
                        cursor: "pointer",
                        borderRadius: 7,
                        border: `1.5px solid ${active ? "#3B82F6" : "#232C3D"}`,
                        background: active ? "rgba(37, 99, 235, 0.16)" : "#0E131C",
                        padding: 6,
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                        position: "relative",
                      }}
                    >
                      {active && (
                        <span
                          style={{
                            position: "absolute",
                            top: 6,
                            right: 6,
                            width: 18,
                            height: 18,
                            borderRadius: "50%",
                            background: "#2563EB",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Check size={11} color="#fff" />
                        </span>
                      )}
                      <img
                        src={mediaStreamUrl(a.abs_path) || ""}
                        alt={a.tag_name}
                        style={{ width: "100%", height: 74, objectFit: "cover", borderRadius: 5, background: "#0B0E14" }}
                      />
                      <div style={{ fontSize: 11, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {a.tag_name}
                      </div>
                      <div style={{ fontSize: 10, color: "#8F9BB0" }}>{a.category}</div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <label style={{ fontSize: 12, color: "#CBD5E1" }}>
          输出资产标签名（留空自动生成，如 @主角_战损版）
          <input
            className="ot-input"
            style={{ width: "100%", marginTop: 4 }}
            placeholder="例如：@商品主图_霓虹桌面首帧"
            value={tagName}
            onChange={(e) => setTagName(e.target.value)}
          />
        </label>

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, color: "#CBD5E1", fontWeight: 600 }}>
              纯净单图生图提示词（确认或微调后再出图，支持 @标签 引用已有素材）
            </span>
            {autoDraftRequest && (
              <button
                type="button"
                className="ot-btn"
                style={{ height: 24, padding: "0 8px", fontSize: 11, borderColor: "#8B5CF6", color: "#DDD6FE" }}
                disabled={draftingPrompt || submitting}
                onClick={() => void runAutoDraft(autoDraftRequest)}
              >
                <RefreshCw size={11} /> {draftingPrompt ? "AI 提炼中..." : "重新 AI 提炼提示词"}
              </button>
            )}
          </div>
          {(draftingPrompt || draftSourceInfo) && (
            <div
              style={{
                padding: "6px 10px",
                borderRadius: 6,
                fontSize: 11,
                background: draftingPrompt ? "rgba(59,130,246,0.14)" : "rgba(16,185,129,0.12)",
                color: draftingPrompt ? "#93C5FD" : "#6EE7B7",
                border: `1px solid ${draftingPrompt ? "rgba(59,130,246,0.35)" : "rgba(16,185,129,0.32)"}`,
              }}
            >
              {draftingPrompt ? "AI 正在结合画风提炼单幅静态参考图提示词，并剥离时间码与字幕字样..." : draftSourceInfo}
            </div>
          )}
          <textarea
            className="ot-input ot-studio-scroll"
            style={{ width: "100%", height: 120, lineHeight: 1.55 }}
            placeholder={draftingPrompt ? "正在由 AI 生成纯净单图提示词..." : "描述单幅画面构图、主体外貌、材质与光影风格（无时间码、无九宫格、无字幕）..."}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </div>

        {localError && (
          <div style={{ padding: "8px 10px", borderRadius: 6, background: "rgba(239,68,68,0.14)", color: "#FCA5A5", fontSize: 12 }}>
            {localError}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="ot-btn" disabled={submitting} onClick={onClose}>
            取消
          </button>
          <button type="button" className="ot-btn ot-btn-primary" disabled={submitting || draftingPrompt} onClick={() => void handleSubmit()}>
            <Sparkles size={13} />{" "}
            {submitting
              ? "提交中..."
              : onSubmitViaTaskCenter
                ? "确认并加入任务中心生图"
                : bindGroupUid
                  ? "生成并自动绑定回镜头"
                  : "调用 Seedream 生成入库"}
          </button>
        </div>
      </div>
    </div>
  );
}
