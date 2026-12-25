// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreativeProposalPool } from "./CreativeProposalPool";
import type { ScriptCreativeProposal } from "../types";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const SAMPLE_PROPOSALS: ScriptCreativeProposal[] = [
  {
    id: "P1",
    angle: "light_swap",
    angle_label: "轻度换壳复刻",
    title: "方案一：高能换角复刻",
    hook: "前3秒门外淋雨悬念",
    target_seconds: 30,
    pitch: "保留原节奏，替换为我方人物与礼服。",
    why_it_works: "复用已验证爆款节拍",
    suggested_assets: ["@露西"],
    outline_beats: [{ title: "G1", seconds: 30, desc: "门外爆发冲突" }],
  },
  {
    id: "P2",
    angle: "hook_variant",
    angle_label: "前3秒换Hook测试",
    title: "方案二：前3秒反转Hook",
    hook: "甩出契约书开启逆转",
    target_seconds: 30,
    pitch: "聚焦投流前三秒完播拉升。",
    why_it_works: "极强开场注意力抓取",
    suggested_assets: ["@露西"],
    outline_beats: [{ title: "G1", seconds: 30, desc: "正面反转" }],
  },
];

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe("CreativeProposalPool", () => {
  it("supports multi-selecting proposals and dispatching batch creation", async () => {
    const onBatchExpand = vi.fn();
    const onDelete = vi.fn();
    const onClear = vi.fn();

    await act(async () => {
      root.render(
        <CreativeProposalPool
          proposals={SAMPLE_PROPOSALS}
          heading="多方案池"
          onDeleteProposal={onDelete}
          onClearAll={onClear}
          onBatchExpand={onBatchExpand}
        />,
      );
    });

    const checkboxes = Array.from(container.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    expect(checkboxes.length).toBe(2);

    await act(async () => {
      checkboxes[0].click();
      checkboxes[1].click();
    });

    const batchBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("一键批量建单 (2 套)"),
    );
    expect(batchBtn).toBeTruthy();
    expect(batchBtn!.disabled).toBe(false);

    await act(async () => {
      batchBtn!.click();
    });

    expect(onBatchExpand).toHaveBeenCalledWith(["P1", "P2"]);
  });
});
