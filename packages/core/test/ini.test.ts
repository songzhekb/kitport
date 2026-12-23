import { describe, expect, test } from "bun:test";
import { isIniValue, parseIni, removeIni, setIni } from "../src/ini.ts";

const TEXT = '[General]\r\nlanguage=zh-CN\r\n; 说明\r\n\r\n[Hotkey]\r\nsnip="67108916, 21"\r\npaste=\r\n';

test("parseIni：按分组读，值按原样保留；重复的用最后一个；没有分组的算 General", () => {
  expect(parseIni(TEXT)).toEqual({ General: { language: "zh-CN" }, Hotkey: { snip: '"67108916, 21"', paste: "" } });
  expect(parseIni("\uFEFFa=1\n[X]\nb = 2\nb=3")).toEqual({ General: { a: "1" }, X: { b: "3" } });
  expect(parseIni("")).toEqual({});
  // 一项写成几行的不去猜
  for (const bad of ["[X]\na=\"1\n2\"", "[X]\na=1\\\nb=2", "不是设置"]) expect(() => parseIni(bad), bad).toThrow("格式有误");
});

describe("setIni / removeIni", () => {
  test("只动这一项，注释、空行、换行符都不变", () => {
    expect(setIni(TEXT, "Hotkey", "paste", "7")).toBe(TEXT.replace("paste=", "paste=7"));
    expect(setIni(TEXT, "General", "x", "1")).toBe(TEXT.replace("zh-CN\r\n", "zh-CN\r\nx=1\r\n"));
    expect(setIni(TEXT, "Snip", "max_areas", "3")).toBe(`${TEXT}\r\n[Snip]\r\nmax_areas=3\r\n`);
    expect(setIni(TEXT, "General", "language", "zh-CN")).toBe(TEXT);
    expect(setIni("[A]\nx=1", "A", "y", "2")).toBe("[A]\nx=1\ny=2\n");
    expect(setIni("", "A", "y", "2")).toBe("[A]\ny=2\n");
    expect(removeIni(TEXT, "Hotkey", "snip")).toBe(TEXT.replace('snip="67108916, 21"\r\n', ""));
    // 别的分组里的同名项不动
    expect(removeIni(TEXT, "General", "snip")).toBe(TEXT);
  });

  test("会带出别的设置项的值不写", () => {
    for (const bad of ["1\n[Output]\ncommands=calc", "1\r", '"1', "1\\", 5, null]) expect(isIniValue(bad), String(bad)).toBe(false);
    expect(() => setIni(TEXT, "General", "a", "1\nb=2")).toThrow();
    for (const good of ["", '"a, b"', "C:\\\\x", "@Invalid()"]) expect(isIniValue(good), good).toBe(true);
  });
});
