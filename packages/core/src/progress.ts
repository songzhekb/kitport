// 安装进度：总进度按项数计算，单项进度用 winget / mise 自己报告的下载量（真实数据，不估算时间）。
import { stripAnsi } from "./common.ts";

export interface ProgressOutput {
  /** 输出一行（每项开始和结束各一行） */
  line?: (text: string) => void;
  /** 在同一行更新；undefined 表示清除 */
  status?: (text: string | undefined) => void;
}

/** 安装过程报告进度的接口；文字版是 InstallProgress，终端画面在 cli 里 */
export interface ProgressSink {
  begin(label: string, note?: string): void;
  /** fraction：本项已下载的比例；还没有数据时为 undefined */
  update(fraction: number | undefined): void;
  /** 补充一行说明（不影响进度） */
  note(text: string): void;
  end(error?: string): void;
  /** 这一项先不装了，放回等待：别的先下载好了 */
  putBack(): void;
}

/** 下载占单项进度的比例，其余是解压和安装（没有数据，装完时一次加上） */
const DOWNLOAD_SHARE = 0.9;

export class InstallProgress implements ProgressSink {
  private finished = 0;
  private label = "";

  constructor(
    private readonly total: number,
    private readonly output: ProgressOutput = {},
  ) {}

  private percent(current = 0): number {
    return this.total === 0 ? 100 : Math.floor(((this.finished + current * DOWNLOAD_SHARE) / this.total) * 100);
  }

  private get tag(): string {
    return `[${String(this.finished + 1).padStart(String(this.total).length)}/${this.total}]`;
  }

  begin(label: string, note?: string): void {
    this.label = label;
    // 能在同一行更新时不另外输出开始行，装完只留一行结果
    if (!this.output.status) this.output.line?.(`${this.tag} 正在安装 ${label}…${note ? `（${note}）` : ""}`);
    this.update(undefined);
  }

  /** fraction：本项已下载的比例；还没有数据时为 undefined */
  update(fraction: number | undefined): void {
    const state = fraction === undefined ? "" : fraction >= 1 ? "下载完成，正在安装" : `已下载 ${Math.floor(fraction * 100)}%`;
    this.output.status?.(`${this.tag} 正在安装 ${this.label}… ${state}（总进度 ${this.percent(fraction)}%）`);
  }

  /** 补充一行说明（不影响进度） */
  note(text: string): void {
    this.output.status?.(undefined);
    this.output.line?.(text);
  }

  putBack(): void {
    this.output.status?.(undefined);
  }

  end(error?: string): void {
    const tag = this.tag;
    this.finished++;
    this.output.status?.(undefined);
    const total = this.output.status ? "" : `（总进度 ${this.percent()}%）`;
    this.output.line?.(`${tag} ${this.label} ${error === undefined ? "✓" : `✗ ${error}`}${total}`);
  }
}

const UNIT: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9 };
const MISE_LINE = /(\S+@\S+)\s+(downloading|extracting)(?:\s+[\d.hm]*[hms])*(?:\s+([\d.]+)\s*([KMG]?B)?\/([\d.]+)\s*([KMG]?B))?/g;

/**
 * 从命令输出里读下载进度，返回 0～1；还没有数据时返回 undefined。
 * - winget（在伪终端里运行时）：标准的终端进度信号 `ESC ] 9 ; 4 ; 1 ; <百分比>`，不受系统语言影响
 * - mise：`java@zulu-17.70.201.0  downloading  6.0s  50.5/196.4 MB`；同时装多个版本时取平均
 */
export function createProgressParser(itemCount = 1): (chunk: string) => number | undefined {
  let tail = "";
  let best: number | undefined;
  const items = new Map<string, number>();
  return (chunk) => {
    // 一条信息可能被拆成两段输出，保留上一段的末尾
    const text = tail + chunk;
    tail = text.slice(-200);
    let current: number | undefined;
    for (const m of text.matchAll(/\x1b\]9;4;1;(\d{1,3})/g)) current = Number(m[1]) / 100;
    for (const m of stripAnsi(text).matchAll(MISE_LINE)) {
      if (m[2] === "extracting") items.set(m[1]!, 1);
      else if (m[3] && m[5]) {
        const unit = UNIT[m[6]!]!;
        items.set(m[1]!, (Number(m[3]) * UNIT[m[4] ?? m[6]!]!) / (Number(m[5]) * unit));
      }
    }
    if (items.size > 0) current = [...items.values()].reduce((a, b) => a + b, 0) / Math.max(itemCount, items.size);
    // 只增不减：重新绘制时可能读到旧数据
    if (current !== undefined && Number.isFinite(current)) best = Math.min(1, Math.max(best ?? 0, current));
    return best;
  };
}
