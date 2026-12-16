import fs from "node:fs";
import path from "node:path";

export interface DialogueLine {
  speaker: string;
  text: string;
}

const NON_SPEAKER_RE =
  /^(场|场景|时间|地点|人物|备注|注|注释|导演注|附注|注意|旁白|OS|VO|字幕|画面|镜头|提示|说明|第\d+集|EP\d+|Scene|Note)$/i;
const BILINGUAL_SPEAKER_HEADER_RE = /^[\u4e00-\u9fa5]{1,10}\s*[/／]\s*[A-Z][A-Z0-9\s.'-]{1,30}$/m;

export function extractDialogueLines(scriptText: string): DialogueLine[] {
  // 双语短剧剧本采用独立行「角色名 / ENGLISH_NAME」分段，不适用行内冒号抽取，避免把「注：...」或台词内冒号误判为说话人
  if (BILINGUAL_SPEAKER_HEADER_RE.test(scriptText)) {
    return [];
  }
  const out: DialogueLine[] = [];
  for (const raw of scriptText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("【") || line.startsWith("---")) continue;

    // Match: 角色名（动作括注）：台词  or  角色名: "台词"
    const m = line.match(
      /^([A-Za-z0-9_\u4e00-\u9fa5]{1,15})\s*(?:（[^）]*）|\([^)]*\))?\s*[：:]\s*(.+)$/,
    );
    if (!m) continue;
    const speaker = m[1].trim();
    if (NON_SPEAKER_RE.test(speaker)) continue;

    // Strip inline parenthetical stage directions like （冷笑） or (angry)
    let text = m[2].trim();
    text = text.replace(/^[（(][^）)]*[）)]\s*/, "").trim();
    text = text.replace(/^[“"「『]+|[”"」』]+$/g, "").trim();
    if (!text) continue;

    out.push({ speaker, text });
  }
  return out;
}

export function writeDialogueSourceFile(scriptPath: string, outputPath: string): DialogueLine[] {
  const scriptText = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, "utf-8") : "";
  const lines = extractDialogueLines(scriptText);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const content = lines.map((l) => `${l.speaker}：${l.text}`).join("\n");
  fs.writeFileSync(outputPath, content, "utf-8");
  return lines;
}
