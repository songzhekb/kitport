import { describe, expect, test } from "bun:test";
import { createScreen, paint, rule, fitLine, gray, parseKeys, supportsTrueColor, windowAround } from "../src/screen.ts";

describe("终端画面", () => {
  test("一段输入里的多个按键都能读到；不认识的功能键忽略", () => {
    expect(parseKeys("\x1b[A\x1b[B \r")).toEqual(["up", "down", "space", "enter"]);
    expect(parseKeys("\x1bOA\x1b[3~\x1b[1;5C")).toEqual(["up"]);
    expect(parseKeys("yes\r\n")).toEqual(["y", "e", "s", "enter"]);
    expect(parseKeys("\x1b")).toEqual(["escape"]);
    expect(parseKeys("\x03\x7f")).toEqual(["ctrl-c", "backspace"]);
  });

  test("太长的行截断后不会换行，颜色码不算宽度", () => {
    expect(fitLine(gray("abc"), 3)).toBe(gray("abc"));
    for (const width of [5, 10, 11]) expect(Bun.stringWidth(fitLine(gray("一二三四五六七八"), width))).toBeLessThanOrEqual(width);
  });

  test("放不下时只显示光标附近的行", () => {
    const lines = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    expect(windowAround(lines, 0, 3)).toEqual([0, 1, 2]);
    expect(windowAround(lines, 5, 3)).toEqual([4, 5, 6]);
    expect(windowAround(lines, 9, 3)).toEqual([7, 8, 9]);
    expect(windowAround(lines, 9, 20)).toEqual(lines);
  });

  test("强调色只在支持任意颜色的终端里用", () => {
    expect(supportsTrueColor("win32", undefined)).toBe(true);
    expect(supportsTrueColor("darwin", "truecolor")).toBe(true);
    expect(supportsTrueColor("darwin", undefined)).toBe(false);
  });
});

test("分割线：两段文字之间画一条；开头不画、不重复画、画面重画时不插进去", () => {
  let out = "";
  const stdout = { columns: 80, rows: 24, write: (t: string) => ((out += t), true) } as unknown as NodeJS.WriteStream;
  const screen = createScreen({} as NodeJS.ReadStream, stdout, true);
  const lines = () => out.replace(/\x1b\[[?0-9;]*[a-zA-Z]/g, "").split("\n").map((l) => (/^  ─+$/.test(l) ? "线" : l)).slice(0, -1);
  screen.section(true);
  screen.section();
  screen.print(["第一段"]);
  screen.section();
  screen.section();
  screen.print(["第二段"]);
  expect(lines()).toEqual(["第一段", "线", "第二段"]);
  // 别处输出的也算；进度停下来之后再画
  screen.wrote();
  screen.draw(["进度"]);
  const before = out;
  screen.section();
  expect(out).toBe(before);
  screen.done();
  screen.section();
  expect(lines().at(-1)).toBe("线");
  // 新命令从头开始
  screen.print(["上一条命令"]);
  screen.section(true);
  screen.section();
  expect(lines().at(-1)).toBe("上一条命令");
  // 部分终端里 ─ 占两格，也不能折行
  for (const width of [80, 40, 10]) expect(Bun.stringWidth(rule(width).replace(/\x1b\[[0-9;]*m/g, ""), { ambiguousIsNarrow: false })).toBeLessThanOrEqual(width);
});

test("提示：圆点后折行的几行对齐，段落之间的空行保留，太长的按标点折行", () => {
  const text = "✓ 已还原设置：Zed\n\n• 本机原来的设置已备份，和设置文件在同一文件夹，文件名带 kitport-backup。\n• 短的一条";
  expect(Bun.stripANSI(paint(text, 60)).split("\n")).toEqual([
    "  ✓ 已还原设置：Zed",
    "",
    "  • 本机原来的设置已备份，和设置文件在同一文件夹，",
    "    文件名带 kitport-backup。",
    "  • 短的一条",
  ]);
});
