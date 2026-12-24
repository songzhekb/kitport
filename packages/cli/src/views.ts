// 各命令共用的画面：勾选列表、逐项进度、等待提示。
// 空行只用来隔开列表、成块的说明和下面的操作提示，不连续空两行。
import { accent, bold, fitLine, gray, green, padTo, red, windowAround, yellow, type Screen } from "./screen.ts";
import { wrapText } from "./wrap.ts";

export interface Note {
  text: string;
  warn?: boolean;
  /** 写成「名称  内容」，和其他说明分开；这时不用 text */
  label?: string;
  value?: string;
}

/** 头尾固定、中间跟着 focus 滚动；窗口太矮时先去掉头部，再去掉尾部靠前的说明，保证不超过窗口高度。title：focus 所在组的标题，滚动后看不到时放在第一行 */
export function fitPage(header: string[], body: string[], focus: number, footer: string[], rows: number, title?: string): string[] {
  const room = Math.max(2, rows - 1);
  const minBody = Math.min(3, body.length);
  const head = header.length + footer.length + minBody > room ? [] : header;
  const foot = footer.slice(Math.max(0, footer.length - Math.max(1, room - head.length - minBody)));
  const shown = windowAround(body, focus, room - head.length - foot.length);
  if (title !== undefined && shown.length > 1 && !shown.includes(title)) shown[0] = title;
  return [...head, ...shown, ...foot];
}

export function noteLines(notes: Note[], columns: number): string[] {
  const facts = notes.filter((n) => n.label !== undefined);
  const others = notes.filter((n) => n.label === undefined);
  const width = columnWidth(facts.map((n) => n.label!));
  const lines = facts.flatMap(({ label, value = "" }) => wrapText(value, Math.max(10, columns - 4 - width)).map((l, i) => `  ${gray(padTo(i === 0 ? label! : "", width))}${l}`));
  if (lines.length > 0 && others.length > 0) lines.push("");
  // 有几条时用圆点分开；要留意的用 !
  const many = others.length > 1;
  const rest = others.flatMap(({ text, warn }) => {
    const lead = text.startsWith("⚠") || (warn && many) ? "! " : many ? "• " : "";
    return wrapText(text.replace(/^⚠ ?/, ""), Math.max(10, Math.min(76, columns - 4) - lead.length)).map((l, i) => `  ${(warn ? yellow : gray)(`${i === 0 ? lead : " ".repeat(lead.length)}${l}`)}`);
  });
  // 这几行内容较多，和下面的「已选 N 项」隔开
  return [...lines, ...rest, ...(facts.length > 0 ? [""] : [])];
}

export interface PickRow {
  name: string;
  detail?: string;
  /** 和上一行不同时，先显示一行小标题；都不写时没有标题 */
  group?: string;
}

export interface PickListOptions<T extends PickRow> {
  title: string;
  subtitle?: string;
  rows: T[];
  picked: Set<T>;
  /** 回车做什么，如「下一步」；随勾选变化时写成函数 */
  enter: string | (() => string);
  /** q 做什么，默认「取消」 */
  quit?: string;
  /** 根据当前勾选显示的说明 */
  notes?: () => Note[];
  /** 列表可能很长：可以搜索（/）和全选（a），也可以一项都不选 */
  long?: boolean;
  /** long 时能不能搜索，默认能 */
  search?: boolean;
  /** 可以一项都不选 */
  allowEmpty?: boolean;
  /** 默认不显示的行，按 h 显示后也可以勾选；勾选过的一直显示 */
  more?: T[];
  /** 按空格切换某一行之后：可以接着改 picked，如二选一、跟着软件一起取消 */
  onToggle?: (row: T) => void;
  /** 按 a 时怎么改 picked；shown 是现在看得到的行。不写时全部勾选，已经全勾时全部取消 */
  onToggleAll?: (shown: T[]) => void;
  /** 全部行（包括 more）的顺序，more 可以排在自己的组里；这时滚动后仍显示当前组的标题。不写时 more 在最后 */
  order?: T[];
  /** 操作提示一行放不下时，回车和 q 另起一行，不会被截掉 */
  wrapKeys?: boolean;
}

