// 终端里可以重画的区域和按键读取。只在真正的终端里用；输出到文件、CI 等情况没有 Screen，改用纯文字。
import { wrapText } from "./wrap.ts";

export interface Screen {
  columns(): number;
  rows(): number;
  /** 画出这几行，替换上次画的 */
  draw(lines: string[]): void;
  /** 擦掉画的内容 */
  clear(): void;
  /** 保留画的内容，之后的输出接在下面 */
  done(): void;
  /** 输出已经排好版的文字，之后不再重画 */
  print(lines: string[]): void;
  /** 开始新的一段：前面有文字时空一行，不重复空。first：新的命令从头开始 */
  section(first?: boolean): void;
  /** 新的一步，之后的输出都挂在竖线下面 */
  step(title: string, detail?: string): void;
  /** 最后的结果，竖线到这里为止 */
  end(title: string, detail?: string, tone?: Tone): void;
  /** 给提问用：按现在的位置加上竖线或缩进 */
  indent(text: string): string;
  /** 别处输出了文字，下一段开始时要画线 */
  wrote(): void;
  /** 逐个读按键，直到 onKey 返回结果。名称见 parseKeys；输入被关闭时收到 "close" */
  readKeys<T>(onKey: (key: string) => T | undefined): Promise<T>;
}

/** 同一段文字在终端画面里的样子；输出到文件时仍然用原来的文字 */
export interface Look {
  /** 新的一步 */
  step?: string;
  /** 最后的结果 */
  end?: string;
  detail?: string;
  tone?: Tone;
  /** 标题下面的内容；没有标题时换掉原来的文字 */
  lines?: string[];
}

/** 结果的颜色：完成、有要留意的、什么都没做 */
export type Tone = "ok" | "warn" | "idle";

const sgr = (open: number | string, close: number) => (text: string) => (text ? `\x1b[${open}m${text}\x1b[${close}m` : "");
export const bold = sgr(1, 22);
export const gray = sgr(90, 39);

/** 能不能显示任意颜色：Windows 10 起自带的终端都支持；其他系统看终端自己的声明 */
export function supportsTrueColor(platform: string, colorTerm: string | undefined): boolean {
  return platform === "win32" || /^(truecolor|24bit)$/i.test(colorTerm ?? "");
}

const trueColor = supportsTrueColor(process.platform, process.env.COLORTERM);
/** 低饱和度的颜色；终端不支持时用最接近的普通颜色 */
const tone = (rgb: string, fallback: number) => sgr(trueColor ? `38;2;${rgb}` : fallback, 39);
/** 强调色：雾蓝 #7AA2D6 */
export const accent = tone("122;162;214", 36);
/** 成功 #8FB996 */
export const green = tone("143;185;150", 32);
/** 失败 #D08787 */
export const red = tone("208;135;135", 31);
/** 提醒 #D6B97A */
export const yellow = tone("214;185;122", 33);

/** 按显示宽度补齐（中文占两格） */
export function padTo(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - Bun.stringWidth(text)));
}

