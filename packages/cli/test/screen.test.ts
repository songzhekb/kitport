import { describe, expect, test } from "bun:test";
import { fitLine, gray, parseKeys, supportsTrueColor, windowAround } from "../src/screen.ts";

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