/** 勾选列表。onKey 返回 next（已勾选至少一项，long 时可以不选）或 cancel；其他按键在里面处理，由调用方重画 */
export function createPickList<T extends PickRow>(screen: Screen, options: PickListOptions<T>) {
  const { picked, more = [], order } = options;
  const rows = order ?? [...options.rows, ...more];
  const search = options.long && options.search !== false;
  const width = columnWidth(rows.map((r) => r.name));
  let cursor = 0;
  let hint = "";
  let query = "";
  let typing = false;
  let showMore = false;
  const visible = () => rows.filter((r) => (showMore || !more.includes(r) || picked.has(r)) && `${r.name} ${r.detail ?? ""}`.toLowerCase().includes(query.toLowerCase()));
  /** more 排在中间时，前面的行出现或消失后，光标还在原来那一行 */
  const stay = (row: T | undefined) => {
    if (!order) return;
    const next = visible();
    const index = row ? next.indexOf(row) : -1;
    cursor = index >= 0 ? index : Math.min(cursor, Math.max(0, next.length - 1));
  };
  return {
    draw(): void {
      screen.section();
      const body: string[] = [];
      let focus = 0;
      const shown = visible();
      // 窗口够高时，组和组之间空一行
      const groups = shown.filter((r, i) => r.group !== undefined && r.group !== shown[i - 1]?.group).length;
      const notes = noteLines(options.notes?.() ?? [], screen.columns());
      const roomy = groups > 0 && shown.length + groups * 2 + notes.length + 6 < screen.rows();
      for (const [i, row] of shown.entries()) {
        if (row.group !== undefined && row.group !== shown[i - 1]?.group) {
          if (roomy) body.push("");
          body.push(`  ${accent(row.group)}`);
        }
        if (i === cursor) focus = body.length;
        const name = padTo(row.name, width);
        const detail = row.detail ?? "";
        // 名称用终端默认的文字颜色（深色、浅色背景都看得清），没选的整行灰色
        const text = picked.has(row) ? `${accent("●")} ${name}${gray(detail)}` : gray(`○ ${name}${detail}`);
        body.push(`${i === cursor ? accent("❯") : " "} ${text}`);
      }
      if (shown.length === 0) body.push(`  ${gray("没有找到")}`);
      const keys = typing
        ? ["输入文字筛选", "回车 确定", "Esc 清除"]
        : [
            "↑↓ 移动",
            "空格 勾选",
            ...(options.long ? ["a 全选"] : []),
            ...(search ? ["/ 搜索"] : []),
            ...(more.length > 0 ? [showMore ? "h 收起" : `h 显示隐藏的 ${more.length} 项`] : []),
            `回车 ${typeof options.enter === "string" ? options.enter : options.enter()}`,
            `q ${options.quit ?? "取消"}`,
          ];
      const tooWide = Bun.stringWidth(`  ${keys.join("   ")}`, { ambiguousIsNarrow: false }) > screen.columns() - 1;
      const keyRows = options.wrapKeys && tooWide ? [keys.slice(0, -2), keys.slice(-2)] : [keys];
      const header = [`  ${bold(options.title)}${options.subtitle ? `   ${gray(options.subtitle)}` : ""}`];
      const footer = [
        "",
        ...notes,
        ...(typing || query ? [`  搜索：${query}${typing ? gray("▏") : ""}`] : []),
        `  ${hint ? yellow(hint) : `已选 ${picked.size} 项`}`,
        ...keyRows.map((k) => `  ${gray(k.join("   "))}`),
      ];
      const group = order && shown[cursor]?.group;
      screen.draw(fitPage(header, body, focus, footer, screen.rows(), group === undefined ? undefined : `  ${accent(group)}`));
    },
    onKey(key: string): "next" | "cancel" | undefined {
      hint = "";
      if (typing && key !== "ctrl-c" && key !== "close" && key !== "up" && key !== "down") {
        if (key === "enter") {
          typing = false;
          return undefined;
        }
        if (key === "escape") [typing, query] = [false, ""];
        else if (key === "backspace") query = [...query].slice(0, -1).join("");
        else query += key === "space" ? " " : key;
        cursor = 0;
        return undefined;
      }
      const shown = visible();
      const row = shown[cursor];
      if (query && key === "escape") {
        [query, cursor] = ["", 0];
        return undefined;
      }
      // Esc 也能取消，只是不提示
      if (key.toLowerCase() === "q" || key === "escape" || key === "ctrl-c" || key === "close") return "cancel";
      if (key === "up") cursor = Math.max(0, (cursor + shown.length - 1) % Math.max(1, shown.length));
      else if (key === "down") cursor = (cursor + 1) % Math.max(1, shown.length);
      else if (key === "space" && row) {
        picked.has(row) ? picked.delete(row) : picked.add(row);
        options.onToggle?.(row);
        stay(row);
      }
      else if (search && key === "/") [typing, query, cursor] = [true, "", 0];
      else if (options.long && key === "a") {
        const all = shown.every((r) => picked.has(r));
        if (options.onToggleAll) options.onToggleAll(shown);
        else for (const r of shown) all ? picked.delete(r) : picked.add(r);
        stay(row);
      } else if (more.length > 0 && key === "h") {
        showMore = !showMore;
        // 显示时跳到这一组，收起时光标不超出列表
        const next = visible();
        if (showMore) cursor = Math.max(0, next.findIndex((r) => (order ? !shown.includes(r) : more.includes(r))));
        else if (order) stay(row);
        else cursor = Math.min(cursor, Math.max(0, next.length - 1));
      }
      else if (key === "enter") {
        if (picked.size > 0 || options.long || options.allowEmpty) return "next";
        hint = "还没有勾选，按空格勾选";
      }
      return undefined;
    },
  };
}

