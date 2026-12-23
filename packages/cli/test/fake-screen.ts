import { parseKeys, type Screen } from "../src/screen.ts";

/** 假终端：依次送入按键，记录画过的每一帧（去掉颜色）；等待提示另外放在 busy 里 */
export function fakeScreen(input: string, rows = 40) {
  const frames: string[] = [];
  const busy: string[] = [];
  const kept: string[] = [];
  const printed: string[] = [];
  const events: string[] = [];
  const screen: Screen = {
    columns: () => 80,
    rows: () => rows,
    draw(lines) {
      const text = Bun.stripANSI(lines.join("\n"));
      if (lines.length === 1 && /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /.test(text)) busy.push(text.slice(2));
      else frames.push(text);
      events.push("draw");
    },
    clear: () => void events.push("clear"),
    done: () => void kept.push(frames.at(-1)!),
    section: () => {},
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
  return { screen, printed, frames, busy, kept, events };
}
