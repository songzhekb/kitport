import { describe, expect, test } from "bun:test";
import { bold, createScreen, paint, fitLine, gray, parseKeys, supportsTrueColor, windowAround } from "../src/screen.ts";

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

/** 假终端里最后留下的文字 */
function terminal() {
  let out = "";
  const stdout = { columns: 80, rows: 24, write: (t: string) => ((out += t), true) } as unknown as NodeJS.WriteStream;
  const screen = createScreen({} as NodeJS.ReadStream, stdout, true);
  return { screen, clear: () => void (out = ""), lines: () => out.replace(/\x1b\[[?0-9;]*[a-zA-Z]|\r/g, "").split("\n").slice(0, -1) };
}

test("步骤：一条竖线串起来，标题下面紧跟内容，步骤之间空一行；最后的结果不再有竖线", () => {
  const { screen, lines } = terminal();
  screen.section(true);
  screen.step("读取清单", "alice/my-kit");
  screen.step("安装");
  screen.print(["  ✓ jq", "", "  • 第一条"]);
  screen.section();
  screen.section();
  screen.end("同步完成");
  screen.print(["  重新打开终端"]);
  expect(lines()).toEqual(["• 读取清单   alice/my-kit", "│", "• 安装", "│ ✓ jq", "│", "│ - 第一条", "│", "• 同步完成", "  重新打开终端"]);
});

test("没有步骤时只缩进；新的命令从头开始", () => {
  const { screen, lines, clear } = terminal();
  screen.section(true);
  screen.section();
  screen.print(["  第一段"]);
  screen.section();
  screen.print(["  第二段"]);
  expect(lines()).toEqual(["  第一段", "", "  第二段"]);
  screen.step("安装");
  clear();
  screen.section(true);
  screen.print(["  下一条命令"]);
  expect(lines()).toEqual(["  下一条命令"]);
});

test("勾选页：标题和步骤一样，光标的位置留着，按键说明收在竖线末尾", () => {
  const { screen, lines } = terminal();
  screen.draw([`  ${bold("清单有更新")}`, "  还原到本机", "❯ ● jq", "  ○ 7-Zip", "", "  回车 同步 1 项   空格 勾选   q 取消", "  a 全选   f 搜索"]);
  screen.done();
  expect(lines()).toEqual(["• 清单有更新", "│ 还原到本机", "│ ❯ ● jq", "│   ○ 7-Zip", "│", "│ 回车 同步 1 项   空格 勾选   q 取消", "╰ a 全选   f 搜索"]);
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
