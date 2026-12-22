// 各命令共用的画面：勾选列表、逐项进度、等待提示。
import { accent, bold, fitLine, gray, green, padTo, red, windowAround, wrapText, yellow, type Screen } from "./screen.ts";

export interface Note {
  text: string;
  warn?: boolean;
}

/** 头尾固定、中间跟着 focus 滚动；窗口太矮时先去掉头部，再去掉尾部靠前的说明，保证不超过窗口高度 */
export function fitPage(header: string[], body: string[], focus: number, footer: string[], rows: number): string[] {
  const room = Math.max(2, rows - 1);
  const minBody = Math.min(3, body.length);
  const head = header.length + footer.length + minBody > room ? [] : header;
  const foot = footer.slice(Math.max(0, footer.length - Math.max(1, room - head.length - minBody)));
  return [...head, ...windowAround(body, focus, room - head.length - foot.length), ...foot];
}

export function noteLines(notes: Note[], columns: number): string[] {
  return notes.flatMap((n) => wrapText(n.text.replace(/^⚠/, "!"), Math.max(10, columns - 4)).map((l) => `  ${(n.warn ? yellow : gray)(l)}`));
}

export interface PickRow {
  name: string;
  detail?: string;
  /** 和上一行不同时，先显示一行小标题 */
  group: string;
}

export interface PickListOptions<T extends PickRow> {
  title: string;
  subtitle?: string;
  rows: T[];
  picked: Set<T>;
  /** 回车做什么，如「下一步」 */
  enter: string;
  /** 根据当前勾选显示的说明 */
  notes?: () => Note[];
  /** 一个键直接改成某种勾选，如 s 只装开发工具 */
  shortcut?: { key: string; label: string; pick: (row: T) => boolean };
}

/** 勾选列表。onKey 返回 next（已勾选至少一项）或 cancel；其他按键在里面处理，由调用方重画 */
export function createPickList<T extends PickRow>(screen: Screen, options: PickListOptions<T>) {
  const { rows, picked, shortcut } = options;
  const width = columnWidth(rows.map((r) => r.name));
  let cursor = 0;
  let hint = "";
  return {
    draw(): void {
      const body: string[] = [];
      let focus = 0;
      for (const [i, row] of rows.entries()) {
        if (row.group !== rows[i - 1]?.group) body.push(...(i > 0 ? [""] : []), `  ${gray(row.group)}`);
        if (i === cursor) focus = body.length;
        const name = padTo(row.name, width);
        const detail = row.detail ?? "";
        // 名称用终端默认的文字颜色（深色、浅色背景都看得清），没选的整行灰色
        const text = picked.has(row) ? `${accent("●")} ${name}${gray(detail)}` : gray(`○ ${name}${detail}`);
        body.push(`${i === cursor ? accent("❯") : " "} ${text}`);
      }
      const notes = noteLines(options.notes?.() ?? [], screen.columns());
      const keys = ["↑↓ 移动", "空格 勾选", ...(shortcut ? [`${shortcut.key} ${shortcut.label}`] : []), `回车 ${options.enter}`, "Esc 取消"];
      const header = ["", `  ${bold(options.title)}`, ...(options.subtitle ? [`  ${gray(options.subtitle)}`] : []), ""];
      const footer = [
        ...(notes.length > 0 ? ["", ...notes] : []),
        "",
        `  ${hint ? yellow(hint) : `已选 ${picked.size} 项`}`,
        `  ${gray(keys.join("   "))}`,
      ];
      screen.draw(fitPage(header, body, focus, footer, screen.rows()));
    },
    onKey(key: string): "next" | "cancel" | undefined {
      hint = "";
      const row = rows[cursor]!;
      if (key === "escape" || key === "ctrl-c" || key === "close") return "cancel";
      if (key === "up") cursor = (cursor + rows.length - 1) % rows.length;
      else if (key === "down") cursor = (cursor + 1) % rows.length;
      else if (key === "space") picked.has(row) ? picked.delete(row) : picked.add(row);
      else if (shortcut && key.toLowerCase() === shortcut.key) {
        picked.clear();
        for (const r of rows.filter(shortcut.pick)) picked.add(r);
      } else if (key === "enter") {
        if (picked.size > 0) return "next";
        hint = "还没有勾选，按空格勾选";
      }
      return undefined;
    },
  };
}

export const columnWidth = (texts: string[]) => Math.max(0, ...texts.map((t) => Bun.stringWidth(t))) + 3;

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const MAX_BAR_WIDTH = 28;
const TICK_MS = 80;
const spinnerAt = (frame: number) => accent(SPINNER[frame % SPINNER.length]!);

function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

export interface ProgressRow {
  name: string;
  detail?: string;
}

