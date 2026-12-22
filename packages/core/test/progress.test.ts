import { describe, expect, test } from "bun:test";
import { failureReason, wingetFailure, stripAnsi } from "../src/common.ts";
import { createProgressParser, InstallProgress } from "../src/progress.ts";
import { parseNumbers } from "../src/review.ts";

describe("createProgressParser", () => {
  // 以下输出片段都是 2026-12-22 在 Windows 11 上实测抓到的
  test("winget：读终端进度信号，信号被拆成两段也能认出；只增不减", () => {
    const parse = createProgressParser();
    expect(parse("\x1b]9;4;3;0\x1b\\\x1b[38;2;0;120;212m   - ")).toBeUndefined();
    expect(parse("\x1b]9;4;1;6\x1b\\")).toBe(0.06);
    expect(parse("\x1b]9;4;")).toBe(0.06);
    expect(parse("1;100\x1b\\")).toBe(1);
    expect(parse("\x1b]9;4;0;0\x1b\\")).toBe(1);
  });

  test("mise：读已下载 / 总大小；同时装两个版本时取平均", () => {
    const line = "  \x1b[34mjava\x1b[m@zulu-17.70.201.0  downloading  6.0s  50.0/200.0 MB · 9.0 MB/s\r\n";
    expect(createProgressParser()(line)).toBe(0.25);
    const two = createProgressParser(2);
    expect(two(line)).toBe(0.125);
    expect(two("  java@zulu-21.0.1  extracting  18.0s\r\n")).toBe(0.625);
  });
});

test("InstallProgress：在终端里每项只留一行结果，百分比在同一行更新", () => {
  const lines: string[] = [];
  const status: (string | undefined)[] = [];
  const p = new InstallProgress(2, { line: (t) => lines.push(t), status: (t) => status.push(t) });
  p.begin("mise");
  p.update(0.5);
  p.end();
  p.begin("node 22");
  p.end("网络错误");
  expect(lines).toEqual(["[1/2] mise ✓", "[2/2] node 22 ✗ 网络错误"]);
  expect(status[1]).toBe("[1/2] 正在安装 mise… 已下载 50%（总进度 22%）");
  expect(status.at(-1)).toBeUndefined();

  // 输出到文件时不能在同一行更新：开始和结束各一行，写明总进度
  const plain: string[] = [];
  const q = new InstallProgress(2, { line: (t) => plain.push(t) });
  q.begin("mise");
  q.end();
  expect(plain).toEqual(["[1/2] 正在安装 mise…", "[1/2] mise ✓（总进度 50%）"]);
});

test("伪终端输出：去掉控制码和进度条后仍能取到失败原因", () => {
  expect(stripAnsi("\x1b]0;C:\\winget.exe\x07\x1b[?25l\x1b[38;2;0;120;212m██\x1b[mok")).toBe("██ok");
  const stdout = "安装程序哈希不匹配\r\n\r  \x1b[38;2;0;120;212m██████\x1b[m  1024 KB / 14.9 MB\x1b[?9001l\r\n";
  expect(failureReason({ exitCode: 1, stdout, stderr: "" }, 1000)).toBe("安装程序哈希不匹配（退出码 1）");
});

test("parseNumbers：支持空格、逗号、范围；有一个不对就整体不认", () => {
  expect(parseNumbers("1 3", 4)).toEqual([1, 3]);
  expect(parseNumbers("2-4,1，2", 4)).toEqual([1, 2, 3, 4]);
  for (const bad of ["0", "5", "3-1", "1 x", ""]) expect(parseNumbers(bad, 4)).toBeUndefined();
});

test("winget 失败原因：不把日志位置当成原因；取消时直接说取消", () => {
  const log = "Installer log is available at: C:\\Users\\a\\AppData\\Local\\Packages\\Microsoft.DesktopAppInstaller_8wekyb3d8bbwe\\LocalState\\DiagOutputDir\\7zip.7zip.log\n";
  const failed = { exitCode: 6, stdout: `Installer failed with exit code: 1618\n${log}`, stderr: "" };
  expect(wingetFailure(failed, 1000)).toBe("Installer failed with exit code: 1618（退出码 6）");
  // 真机实测：在授权窗口选「否」
  expect(wingetFailure({ exitCode: 12, stdout: log, stderr: "" }, 1000)).toStartWith("已取消（没有同意管理员授权");
});
