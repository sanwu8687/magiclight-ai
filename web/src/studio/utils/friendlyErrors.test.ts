import { describe, expect, it } from "vitest";
import { formatFriendlyStudioError } from "./friendlyErrors";

describe("formatFriendlyStudioError", () => {
  it("translates Sidecar offline errors into actionable Chinese guidance", () => {
    const res = formatFriendlyStudioError("TypeError: Failed to fetch http://127.0.0.1:17890/api/health");
    expect(res.title).toContain("无法连接本地 Studio 后台服务");
    expect(res.action).toBe("settings");
    expect(res.raw).toContain("Failed to fetch");
  });

  it("translates Dreamina auth / token errors", () => {
    const res = formatFriendlyStudioError("dreamina-canvas auth login required: unauthorized token");
    expect(res.title).toContain("即梦 CLI 登录状态已失效或尚未授权");
    expect(res.action).toBe("settings");
  });

  it("translates credit insufficiency and rate limits", () => {
    const creditRes = formatFriendlyStudioError("Error: insufficient credit for video generation");
    expect(creditRes.title).toContain("可用积分不足");

    const rateRes = formatFriendlyStudioError("HTTP 429 Too Many Requests / rate limit exceeded");
    expect(rateRes.title).toContain("限流");
    expect(rateRes.action).toBe("settings");
  });

  it("translates missing CLI binary errors", () => {
    const cliRes = formatFriendlyStudioError("spawn ffmpeg ENOENT not found");
    expect(cliRes.title).toContain("缺少必需的本地命令行工具");
    expect(cliRes.action).toBe("settings");
  });

  it("passes unknown clean messages through unchanged", () => {
    const res = formatFriendlyStudioError("自定义创意标题不能为空");
    expect(res.title).toBe("自定义创意标题不能为空");
    expect(res.action).toBeUndefined();
  });
});