/** 截到不会换行的长度，保留颜色。● █ 等在部分终端里占两格，按两格算 */
export function fitLine(line: string, width: number): string {
  const measure = (s: string) => Bun.stringWidth(s, { ambiguousIsNarrow: false });
  if (measure(line) <= width) return line;
  let used = 0;
  let out = "";
  for (const [part] of line.matchAll(/\x1b\[[0-9;]*m|[\s\S]/gu)) {
    if (!part.startsWith("\x1b")) {
      used += measure(part);
      // 省略号自己最多占两格
      if (used > width - 2) return `${out}…\x1b[0m`;
    }
    out += part;
  }
  return out;
}

/** 提到的命令，如 kp apply owner/repo */
const COMMAND = /(?<![\w-])(?:kp (?:init|sync|apply|check|update|uninstall|reset|help)|gh auth login)(?: [\w.:/\\"@-]+)*/g;

/** 一行文字上色：行首标记用对应的颜色，次要信息用灰色，要运行的命令用强调色 */
export function paintLine(line: string): string {
  const secondary = line.match(/^(?:改动前的 (PATH 备份)在 |(预览，不会改动本机。)?(清单)：)(.*)$/);
  if (secondary) return gray(`${secondary[2] ?? ""}${secondary[1] ?? secondary[3]}  ${secondary[4]}`);
  return line
    .replace(COMMAND, (c) => accent(c))
    .replace(/https:\/\/[\w./-]+/g, (url) => accent(url))
    .replace(/^✓/, green("✓"))
    .replace(/^✗/, red("✗"))
    // ⚠ 在很多终端里会变成彩色表情，还占两格
    .replace(/^[⚠!]/, yellow("!"));
}

/** 太宽时一行太长，不好读 */
const MAX_TEXT = 76;

/** 终端里的结果文字：和勾选、进度画面一样缩进两格；太长的按词和标点折行，圆点后面的几行对齐 */
export function paint(text: string, columns = Infinity): string {
  const width = Math.max(20, Math.min(MAX_TEXT, columns - 4));
  return text
    .split("\n")
    .flatMap((line) => {
      if (line === "") return [""];
      const [, lead = "", rest = ""] = /^( *(?:[•✓✗⚠] )?)(.*)$/.exec(line)!;
      const indent = " ".repeat(Bun.stringWidth(lead));
      // 先折行再上色；命令和网址不会被拆开
      return wrapText(rest, width - indent.length).map((l, i) => `  ${paintLine(`${i === 0 ? lead : indent}${l}`)}`);
    })
    .join("\n");
}

/** 每一步前面的符号 */
const MARK = "•";

const RAIL = gray("│");
/** 说明的列表用短横线，和步骤的符号分开 */
const dashed = (line: string) => line.replace(/^(\s*(?:\x1b\[[\d;]*m)*)• /, "$1- ");
/** 挂在竖线下面。画面里的行本来就缩进两格，光标 ❯ 和它的位置要留着 */
function railed(line: string): string {
  const plain = stripColor(line);
  if (plain.trim() === "") return RAIL;
  return `${RAIL} ${/^(❯| {2}[●○] )/.test(plain) || !line.startsWith("  ") ? line : line.slice(2)}`;
}
/** 勾选、单选等一整页：第一行是标题，最后一行是按键说明 */
const isPage = (lines: string[]) => lines.length > 1 && lines[0]!.startsWith("  \x1b[1m");
const pageLines = (lines: string[]) => lines.map((l, i) => (i === 0 ? `${accent(MARK)} ${l.slice(2)}` : i === lines.length - 1 && /回车|yes/.test(stripColor(l)) ? railed(l).replace("│", "╰") : railed(dashed(l))));

export const stripColor = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

/** 行数超过高度时只显示 focus 附近的部分 */
export function windowAround<T>(lines: T[], focus: number, height: number): T[] {
  const size = Math.max(1, height);
  const start = Math.max(0, Math.min(focus - Math.floor(size / 2), lines.length - size));
  return lines.slice(start, start + size);
}

const KEYS: Record<string, string> = {
  "\x1b[A": "up",
  "\x1bOA": "up",
  "\x1b[B": "down",
  "\x1bOB": "down",
  "\x1b": "escape",
  "\x03": "ctrl-c",
  "\r": "enter",
  "\n": "enter",
  " ": "space",
  "\x7f": "backspace",
  "\b": "backspace",
};

/** 一段输入里可能有好几个按键；不认识的功能键忽略，普通字符原样返回 */
export function parseKeys(chunk: string): string[] {
  return [...chunk.matchAll(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1bO[A-Z]|\r\n|[\s\S]/gu)].flatMap(([raw]) => {
    const key = KEYS[raw === "\r\n" ? "\r" : raw];
    if (key) return [key];
    return /^[^\x00-\x1f\x7f]$/u.test(raw) ? [raw] : [];
  });
}

const SHOW_CURSOR = "\x1b[?25h";
const HIDE_CURSOR = "\x1b[?25l";

export function createScreen(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream, noColor: boolean): Screen {
  let drawn: string[] = [];
  let live = false;
  /** 上次空行之后有没有输出过文字 */
  let written = false;
  /** 有没有步骤的竖线 */
  let open = false;
  /** 刚写完标题，下面还没有内容 */
  let bare = false;
  const columns = () => stdout.columns || 80;
  const restoreCursor = () => stdout.write(SHOW_CURSOR);
  const interrupted = () => {
    stdout.write("\n  已中断。重新运行同一条命令，会接着处理剩下的。\n");
    restoreCursor();
    process.exit(130);
  };
  const begin = () => {
    if (live) return "";
    live = true;
    // 中途按 Ctrl+C 或出错退出时也要恢复光标
    process.on("SIGINT", interrupted);
    process.on("exit", restoreCursor);
    return HIDE_CURSOR;
  };
  const end = () => {
    if (!live) return;
    live = false;
    drawn = [];
    process.off("SIGINT", interrupted);
    process.off("exit", restoreCursor);
    restoreCursor();
  };
  /** 回到上次画的第一行；窗口变窄后原来的一行可能折成几行 */
  const home = () => {
    const height = drawn.reduce((n, l) => n + Math.max(1, Math.ceil(Bun.stringWidth(l) / columns())), 0);
    return height > 1 ? `\r\x1b[${height - 1}A` : "\r";
  };

  const place = (line: string) => (open ? railed(dashed(line)) : dashed(line));
  const write = (lines: string[]) => stdout.write(`${lines.map((l) => (noColor ? stripColor(l) : l)).join("\n")}\n`);
  const print = (lines: string[]) => {
    write(lines.map(place));
    [written, bare] = [true, false];
  };
  const section = (first = false) => {
    if (first) [open, bare] = [false, false];
    // 画面还在重画时不能插进去
    if (live) return;
    if (written && !first) write([open ? RAIL : ""]);
    written = false;
  };
  /** 下一步或一整页之前：上一个标题下面没有内容时，也留一格竖线 */
  const gap = () => {
    if (bare) write([RAIL]);
    bare = false;
  };
  /** 步骤的标题。标题下面紧跟内容，不空行 */
  const head = (color: (text: string) => string, title: string, detail = "") => {
    section();
    gap();
    write([`${color(MARK)} ${bold(title)}${detail ? `   ${gray(detail)}` : ""}`]);
  };

  return {
    columns,
    rows: () => stdout.rows || 24,
    draw(lines) {
      if (!live && isPage(lines)) gap();
      const next = (isPage(lines) ? pageLines(lines) : lines.map(place)).map((l) => fitLine(noColor ? stripColor(l) : l, columns() - 1));
      // 一次写完，不会闪
      stdout.write(`${begin()}${home()}${next.map((l) => `${l}\x1b[K`).join("\n")}\x1b[J`);
      drawn = next;
    },
    clear() {
      if (live) stdout.write(`${home()}\x1b[J`);
      end();
    },
    done() {
      if (live) {
        stdout.write("\n");
        [written, bare] = [true, false];
      }
      end();
    },
    print,
    section,
    step(title, detail) {
      head(accent, title, detail);
      [open, bare] = [true, true];
    },
    end(title, detail, tone = "ok") {
      head(tone === "ok" ? green : tone === "warn" ? yellow : gray, title, detail);
      open = false;
      written = true;
    },
    indent: (text) => (open ? text.split("\n").map(railed).join("\n") : text),
    wrote: () => void (written = true),
    readKeys(onKey) {
      return new Promise((resolve, reject) => {
        const finish = (settle: () => void) => {
          stdin.off("data", onData);
          stdin.off("end", onEnd);
          stdin.setRawMode(false);
          stdin.pause();
          settle();
        };
        const feed = (keys: string[]) => {
          try {
            for (const key of keys) {
              const result = onKey(key);
              if (result !== undefined) return finish(() => resolve(result));
            }
          } catch (e) {
            finish(() => reject(e));
          }
        };
        const onData = (chunk: Buffer | string) => feed(parseKeys(chunk.toString()));
        const onEnd = () => feed(["close"]);
        stdin.setRawMode(true);
        stdin.on("data", onData);
        stdin.on("end", onEnd);
        stdin.resume();
      });
    },
  };
}
