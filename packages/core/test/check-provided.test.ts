// 不知道怎么读版本的工具：看实际运行的是不是 kitport 装的那份
import { describe, expect, test } from "bun:test";
import { checkMachine, createFakeSys, formatCheckReport, formatShadowedVersions, inactiveNames, isConfirmed } from "../src/index.ts";
import { parseProvidedCommands } from "../src/check.ts";

const from = "team.kit.yaml";
const EMPTY_STATE = {
  platform: "windows" as const,
  wingetAvailable: true,
  wingetIds: new Set<string>(),
  brewAvailable: false,
  brewFormulas: new Set<string>(),
  brewCasks: new Set<string>(),
  miseInstalled: false,
  miseTools: {},
  warnings: [],
};
const SHIMS = "C:\\Users\\a\\AppData\\Local\\mise\\shims";
const INSTALLS = "C:\\Users\\a\\AppData\\Local\\mise\\installs";

/** bins：mise 给出的命令（完整路径）；where：每个命令实际会运行的路径 */
function check(name: string, bins: string[] | "error", where: Record<string, string>, extra: { versions?: string[]; calls?: string[] } = {}) {
  const sys = createFakeSys({
    platform: "windows",
    commands: (cmd, args) => {
      if (cmd === "mise" && args[0] === "bin-paths") {
        extra.calls?.push(args.at(-1)!);
        if (bins === "error") return { exitCode: 2, stdout: "", stderr: "unexpected argument" };
        return { exitCode: 0, stdout: JSON.stringify(bins.map((path) => ({ name: path.split("\\").pop(), path }))), stderr: "" };
      }
      if (cmd === "where" && where[args[0]!]) return { exitCode: 0, stdout: `${where[args[0]!]}\r\n`, stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "" };
    },
  });
  const manifest = name.includes(":")
    ? { sources: [from], packages: {}, runtimes: {}, tools: { [name]: { version: "3.3", from } } }
    : { sources: [from], packages: {}, tools: {}, runtimes: { [name]: { versions: extra.versions ?? ["3.3"], from } } };
  const state = { ...EMPTY_STATE, miseInstalled: true, miseTools: { [name]: [{ version: "3.3.6", installed: true, active: true }] } };
  return checkMachine(manifest, sys, state);
}

const RUBY = [`${INSTALLS}\\ruby\\3.3.6\\bin\\ruby.exe`, `${INSTALLS}\\ruby\\3.3.6\\bin\\irb.cmd`];

describe("没有写版本读取方法的工具", () => {
  test("运行的是 kitport 装的：正常；用已装好的确切版本去问 mise", async () => {
    const calls: string[] = [];
    const report = await check("ruby", RUBY, { ruby: `${SHIMS}\\ruby.exe` }, { calls });
    expect(report.ok).toBe(true);
    expect(report.runtimes[0]!.probed).toBe(true);
    expect(calls).toEqual(["ruby@3.3.6"]);
  });

  test("被电脑上原来的挡住：不再显示正常，写明是哪一份和怎么处理", async () => {
    const report = await check("ruby", RUBY, { ruby: "C:\\Ruby31\\bin\\ruby.exe" });
    expect(report.ok).toBe(false);
    expect(formatCheckReport(report)).toBe(
      [
        "清单：team.kit.yaml",
        "✗ 1 项和清单不一致",
        "· ruby：要求 3.3，现在用的是电脑上原来的版本（C:\\Ruby31\\bin\\ruby.exe）",
        "怎么修：ruby：卸载原来那份，或把 C:\\Ruby31\\bin 移到 PATH 的最后",
      ].join("\n"),
    );
    expect(formatShadowedVersions(report)).toStartWith("⚠ ruby 正在用电脑上原来的版本，清单的 3.3 没有生效\n");
    expect(inactiveNames(report)).toEqual(new Set(["ruby"]));
    expect(isConfirmed(report)).toBe(true);
  });

  test("由 rbenv 管理：只告知，不算不一致", async () => {
    const report = await check("ruby", RUBY, { ruby: "C:\\Users\\a\\.rbenv\\shims\\ruby.exe" });
    expect(report.ok).toBe(true);
    expect(formatCheckReport(report)).toContain("⚠ ruby 正在用 rbenv 的版本，清单的 3.3 没有生效");
  });

  test("当前终端找不到命令：提示打开新终端", async () => {
    const report = await check("ruby", RUBY, {});
    expect(formatCheckReport(report)).toContain("打开新终端再试 ruby");
  });

  test("命令名和工具名不同时也能查；只有一个命令被挡住也算", async () => {
    const bins = [`${INSTALLS}\\x\\1\\rg.exe`, `${INSTALLS}\\x\\1\\rg2.exe`];
    const report = await check("aqua:BurntSushi/ripgrep", bins, { rg: `${SHIMS}\\rg.exe`, rg2: "C:\\tools\\rg2.exe" });
    expect(report.tools[0]!.origin?.path).toBe("C:\\tools\\rg2.exe");
  });

  test("工具不装在 mise 的目录里（如 rust）：运行的就是 mise 给出的那份，算正常", async () => {
    const cargo = "C:\\Users\\a\\.cargo\\bin\\";
    const report = await check("rust", [`${cargo}cargo.exe`, `${cargo}rustc.exe`], { cargo: `${cargo}cargo.exe`, rustc: `${cargo}rustc.exe` });
    expect(report.ok).toBe(true);
  });

  test("查不了时（mise 太旧、没有返回命令）按 mise 的记录判断，不误报", async () => {
    for (const bins of ["error" as const, []]) {
      const report = await check("ruby", bins, { ruby: "C:\\Ruby31\\bin\\ruby.exe" });
      expect(report.ok).toBe(true);
      expect(report.runtimes[0]!.probed).toBe(false);
    }
  });

  test("缺少并存版本时照常提示", async () => {
    const report = await check("ruby", RUBY, { ruby: `${SHIMS}\\ruby.exe` }, { versions: ["3.3", "3.2"] });
    expect(formatCheckReport(report)).toContain("ruby：缺少 3.2");
  });
});

test("parseProvidedCommands：有同名命令时只查它；Windows 上忽略不能直接运行的文件；其他系统不去扩展名", () => {
  const json = (...names: string[]) => JSON.stringify(names.map((name) => ({ name, path: `/x/bin/${name}` })));
  expect(parseProvidedCommands(json("deno.exe", "dx.exe"), "aqua:denoland/deno[bin=deno]", "windows").names).toEqual(["deno"]);
  expect(parseProvidedCommands(json("sf", "sf.cmd", "sf.ps1", "sfdx.cmd"), "npm:@salesforce/cli", "windows").names).toEqual(["sf", "sfdx"]);
  expect(parseProvidedCommands(json("python3.12"), "x", "macos").names).toEqual(["python3.12"]);
  expect(parseProvidedCommands("不是 JSON", "x", "macos").names).toEqual([]);
});