export interface ChoiceRow {
  name: string;
  detail?: string;
}

export interface ChoiceOptions<T extends ChoiceRow> {
  title: string;
  rows: T[];
  /** 一开始选中哪一行 */
  selected: T;
  /** 回车做什么，如「保存」 */
  enter: (row: T) => string;
  /** 根据当前选中的行显示的说明 */
  notes?: (row: T) => Note[];
}

/** 单选列表：光标移到哪就选中哪。取消时返回 undefined */
export async function pickOne<T extends ChoiceRow>(screen: Screen, { title, rows, selected, enter, notes }: ChoiceOptions<T>): Promise<T | undefined> {
  // 都没有补充说明时不用对齐
  const width = rows.some((r) => r.detail) ? columnWidth(rows.map((r) => r.name)) : 0;
  let cursor = Math.max(0, rows.indexOf(selected));
  const draw = () => {
    const row = rows[cursor]!;
    const body = rows.map((r) => {
      const name = padTo(r.name, width);
      return r === row ? `${accent("❯ ●")} ${name}${gray(r.detail ?? "")}` : `  ${gray(`○ ${name}${r.detail ?? ""}`)}`;
    });
    const lines = noteLines(notes?.(row) ?? [], screen.columns());
    screen.draw(fitPage([`  ${bold(title)}`], body, cursor, ["", ...lines, `  ${gray(["↑↓ 选择", `回车 ${enter(row)}`, "q 取消"].join("   "))}`], screen.rows()));
  };
  try {
    screen.section();
    draw();
    const action = await screen.readKeys<"next" | "cancel">((key) => {
      if (key === "enter") return "next";
      if (key.toLowerCase() === "q" || key === "escape" || key === "ctrl-c" || key === "close") return "cancel";
      if (key === "up") cursor = (cursor + rows.length - 1) % rows.length;
      else if (key === "down") cursor = (cursor + 1) % rows.length;
      draw();
      return undefined;
    });
    return action === "next" ? rows[cursor] : undefined;
  } finally {
    screen.clear();
  }
}

