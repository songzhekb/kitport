// 终端里可以重画的区域和按键读取。只在真正的终端里用；输出到文件、CI 等情况没有 Screen，改用纯文字。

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
  /** 逐个读按键，直到 onKey 返回结果。名称见 parseKeys；输入被关闭时收到 "close" */
  readKeys<T>(onKey: (key: string) => T | undefined): Promise<T>;
}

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

/** 按显示宽度折行，用于不能截断的说明 */
export function wrapText(text: string, width: number): string[] {
  const lines = [""];
  for (const ch of text) {
    if (Bun.stringWidth(lines.at(-1)! + ch, { ambiguousIsNarrow: false }) > width) {
      lines.push("");
      // 折行处的空格不留到下一行开头
      if (ch === " ") continue;
    }
    if (ch === " " && lines.length > 1 && lines.at(-1) === "") continue;
    lines[lines.length - 1] += ch;
  }
  return lines;
}

/** 提到的命令，如 kp apply owner/repo */
const COMMAND = /(?<![\w-])(?:kp (?:init|sync|apply|check|update|reset|help)|gh auth login)(?: [\w.:/\\"@-]+)*/g;

/** 一行文字上色：行首标记用对应的颜色，次要信息用灰色，要运行的命令用强调色 */
export function paintLine(line: string): string {
  const secondary = line.match(/^(?:改动前的设置(备份)在 |(预览，不会改动本机。)?(清单)：)(.*)$/);
  if (secondary) return gray(`${secondary[2] ?? ""}${secondary[1] ?? secondary[3]}  ${secondary[4]}`);
  return line
    .replace(COMMAND, (c) => accent(c))
    .replace(/https:\/\/[\w./-]+/g, (url) => accent(url))
    .replace(/^✓/, green("✓"))
    .replace(/^✗/, red("✗"))
    // ⚠ 在很多终端里会变成彩色表情，还占两格
    .replace(/^⚠/, yellow("!"));
}

/** 终端里的结果文字：和勾选、进度画面一样缩进两格 */
export function paint(text: string): string {
  return text
    .split("\n")
    .map((l) => (l === "" ? "" : `  ${paintLine(l)}`))
    .join("\n");
}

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

  return {
    columns,
    rows: () => stdout.rows || 24,
    draw(lines) {
      const next = lines.map((l) => fitLine(noColor ? stripColor(l) : l, columns() - 1));
      // 一次写完，不会闪
      stdout.write(`${begin()}${home()}${next.map((l) => `${l}\x1b[K`).join("\n")}\x1b[J`);
      drawn = next;
    },
    clear() {
      if (live) stdout.write(`${home()}\x1b[J`);
      end();
    },
    done() {
      if (live) stdout.write("\n");
      end();
    },
    print: (lines) => void stdout.write(`${lines.map((l) => (noColor ? stripColor(l) : l)).join("\n")}\n`),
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
