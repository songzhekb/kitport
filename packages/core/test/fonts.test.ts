import { describe, expect, test } from "bun:test";
import rawFonts from "../../../catalog/fonts.yaml";
import { createFakeSys } from "../src/fake-sys.ts";
import { findMissingFonts, LIST_FONTS_PS } from "../src/fonts.ts";
import type { StoredAppSettings } from "../src/settings-file.ts";
import { createRealSys, type ExecResult } from "../src/sys.ts";

const zed = (content: unknown): StoredAppSettings[] => [{ app: "zed", platform: "windows", files: { "settings.json": content } }];
const machine = (stdout: string, extra: Partial<ExecResult> = {}) => createFakeSys({ commands: () => ({ exitCode: 0, stdout, stderr: "", ...extra }) });

describe("findMissingFonts", () => {
  test("只列本机没有的，给出下载页；大小写不同、自带的、通用名称不算缺", async () => {
    const sys = machine("\uFEFFConsolas\r\n游ゴシック\r\n");
    const stored = zed({ buffer_font_family: "JetBrains Mono", ui_font_family: ".ZedSans", buffer_font_fallbacks: ["consolas", "游ゴシック", "monospace", "公司字体"], agent_ui_font_family: "FiraCode Nerd Font" });
    expect(await findMissingFonts(sys, stored)).toEqual([
      { name: "JetBrains Mono", url: "https://www.jetbrains.com/lp/mono/" },
      { name: "公司字体" },
      { name: "FiraCode Nerd Font", url: "https://www.nerdfonts.com/font-downloads" },
    ]);
  });

  test("没有用到字体时不运行 PowerShell", async () => {
    const sys = machine("");
    expect(await findMissingFonts(sys, zed({ theme: "x" }))).toEqual([]);
    expect(sys.execCalls).toEqual([]);
  });

  test("读不到本机的字体：不当成都没有", async () => {
    expect(await findMissingFonts(machine("", { exitCode: 1 }), zed({ ui_font_family: "Inter" }))).toBeUndefined();
    expect(await findMissingFonts(machine(""), zed({ ui_font_family: "Inter" }))).toBeUndefined();
  });

  test("仓库里有不认识的软件、文件或奇怪的内容：跳过", async () => {
    const odd = [{ app: "constructor", platform: "windows", files: { x: {} } }, { app: "zed", platform: "windows", files: { "../a": { ui_font_family: "X" }, "settings.json": [1] } }] as StoredAppSettings[];
    expect(await findMissingFonts(machine("A"), odd)).toEqual([]);
  });

  test.skipIf(process.platform !== "win32")("真实的 Windows：列得出自带的字体", async () => {
    const res = await createRealSys().exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", LIST_FONTS_PS], { timeoutMs: 30000 });
    expect(res.exitCode).toBe(0);
    expect(res.stdout.split(/\r?\n/)).toContain("Consolas");
  }, 35000);
});

test("fonts.yaml：都是 https 链接", () => {
  for (const [name, url] of Object.entries(rawFonts.fonts as Record<string, string>)) expect(url, name).toStartWith("https://");
});
