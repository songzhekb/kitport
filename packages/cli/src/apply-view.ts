// kp apply 在终端里的两个画面：勾选要安装的内容、显示安装进度。
import { appName, stepLabel, type InstallStep, type ProgressSink, type ReviewRow } from "@kitport/core";
import type { Screen } from "./screen.ts";
import { createPickList, createProgressView, type Note, type ProgressRow } from "./views.ts";

export interface PickInstallOptions {
  /** 清单来源；前面已经说过时没有 */
  source?: string;
  rows: ReviewRow[];
  /** 跳过这些项时，还要告诉用户什么（会先装 mise、会改 PATH 等） */
  notes: (skipped: InstallStep[]) => Note[];
  /** 可以一项都不选 */
  allowEmpty?: boolean;
  /** 还有软件设置要处理，选完还会往下走 */
  hasSettings?: boolean;
  /** 连不上 GitHub：开发环境默认不勾选 */
  offline?: boolean;
}

/** 勾选要安装的内容，标了 off 的默认不勾选；返回跳过的项，取消时返回 undefined */
export async function pickInstall({ source, rows, notes, allowEmpty, hasSettings, offline }: PickInstallOptions, screen: Screen): Promise<InstallStep[] | undefined> {
  const picked = new Set(rows.filter((r) => !r.off && !(offline && r.step.kind !== "package")));
  const skipped = () => rows.filter((r) => !picked.has(r)).map((r) => r.step);
  const list = createPickList(screen, {
    title: "选择要安装的内容",
    subtitle: source?.replace("：", "  "),
    rows,
    picked,
    get enter() {
      return hasSettings || picked.size === 0 ? "继续" : "安装";
    },
    allowEmpty,
    notes: () => [
      ...(offline ? [{ text: "现在连不上 GitHub，开发环境装不了", warn: true }] : []),
      ...(picked.size > 0 ? notes(skipped()) : hasSettings ? [{ text: "不安装软件，只处理软件设置" }] : []),
    ],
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

export interface InstallProgressView extends ProgressSink {
  finish: () => void;
}

const DEP_DETAIL: Record<string, string> = { gh: "登录 GitHub 用", mise: "管理开发环境用", Homebrew: "安装软件用" };

/** deps：先要装的（如 mise）；和后面的内容连成一个列表。failedText：没装上时写什么 */
export function showInstallProgress(deps: string[], steps: InstallStep[], screen: Screen, failedText?: string): InstallProgressView {
  const rows: (ProgressRow & { label: string })[] = [
    ...deps.map((name) => ({ name, detail: DEP_DETAIL[name], label: name })),
    ...steps.map((s) => ({
      name: s.kind === "package" ? appName(s.name) : s.name.replace(/^[^:]+:/, ""),
      detail: s.kind === "package" ? undefined : s.detail.replaceAll(", ", "、"),
      label: stepLabel(s),
    })),
  ];
  const view = createProgressView(rows, screen, { failedText });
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
      view.update(current, fraction >= 1 ? "正在安装" : `已下载 ${Math.floor(fraction * 100)}%`);
    },
    note: (text) => view.note({ text, warn: true }),
    end(error) {
      view.note(undefined);
      if (current !== undefined) view.end(current, error !== undefined);
      current = undefined;
    },
    putBack() {
      view.note(undefined);
      if (current !== undefined) {
        view.reset(current);
        waiting.add(current);
      }
      current = undefined;
    },
    finish: view.finish,
  };
}