export interface ProgressView {
  /** 开始第几项；text 是正在做什么 */
  begin(index: number, text: string): void;
  /** fraction：这一项完成的比例（只在有真实数据时传） */
  update(index: number, text: string, fraction?: number): void;
  end(index: number, failed: boolean): void;
  /** 进度条下面的一行说明；undefined 表示去掉 */
  note(note: Note | undefined): void;
  /** 擦掉画面，把终端让给别的程序 */
  pause(): void;
  resume(): void;
  /** 停止动画，留下每一项的结果 */
  finish(): void;
}

/** 每项一行，原地更新 */
export function createProgressView(list: ProgressRow[], screen: Screen, options: { showTime?: boolean } = {}): ProgressView {
  type State = { status: "waiting" | "active" | "done" | "failed"; text: string; fraction: number; startedAt: number; seconds: number };
  const states = list.map((): State => ({ status: "waiting", text: "", fraction: 0, startedAt: 0, seconds: 0 }));
  const nameCol = columnWidth(list.map((r) => r.name));
  let frame = 0;
  let bar = 0;
  let note: Note | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const render = (final: boolean) => {
    // 窗口窄时缩短说明，保证右边的状态看得到
    const detailCol = Math.max(0, Math.min(columnWidth(list.map((r) => r.detail ?? "")), screen.columns() - nameCol - 21));
    const lines = list.map((row, i) => {
      const s = states[i]!;
      const name = padTo(row.name, nameCol);
      const detail = detailCol > 4 ? gray(padTo(fitLine(row.detail ?? "", detailCol - 1), detailCol)) : "";
      switch (s.status) {
        case "done":
          return `  ${green("✓")} ${name}${detail}${options.showTime ? gray(formatSeconds(s.seconds)) : ""}`;
        case "failed":
          return `  ${red("✗")} ${name}${detail}${red("没有成功")}`;
        case "active":
          return `  ${final ? red("✗") : spinnerAt(frame)} ${name}${detail}${final ? red("没有完成") : accent(s.text)}`;
        default:
          return `  ${gray(`· ${name}`)}${detail}${final ? gray("没有执行") : ""}`;
      }
    });
    if (final) return screen.draw(["", ...lines, ""]);
    const finished = states.filter((s) => s.status === "done" || s.status === "failed").length;
    const partial = states.reduce((n, s) => n + (s.status === "active" ? s.fraction : 0), 0);
    // 进度条平滑地移到新位置；bar 是 0～1 的比例，只增不减
    const target = Math.max(bar, (finished + partial) / list.length);
    bar = target - bar < 0.02 ? target : bar + (target - bar) * 0.3;
    // █ 在部分终端里占两格，按两格留位置
    const width = Math.max(4, Math.min(MAX_BAR_WIDTH, Math.floor((screen.columns() - 14) / 2)));
    const filled = Math.round(bar * width);
    const active = states.findIndex((s) => s.status === "active");
    const focus = active >= 0 ? active : Math.max(0, states.findIndex((s) => s.status === "waiting"));
    const footer = [
      "",
      `  ${accent("█".repeat(filled))}${gray("░".repeat(width - filled))}  ${finished}/${list.length}`,
      ...(note ? noteLines([note], screen.columns()) : []),
    ];
    screen.draw(fitPage([""], lines, focus, footer, screen.rows()));
  };
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
  };
  const start = () => {
    timer ??= setInterval(() => {
      frame++;
      render(false);
    }, TICK_MS);
    render(false);
  };

  return {
    begin(index, text) {
      Object.assign(states[index]!, { status: "active", text, startedAt: Date.now() });
      start();
    },
    update(index, text, fraction) {
      // 下载时数据来得很密，等下一次定时重画就行
      Object.assign(states[index]!, { text }, fraction === undefined ? {} : { fraction });
    },
    end(index, failed) {
      const s = states[index]!;
      Object.assign(s, { status: failed ? "failed" : "done", seconds: (Date.now() - s.startedAt) / 1000 });
      start();
    },
    note(next) {
      note = next;
    },
    pause() {
      stop();
      screen.clear();
    },
    resume: start,
    finish() {
      stop();
      // 屏幕放不下时照样全部输出：之后不再重画
      screen.clear();
      render(true);
      screen.done();
    },
  };
}

/** 一行等待提示，做完后擦掉 */
export function startSpinner(screen: Screen, text: string): { set: (text: string) => void; stop: () => void } {
  let frame = 0;
  const render = () => screen.draw([`${spinnerAt(frame)} ${gray(text)}`]);
  render();
  const timer = setInterval(() => {
    frame++;
    render();
  }, TICK_MS);
  return {
    set(next) {
      text = next;
      render();
    },
    stop() {
      clearInterval(timer);
      screen.clear();
    },
  };
}
