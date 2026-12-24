// 命令行的输入输出：提问、确认、单选、等待提示。各个命令共用。
import { createInterface } from "node:readline/promises";
import { createScreen, paint, stripColor, type Look, type Screen } from "./screen.ts";
import { pickOne, startSpinner, type ChoiceRow } from "./views.ts";

export interface CliIO {
  /** look：在终端画面里换成这个样子 */
  out: (text: string, look?: Look) => void;
  err: (text: string) => void;
  /** 向用户提问并返回输入的文字；未提供时从标准输入读取 */
  ask?: (prompt: string) => Promise<string>;
  /** 能否向用户提问；未提供时视为可以（测试里注入 ask 即可） */
  isInteractive?: () => boolean;
  /** 在同一行更新的状态（如已用时间）；undefined 表示清除。未提供时不显示 */
  status?: (text: string | undefined) => void;
  /** 可以重画的画面（勾选、进度动画）；未提供时用纯文字 */
  screen?: Screen;
}

export async function defaultAsk(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
}

/** 终端里缩进、上色；输出到文件时保持纯文字 */
function styled(stream: NodeJS.WriteStream, text: string): string {
  if (!stream.isTTY || process.env.TERM === "dumb") return text;
  return process.env.NO_COLOR ? stripColor(paint(text, stream.columns)) : paint(text, stream.columns);
}

export const defaultIO: CliIO = {
  out: (text, look) => {
    const { screen } = defaultIO;
    if (!screen) return console.log(styled(process.stdout, text));
    if (look?.step !== undefined) screen.step(look.step, look.detail);
    if (look?.end !== undefined) screen.end(look.end, look.detail, look.tone);
    const lines = look ? (look.lines ?? (look.step === undefined && look.end === undefined ? [text] : [])) : [text];
    if (lines.length > 0) screen.print(paint(lines.join("\n"), screen.columns() - 2).split("\n"));
  },
  err: (text) => {
    const { screen } = defaultIO;
    if (screen && process.stderr.isTTY) return screen.print(paint(text, screen.columns() - 2).split("\n"));
    console.error(styled(process.stderr, text));
    screen?.wrote();
  },
  ask: (prompt) => {
    const text = styled(process.stdout, prompt);
    return defaultAsk(defaultIO.screen?.indent(text) ?? text);
  },
  isInteractive: () => process.stdin.isTTY === true,
  // 只在终端里显示；输出到文件时会留下一堆控制符
  status: process.stderr.isTTY ? (text) => process.stderr.write(`\r\x1b[2K${text ?? ""}`) : undefined,
  screen:
    process.stdout.isTTY && process.env.TERM !== "dumb"
      ? createScreen(process.stdin, process.stdout, Boolean(process.env.NO_COLOR))
      : undefined,
};

/** 把地址放进提示的命令里：含空格等特殊字符时加引号，用户才能直接复制运行 */
export function quoteArg(arg: string): string {
  return /[\s&|;<>()$`'"]/.test(arg) ? `"${arg}"` : arg;
}

/** 能不能向用户提问；不能时说明要加 --yes（不静默取消后返回 0，调用方会以为已经准备好了） */
export function canAsk(command: string, io: CliIO): boolean {
  if (!io.isInteractive || io.isInteractive()) return true;
  io.err(`当前不是交互终端，无法确认上面的改动。确认无误后请加 --yes 重新运行：\n${command} --yes`);
  return false;
}

/** 看不懂回答时重新问，最多 3 次；仍看不懂就当作取消 */
export async function askUntilValid<T>(prompt: string, parse: (answer: string) => T | undefined, io: CliIO): Promise<T | undefined> {
  for (let i = 0; i < 3; i++) {
    const answer = await (io.ask ?? defaultAsk)(prompt);
    const parsed = parse(answer);
    if (parsed !== undefined) return parsed;
    io.err(`没看懂「${answer.trim()}」。`);
  }
  return undefined;
}

export const SCANNING = "正在扫描本机…";
export const CANCELLED = "已取消，本机没有改动。";
export const cancelledLook = (text: string): Look => ({ end: "已取消", tone: "idle", detail: text.replace(/^已取消，|。$/g, "") });

/** fallback：直接回车时的回答 */
export async function confirm(prompt: string, io: CliIO, fallback = true): Promise<boolean> {
  const parse = (a: string) => (a.trim() === "" ? fallback : /^(y|yes)$/i.test(a.trim()) ? true : /^(n|no)$/i.test(a.trim()) ? false : undefined);
  return (await askUntilValid(prompt, parse, io)) ?? false;
}

/** 和 confirm 一样，另外可以输入 s 换 GitHub 账号；canDelete 时还可以输入 d 选择要删除的 */
async function confirmOrSwitch(prompt: string, io: CliIO, fallback: boolean, canDelete = false): Promise<"yes" | "no" | "switch" | "delete"> {
  const parse = (a: string) => {
    const t = a.trim().toLowerCase();
    if (t === "") return fallback ? "yes" : "no";
    if (t === "d" && canDelete) return "delete";
    return t === "s" ? "switch" : /^(y|yes)$/.test(t) ? "yes" : /^(n|no)$/.test(t) ? "no" : undefined;
  };
  return (await askUntilValid(prompt, parse, io)) ?? "no";
}

/** 只能选一个的提问：有画面时用单选页，没有画面时输编号。取消时返回 undefined */
export async function chooseOne<T extends ChoiceRow>(title: string, rows: T[], selected: T, enter: string, io: CliIO): Promise<T | undefined> {
  if (io.screen) return pickOne(io.screen, { title, rows, selected, enter: () => enter });
  io.out([title, ...rows.map((r, i) => `${i + 1}. ${r.name}${r.detail ? `  ${r.detail}` : ""}`)].join("\n"));
  const answer = await askUntilValid(`输入编号，回车选 ${rows.indexOf(selected) + 1}，n 取消：`, (a) => {
    const text = a.trim().toLowerCase();
    if (text === "") return selected;
    return text === "n" ? "cancel" as const : /^\d+$/.test(text) ? rows[Number(text) - 1] : undefined;
  }, io);
  return answer === "cancel" ? undefined : answer;
}

/** 运行较慢的检查时说明在做什么；能在同一行更新时，做完就清掉 */
export async function withBusy<T>(io: CliIO, text: string, run: () => Promise<T>): Promise<T> {
  const spinner = io.screen && startSpinner(io.screen, text);
  if (!spinner) (io.status ?? io.err)(text);
  try {
    return await run();
  } finally {
    if (spinner) spinner.stop();
    else io.status?.(undefined);
  }
}

export const names = (items: string[]) => (items.length > 8 ? `${items.slice(0, 8).join("、")} 等` : items.join("、"));
