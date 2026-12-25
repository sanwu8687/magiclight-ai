export interface FriendlyStudioError {
  title: string;
  raw: string;
  action?: "settings";
  actionLabel?: string;
}

export function formatFriendlyStudioError(rawInput: string): FriendlyStudioError {
  const raw = (rawInput || "").trim();
  const lower = raw.toLowerCase();

  if (
    lower.includes("failed to fetch") ||
    lower.includes("econnrefused") ||
    lower.includes("sidecar 离线") ||
    lower.includes("未连接到本地 studio sidecar")
  ) {
    return {
      title: "无法连接本地 Studio 后台服务 (127.0.0.1:17890)，请确认服务已启动或重启软件后重试。",
      raw,
      action: "settings",
      actionLabel: "环境自检",
    };
  }

  if (
    (lower.includes("dreamina") &&
      (lower.includes("未登录") ||
        lower.includes("未授权") ||
        lower.includes("unauthorized") ||
        lower.includes("auth") ||
        lower.includes("login") ||
        lower.includes("token"))) ||
    lower.includes("auth login") ||
    lower.includes("即梦 cli 未授权")
  ) {
    return {
      title: "即梦 CLI 登录状态已失效或尚未授权，请先重新登录即梦账号后再试。",
      raw,
      action: "settings",
      actionLabel: "去设置排查",
    };
  }

  if (
    lower.includes("积分不足") ||
    lower.includes("insufficient credit") ||
    lower.includes("not enough credit") ||
    lower.includes("credit limit")
  ) {
    return {
      title: "即梦账号可用积分不足或超出单卡上限，请检查积分余额或适当调整预算上限。",
      raw,
    };
  }

  if (
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("quota") ||
    lower.includes("限流")
  ) {
    return {
      title: "AI 模型或生图接口触发限流/配额限制，请稍候片刻或切换备用大模型重试。",
      raw,
      action: "settings",
      actionLabel: "切换模型",
    };
  }

  if (
    (lower.includes("enoent") || lower.includes("not found") || lower.includes("未检测到")) &&
    (lower.includes("ffmpeg") || lower.includes("codex") || lower.includes("dreamina") || lower.includes("python"))
  ) {
    return {
      title: "缺少必需的本地命令行工具（如 FFmpeg / Codex CLI / 即梦 CLI），请前往环境自检确认路径。",
      raw,
      action: "settings",
      actionLabel: "打开环境自检",
    };
  }

  return { title: raw, raw };
}
