// kp reset 在终端里的两个画面：勾选要删除的内容、显示删除进度。
import type { ResetChoice, ResetItem } from "@kitport/core";
import { bold, gray, padTo, red, yellow, type Screen } from "./screen.ts";
import { columnWidth, createPickList, createProgressView, noteLines, type Note } from "./views.ts";

const isPathItem = (i: ResetItem) => i.record.kind === "shims" || i.record.kind === "path-order";
const isMise = (c: ResetChoice) => c.items.some((i) => i.record.kind === "mise");
const byMise = (c: ResetChoice) => c.items.some((i) => i.record.kind === "runtime" || i.record.kind === "tool");

/** 勾选要删除的内容，再输入 yes 确认；取消时返回 undefined。默认勾选 kitport 装的 */
export async function pickReset(choices: ResetChoice[], screen: Screen): Promise<ResetChoice[] | undefined> {
  const rows = choices.map((c) => ({ name: c.name, detail: c.detail, group: c.recorded ? "kitport 装的" : "其他已有的", choice: c }));
  const picked = new Set(rows.filter((r) => r.choice.recorded));
  const list = createPickList(screen, { title: "选择要删除的内容", rows, picked, enter: "下一步" });
  let confirming = false;
  let typed = "";
  let hint = "";

  const selected = () => rows.filter((r) => picked.has(r)).map((r) => r.choice);

  const drawConfirm = () => {
    const chosen = selected();
    const notes: Note[] = [];
    if (chosen.some((c) => c.items.some(isPathItem) && !c.items.every(isPathItem))) notes.push({ text: "同时恢复用户 PATH" });
    const orphans = choices.filter((c) => byMise(c) && !chosen.includes(c)).map((c) => c.name);
    if (chosen.some(isMise) && orphans.length > 0) notes.push({ text: `删除 mise 后，它装的 ${orphans.join("、")} 也不能用了`, warn: true });
    const header = [`  ${bold(`将删除 ${chosen.length} 项，不能撤销`)}`];
    const footer = [
      "",
      ...noteLines(notes, screen.columns()),
      ...(hint ? [`  ${yellow(hint)}`] : []),
      `  输入 yes 删除，no 返回：${typed}${gray("▏")}`,
    ];
    const height = Math.max(1, screen.rows() - header.length - footer.length - 1);
    // 确认页不能滚动，放不下时说明还有几项没显示
    const width = columnWidth(choices.map((c) => c.name));
    const lines = chosen.map((c) => `  ${red("-")} ${padTo(c.name, width)}${gray(c.detail ?? "")}`);
    const shown = lines.length > height ? [...lines.slice(0, height - 1), `  ${gray(`…共 ${lines.length} 项，返回可查看全部`)}`] : lines;
    screen.draw([...header, ...shown, ...footer].slice(-Math.max(1, screen.rows() - 1)));
  };

  const draw = () => (confirming ? drawConfirm() : list.draw());

  /** 返回 true 表示确认删除，false 表示取消 */
  const onKey = (key: string): boolean | undefined => {
    hint = "";
    if (!confirming) {
      const action = list.onKey(key);
      if (action === "cancel") return false;
      if (action === "next") [confirming, typed] = [true, ""];
    } else if (key === "ctrl-c" || key === "close") return false;
    else if (key === "escape") confirming = false;
    else if (key === "enter") {
      if (typed.toLowerCase() === "yes") return true;
      if (["no", "n"].includes(typed.toLowerCase())) confirming = false;
      else hint = "请输入 yes 或 no";
      typed = "";
    } else if (key === "backspace") typed = typed.slice(0, -1);
    else if (/^[a-z]$/i.test(key) && typed.length < 10) typed += key;
    draw();
    return undefined;
  };

  try {
    draw();
    return (await screen.readKeys(onKey)) ? selected() : undefined;
  } finally {
    screen.clear();
  }
}

export interface ResetProgressView {
  onStart: (item: ResetItem) => void;
  onEnd: (item: ResetItem, error?: string) => void;
  onNote: (text: string) => void;
  finish: () => void;
}

/** 一行可能包含几步（如 mise 和 PATH），全部做完才算完成 */
export function showResetProgress(choices: ResetChoice[], screen: Screen): ResetProgressView {
  const view = createProgressView(choices, screen, { showTime: true });
  const steps = choices.map((c) => ({ left: new Set(c.items), started: false, failed: false }));
  return {
    onStart(item) {
      const index = steps.findIndex((s) => s.left.has(item));
      const step = steps[index];
      if (!step) return;
      if (!step.started) view.begin(index, "正在删除");
      step.started = true;
      // gh 会自己提问和输出，把终端让给它
      if (item.record.kind === "login") view.pause();
    },
    onEnd(item, error) {
      const index = steps.findIndex((s) => s.left.delete(item));
      const step = steps[index];
      if (!step) return;
      view.note(undefined);
      if (error) step.failed = true;
      if (step.left.size === 0) view.end(index, step.failed);
      else view.resume();
    },
    onNote: (text) => view.note({ text, warn: true }),
    finish: view.finish,
  };
}
