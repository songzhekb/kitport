// kp apply 在终端里的两个画面：勾选要安装的内容、显示安装进度。
import { stepLabel, type InstallStep, type ProgressSink, type ReviewRow } from "@kitport/core";
import type { Screen } from "./screen.ts";
import { createPickList, createProgressView, type Note, type ProgressRow } from "./views.ts";

export interface PickInstallOptions {
  /** 清单来源 */
  source: string;
  rows: ReviewRow[];
  /** 跳过这些项时，还要告诉用户什么（会先装 mise、会改 PATH 等） */
  notes: (skipped: InstallStep[]) => Note[];
}

/** 勾选要安装的内容，默认全部勾选；返回跳过的项，取消时返回 undefined */
export async function pickInstall({ source, rows, notes }: PickInstallOptions, screen: Screen): Promise<InstallStep[] | undefined> {
  const picked = new Set(rows);
  const skipped = () => rows.filter((r) => !picked.has(r)).map((r) => r.step);
  const isDev = (r: ReviewRow) => r.step.kind !== "package";
  const list = createPickList(screen, {
    title: "选择要安装的内容",
    subtitle: source.replace("：", "  "),
    rows,
    picked,
    enter: "安装",
    notes: () => (picked.size > 0 ? notes(skipped()) : []),
    shortcut: rows.some(isDev) && !rows.every(isDev) ? { key: "s", label: "只装开发工具", pick: isDev } : undefined,
  });
  try {
    list.draw();
    const action = await screen.readKeys((key) => {
      const result = list.onKey(key);
      if (!result) list.draw();
      return result;
    });
    return action === "next" ? skipped() : undefined;
  } finally {
    screen.clear();
  }
}

/** 下载占单项进度的比例，其余是解压和安装（没有数据，装完时一次加上） */
const DOWNLOAD_SHARE = 0.9;

export interface InstallProgressView extends ProgressSink {
  finish: () => void;
}

/** deps：先要装的（如 mise）；和后面的内容连成一个列表 */
export function showInstallProgress(deps: string[], steps: InstallStep[], screen: Screen): InstallProgressView {
  const rows: (ProgressRow & { label: string })[] = [
    ...deps.map((name) => ({ name, detail: "需要先安装", label: name })),
    ...steps.map((s) => ({
      name: s.name.replace(/^[^:]+:/, ""),
      detail: s.kind === "package" ? undefined : s.detail.replaceAll(", ", "、"),
      label: stepLabel(s),
    })),
  ];
  const view = createProgressView(rows, screen);
  // 前面的准备没成功时可能跳过几项，所以按名称找，不按顺序数
  const waiting = new Set(rows.keys());
  let current: number | undefined;
  return {
    begin(label, note) {
      current = [...waiting].find((i) => rows[i]!.label === label);
      if (current === undefined) return;
      waiting.delete(current);
      view.note(note ? { text: note } : undefined);
      view.begin(current, "正在安装");
    },
    update(fraction) {
      if (current === undefined || fraction === undefined) return;
      view.update(current, fraction >= 1 ? "正在安装" : `已下载 ${Math.floor(fraction * 100)}%`, fraction * DOWNLOAD_SHARE);
    },
    note: (text) => view.note({ text, warn: true }),
    end(error) {
      view.note(undefined);
      if (current !== undefined) view.end(current, error !== undefined);
      current = undefined;
    },
    finish: view.finish,
  };
}
