import { parseKeys, type Screen } from "../src/screen.ts";

/** 假终端：依次送入按键，记录画过的每一帧（去掉颜色）；等待提示另外放在 busy 里 */
export function fakeScreen(input: string, rows = 40) {
  const frames: string[] = [];
  const busy: string[] = [];
  const kept: string[] = [];
  const printed: string[] = [];
  const events: string[] = [];
  /** 每一步和最后结果的标题 */
  const steps: string[] = [];
  const screen: Screen = {
    columns: () => 80,
    rows: () => rows,
    draw(lines) {
      const text = Bun.stripANSI(lines.join("\n"));
      // 等待提示：动画后面空两格再写文字
      const [, waiting] = /^ {2}\S+ *? {2}((?:正在|等待).*)$/.exec(text) ?? [];
      if (lines.length === 1 && waiting !== undefined) busy.push(waiting);
      else frames.push(text);
      events.push("draw");
    },
    clear: () => void events.push("clear"),
    done: () => void kept.push(frames.at(-1)!),
    section: () => {},
    step: (title, detail = "") => void steps.push(`${title} ${detail}`.trim()),
    end: (title, detail = "") => void steps.push(`${title} ${detail}`.trim()),
    indent: (text) => text,
    wrote: () => {},
    print: (lines) => void printed.push(Bun.stripANSI(lines.join("\n"))),
    readKeys: async (onKey) => {
      for (const key of [...parseKeys(input), "close"]) {
        const result = onKey(key);
        if (result !== undefined) return result;
      }
      throw new Error("没有结束");
    },
  };
  return { screen, printed, frames, busy, kept, events, steps };
}
