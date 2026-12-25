import { Languages } from "lucide-react";
import { DIALOGUE_LANGUAGE_PRESETS } from "../types";

export interface DialogueLanguageSelectProps {
  value: string;
  onChange: (nextLang: string) => void;
  label?: string;
  compact?: boolean;
  disabled?: boolean;
}

const PRESET_SET = new Set<string>(DIALOGUE_LANGUAGE_PRESETS);

const DIALOGUE_LANGUAGE_LABELS: Record<string, string> = {
  中文: "中文（普通话）",
  English: "英文（English）",
  "Bahasa Indonesia": "印尼语（Bahasa Indonesia）",
  日本語: "日语（日本語）",
  한국어: "韩语（한국어）",
  Español: "西班牙语（Español）",
  ภาษาไทย: "泰语（ภาษาไทย）",
  "Tiếng Việt": "越南语（Tiếng Việt）",
  无对白: "无对白（纯画面/音效）",
};

export function formatDialogueLanguageLabel(lang: string): string {
  const clean = (lang || "").trim();
  return DIALOGUE_LANGUAGE_LABELS[clean] || clean || "中文（普通话）";
}

const DIALOGUE_GLOSS_RE =
  /[ \t]*(?:〔\s*(?:译|中|中文)\s*[：:][^〕\n]*〕|【\s*(?:译|中|中文)\s*[：:][^】\n]*】|[（(]\s*(?:译|中|中文)\s*[：:][^）)\n]*[）)])/g;

export function countPromptDialogueGlosses(text: string): number {
  if (!text) return 0;
  const matches = text.match(DIALOGUE_GLOSS_RE);
  return matches ? matches.length : 0;
}

export function stripPromptDialogueGlosses(text: string): string {
  if (!text) return text;
  return text.replace(DIALOGUE_GLOSS_RE, "").replace(/[ \t]+\r?\n/g, "\n");
}

/**
 * Shared selector for target dialogue/voiceover language across Tab 2 & Tab 3.
 * Supports common presets (Chinese, English, Indonesian, Japanese, Korean,
 * Spanish, Thai, Vietnamese, Silent) as well as any user-entered custom language.
 */
export function DialogueLanguageSelect({
  value,
  onChange,
  label = "对白语言：",
  compact = false,
  disabled = false,
}: DialogueLanguageSelectProps) {
  const normalized = value.trim() || "中文";
  const isCustom = !PRESET_SET.has(normalized);

  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: compact ? 4 : 6, flexWrap: "wrap" }}>
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          fontSize: compact ? 11 : 11.5,
          color: "#94A3B8",
          whiteSpace: "nowrap",
        }}
      >
        <Languages size={compact ? 12 : 13} color="#60A5FA" />
        {label}
      </span>
      <select
        className="ot-select"
        disabled={disabled}
        value={isCustom ? "__custom__" : normalized}
        onChange={(e) => {
          const picked = e.target.value;
          if (picked === "__custom__") {
            if (!isCustom) onChange("马来语");
          } else {
            onChange(picked);
          }
        }}
        style={{
          height: compact ? 28 : 30,
          fontSize: compact ? 11.5 : 12,
          padding: "0 8px",
          minWidth: compact ? 156 : 180,
        }}
        title="选择生成分镜与 Seedance 提示词时的对白/旁白语言（结构标签保持中文以通过规范校验）"
      >
        {DIALOGUE_LANGUAGE_PRESETS.map((lang) => (
          <option key={lang} value={lang}>
            {formatDialogueLanguageLabel(lang)}
          </option>
        ))}
        <option value="__custom__">自定义其他语言...</option>
      </select>
      {isCustom && (
        <input
          className="ot-input"
          disabled={disabled}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="如：马来语 / 法语 / 阿拉伯语"
          style={{
            height: compact ? 28 : 30,
            fontSize: compact ? 11.5 : 12,
            width: compact ? 130 : 150,
            padding: "0 8px",
          }}
        />
      )}
    </div>
  );
}
