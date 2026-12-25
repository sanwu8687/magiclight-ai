import { useEffect, useMemo, useState } from "react";
import { Copy, ArrowRight, X } from "lucide-react";
import { mediaStreamUrl, studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type { GroupBinding, StudioAsset, StudioDrawGroup, StudioEpisode } from "../types";

export interface CloneVariantModalProps {
  open: boolean;
  sourceEpisode: StudioEpisode;
  groups: StudioDrawGroup[];
  allAssets: StudioAsset[];
  onClose: () => void;
  onCloned: (newEpUid: string) => Promise<void> | void;
}

export function CloneVariantModal({
  open,
  sourceEpisode,
  groups,
  allAssets,
  onClose,
  onCloned,
}: CloneVariantModalProps) {
  const { setBusy, setError } = useStudioStore();
  const [title, setTitle] = useState("");
  const [copyKeyframes, setCopyKeyframes] = useState(true);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  const uniqueTags = useMemo(() => {
    const tags = new Set<string>();
    for (const g of groups) {
      try {
        const bindings = JSON.parse(g.bindings_json || "[]") as GroupBinding[];
        for (const b of bindings) {
          if (b.tag) tags.add(b.tag);
        }
      } catch {
        // ignore parse errors
      }
      const promptMatches = g.prompt_text.match(/@[A-Za-z0-9_\u4e00-\u9fa5-]+/g) || [];
      for (const m of promptMatches) tags.add(m);
    }
    return [...tags];
  }, [groups]);

  useEffect(() => {
    if (open) {
      setTitle(`${sourceEpisode.title || sourceEpisode.episode_id}_AB变体`);
      setCopyKeyframes(true);
      setMapping({});
    }
  }, [open, sourceEpisode]);

  if (!open) return null;

  const assetByTag = new Map<string, StudioAsset>();
  for (const a of allAssets) {
    assetByTag.set(a.tag_name, a);
  }

  const replacements = Object.entries(mapping)
    .filter(([, toAssetUid]) => Boolean(toAssetUid))
    .map(([fromTag, toAssetUid]) => ({ fromTag, toAssetUid }));

  async function handleClone() {
    if (submitting || replacements.length === 0) return;
    setSubmitting(true);
    try {
      setError(null);
      setBusy("正在克隆创意结构并批量替换资产...");
      const res = await studioApi.cloneCreativeVariant(sourceEpisode.ep_uid, {
        title: title.trim() || undefined,
        replacements,
        copyKeyframes,
      });
      await onCloned(res.episode.ep_uid);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      setSubmitting(false);
    }
  }

  return (
    <div className="ot-modal-backdrop" onClick={onClose}>
      <div
        className="ot-panel"
        style={{
          width: "min(680px, 94vw)",
          maxHeight: "88vh",
          padding: 20,
          display: "flex",
          flexDirection: "column",
          gap: 14,
          overflow: "hidden",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Copy size={18} color="#34D399" />
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>A/B 换资产裂变新创意单</h3>
          </div>
          <button type="button" className="ot-btn" style={{ padding: "0 8px" }} onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div style={{ fontSize: 12, color: "#9AA7BD", lineHeight: 1.5 }}>
          保持当前「{sourceEpisode.title || sourceEpisode.episode_id}」的爆款镜头节拍、时长与构图不变，选择需要替换的资产标签即可一键派生一条全新的可抽卡创意单。
        </div>

        <label style={{ fontSize: 12, color: "#CBD5E1" }}>
          新变体作品标题
          <input
            className="ot-input"
            style={{ width: "100%", marginTop: 4 }}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>

        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "#CBD5E1", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={copyKeyframes}
            onChange={(e) => setCopyKeyframes(e.target.checked)}
          />
          未涉及被替换标签的镜头卡保留原首帧 / 尾帧定妆图（受影响的镜头将自动清空首尾帧以待重定妆）
        </label>

        <div
          className="ot-studio-scroll"
          style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 8 }}
        >
          {uniqueTags.length === 0 ? (
            <div style={{ padding: 24, textAlign: "center", color: "#9AA7BD", fontSize: 12 }}>
              当前创意单中尚未引用任何 @资产标签，无法进行资产替换裂变。
            </div>
          ) : (
            uniqueTags.map((tag) => {
              const orig = assetByTag.get(tag);
              return (
                <div
                  key={tag}
                  className="ot-card"
                  style={{ padding: "10px 12px", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 160 }}>
                    {orig?.abs_path && (
                      <img
                        src={mediaStreamUrl(orig.abs_path) || ""}
                        alt={tag}
                        style={{ width: 28, height: 28, borderRadius: 4, objectFit: "cover" }}
                      />
                    )}
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 700, color: "#F1F5F9" }}>{tag}</div>
                      <div style={{ fontSize: 10.5, color: "#647188" }}>
                        {orig ? `${orig.category} (${orig.asset_layer || "L1"})` : "未匹配资产文件"}
                      </div>
                    </div>
                  </div>

                  <ArrowRight size={14} color="#647188" />

                  <select
                    className="ot-input"
                    style={{ flex: 1, minWidth: 200 }}
                    value={mapping[tag] || ""}
                    onChange={(e) => setMapping((prev) => ({ ...prev, [tag]: e.target.value }))}
                  >
                    <option value="">-- 保持原资产 {tag} 不变 --</option>
                    {allAssets
                      .filter((a) => a.tag_name !== tag)
                      .map((a) => (
                        <option key={a.asset_uid} value={a.asset_uid}>
                          替换为：{a.tag_name} ({a.category})
                        </option>
                      ))}
                  </select>
                </div>
              );
            })
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: 4 }}>
          <span style={{ fontSize: 12, color: "#9AA7BD" }}>
            已设置替换项：<strong style={{ color: "#34D399" }}>{replacements.length}</strong> 个
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="ot-btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="ot-btn ot-btn-primary"
              disabled={replacements.length === 0 || submitting}
              onClick={() => void handleClone()}
            >
              <Copy size={13} /> {submitting ? "正在裂变..." : "一键派生新创意单"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