export const columnWidth = (texts: string[]) => Math.max(0, ...texts.map((t) => Bun.stringWidth(t))) + 3;

const SPINNER = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"];
/** 查找和读取有自己的动画，其他都用 SPINNER。帧来自 CLI kit（github.com/benjilx/cli-kit，MIT，见 THIRD_PARTY.md） */
const MOTIONS: [text: RegExp, ms: number, frames: string[]][] = [
  [/读取/, 200, ["▬╍╍╍", "╍▬╍╍", "╍╍▬╍", "╍╍╍▬", "╍╍╍╍"]],
  [/查找|查看|检查|扫描/, 100, ["●···", "·●··", "··●·", "···●", "···●", "··●·", "·●··", "●···"]],
];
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
  update(index: number, text: string): void;
  end(index: number, failed: boolean): void;
  /** 放回等待 */
  reset(index: number): void;
  /** 列表下面的一行说明；undefined 表示去掉 */
  note(note: Note | undefined): void;
  /** 擦掉画面，把终端让给别的程序 */
  pause(): void;
  resume(): void;
  /** 停止动画，留下每一项的结果 */
  finish(): void;
}

/** 每项一行，原地更新 */
export function createProgressView(list: ProgressRow[], screen: Screen, options: { showTime?: boolean; failedText?: string } = {}): ProgressView {
  type State = { status: "waiting" | "active" | "done" | "failed"; text: string; startedAt: number; seconds: number };
  const states = list.map((): State => ({ status: "waiting", text: "", startedAt: 0, seconds: 0 }));
  const nameCol = columnWidth(list.map((r) => r.name));
  let frame = 0;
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
          return `  ${red("✗")} ${name}${detail}${red(options.failedText ?? "没有成功")}`;
        case "active":
          return `  ${final ? red("✗") : spinnerAt(frame)} ${name}${detail}${final ? red("没有完成") : accent(s.text)}`;
        default:
          return `  ${gray(`· ${name}`)}${detail}${final ? gray("没有执行") : ""}`;
      }
    });
    if (final) return screen.draw(lines);
    const active = states.findIndex((s) => s.status === "active");
    const focus = active >= 0 ? active : Math.max(0, states.findIndex((s) => s.status === "waiting"));
    const notes = note ? ["", ...noteLines([note], screen.columns())] : [];
    // 每一行已经写明状态；只有放不下、要滚动时才需要另外说明完成了几项
    const finished = states.filter((s) => s.status === "done" || s.status === "failed").length;
    const scrolls = lines.length + notes.length > screen.rows() - 1;
    const footer = [...(scrolls ? ["", `  ${gray(`已完成 ${finished}/${list.length}`)}`] : []), ...notes];
    screen.draw(fitPage([], lines, focus, footer, screen.rows()));
  };
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
  };
  const start = () => {
    if (!timer) screen.section();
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
    update(index, text) {
      // 下载时数据来得很密，等下一次定时重画就行
      states[index]!.text = text;
    },
    end(index, failed) {
      const s = states[index]!;
      Object.assign(s, { status: failed ? "failed" : "done", seconds: (Date.now() - s.startedAt) / 1000 });
      start();
    },
    reset(index) {
      Object.assign(states[index]!, { status: "waiting", text: "" });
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
      screen.section();
    },
  };
}

/** 一行等待提示，做完后擦掉 */
export function startSpinner(screen: Screen, text: string): { set: (text: string) => void; stop: () => void } {
  let frame = 0;
  const render = () => {
    const [, ms, frames] = MOTIONS.find(([pattern]) => pattern.test(text)) ?? [undefined, TICK_MS, SPINNER];
    screen.draw([`  ${accent(frames[Math.floor((frame * TICK_MS) / ms) % frames.length]!)}  ${gray(text)}`]);
  };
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
