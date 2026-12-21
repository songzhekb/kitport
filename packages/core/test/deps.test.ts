import { describe, expect, test } from "bun:test";
import {
  appendWindowsPath,
  createFakeSys,
  detectDepsState,
  executeDepsPlan,
  formatDepsExecutionResult,
  formatDepsPlan,
  pathContainsDir,
  planDeps,
  resolveMiseShimsDir,
  WINDOWS_USER_ENV_KEY,
} from "../src/index.ts";

describe("PATH 辅助函数", () => {
  test("pathContainsDir 忽略大小写与末尾斜杠", () => {
    const p = "C:\\Users\\alice\\AppData\\Local\\mise\\shims\\;C:\\Tools";
    expect(pathContainsDir(p, "c:\\users\\alice\\appdata\\local\\mise\\shims")).toBe(true);
    expect(pathContainsDir(p, "C:\\Other")).toBe(false);
  });

  test("appendWindowsPath 幂等追加到末尾，不改动原有顺序", () => {
    const first = appendWindowsPath("C:\\nvm4w\\nodejs;C:\\Tools", "C:\\Users\\a\\AppData\\Local\\mise\\shims");
    expect(first).toEqual({
      next: "C:\\nvm4w\\nodejs;C:\\Tools;C:\\Users\\a\\AppData\\Local\\mise\\shims",
      changed: true,
    });
    const second = appendWindowsPath(first.next, "c:\\users\\a\\appdata\\local\\mise\\shims\\");
    expect(second.changed).toBe(false);
  });

  test("resolveMiseShimsDir 优先读取 MISE_DATA_DIR", () => {
    const custom = createFakeSys({ platform: "windows", env: { MISE_DATA_DIR: "D:\\mise-data" } });
    expect(resolveMiseShimsDir(custom).replace(/\\/g, "/")).toBe("D:/mise-data/shims");

    const winDefault = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    });
    expect(resolveMiseShimsDir(winDefault).replace(/\\/g, "/")).toBe("C:/Users/alice/AppData/Local/mise/shims");
  });
});

describe("detectDepsState + planDeps", () => {
  test("Windows 全新电脑：生成安装 gh、mise 与加入用户 PATH 的计划", async () => {
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", PATH: "C:\\nvm4w\\nodejs;C:\\Windows\\System32" },
      registry: { [`${WINDOWS_USER_ENV_KEY}\\Path`]: "C:\\Users\\alice\\bin" },
      commands: {
        "winget --version": { exitCode: 0, stdout: "v1.9.0\n" },
      },
    });

    const state = await detectDepsState(sys);
    expect(state.wingetInstalled).toBe(true);
    expect(state.miseInstalled).toBe(false);
    expect(state.ghInstalled).toBe(false);
    expect(state.miseShimsEnabled).toBe(false);
    expect(state.conflictingManagers).toEqual(["nvm"]);

    const plan = planDeps(state, { needMise: true, needGh: true }, sys.homeDir);
    expect(plan.blocker).toBeUndefined();
    expect(plan.actions.map((a) => a.kind)).toEqual(["install-gh", "install-mise", "enable-mise-shims"]);

    const text = formatDepsPlan(plan);
    expect(text).toContain("安装 GitHub CLI (gh)");
    expect(text).toContain("安装运行环境管理工具 (mise)");
    expect(text).toContain("加入用户 PATH");
    expect(text).toContain("检测到本机已安装 nvm，kitport 不会改动它");
  });

  test("全部依赖已就绪时跳过准备", async () => {
    const shims = "C:\\Users\\alice\\AppData\\Local\\mise\\shims";
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      registry: { [`${WINDOWS_USER_ENV_KEY}\\Path`]: `C:\\Users\\alice\\bin;${shims}` },
      commands: {
        "winget --version": { exitCode: 0, stdout: "v1.9.0\n" },
        "mise --version": { exitCode: 0, stdout: "2026.12.0\n" },
        "gh --version": { exitCode: 0, stdout: "gh version 2.60.0\n" },
      },
    });

    const state = await detectDepsState(sys);
    const plan = planDeps(state, { needMise: true, needGh: true }, sys.homeDir);
    expect(plan.actions).toEqual([]);
    expect(formatDepsPlan(plan)).toContain("✓ 依赖已就绪");
  });

  test("Windows 缺少 winget 时返回阻断提示", async () => {
    const sys = createFakeSys({ platform: "windows", homeDir: "C:\\Users\\alice" });
    const state = await detectDepsState(sys);
    const plan = planDeps(state, { needMise: true, needGh: true }, sys.homeDir);
    expect(plan.blocker).toContain("未检测到 winget");
    expect(plan.actions).toEqual([]);
  });

  test("macOS 缺少 Homebrew、gh、mise 时按顺序排计划", async () => {
    const sys = createFakeSys({ platform: "macos", homeDir: "/Users/alice" });
    const state = await detectDepsState(sys);
    const plan = planDeps(state, { needMise: true, needGh: true, needBrew: true }, sys.homeDir);
    expect(plan.actions.map((a) => a.kind)).toEqual([
      "install-brew",
      "install-gh",
      "install-mise",
      "enable-mise-shims",
    ]);
    expect(plan.actions[0]?.detail).toContain("10～20 分钟");
  });
});

describe("executeDepsPlan", () => {
  test("Windows：安装依赖、备份原用户 PATH 并通过 PowerShell 写入新 PATH", async () => {
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      registry: { [`${WINDOWS_USER_ENV_KEY}\\Path`]: "C:\\Users\\alice\\bin" },
      commands: (cmd) => {
        if (cmd === "winget" || cmd === "powershell") return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const state = await detectDepsState(sys);
    const plan = planDeps(state, { needMise: true, needGh: true }, sys.homeDir);
    const execResult = await executeDepsPlan(plan, sys, {
      proxyUrl: "http://127.0.0.1:7890",
      now: new Date(2026, 11, 21, 23, 10, 0),
    });

    expect(execResult.ok).toBe(true);
    expect(execResult.needNewTerminal).toBe(true);
    expect(execResult.results.map((r) => r.status)).toEqual(["done", "done", "done"]);

    // 确认代理透传给 winget
    const wingetInstallCalls = sys.execCalls.filter((c) => c.command === "winget" && c.args[0] === "install");
    expect(wingetInstallCalls).toHaveLength(2);
    expect(wingetInstallCalls[0]?.options.env?.HTTPS_PROXY).toBe("http://127.0.0.1:7890");

    // 确认备份文件包含原用户 PATH
    const pathStep = execResult.results[2]!;
    expect(pathStep.backupPath).toContain("user-path-20261221-231000.txt");
    expect(await sys.readFile(pathStep.backupPath!)).toBe("C:\\Users\\alice\\bin\n");

    // 确认 PowerShell 通过 KITPORT_NEW_PATH 写入，不用 setx
    const psCall = sys.execCalls.find((c) => c.command === "powershell");
    expect(psCall?.options.env?.KITPORT_NEW_PATH).toContain("C:\\Users\\alice\\bin;");
    expect(psCall?.options.env?.KITPORT_NEW_PATH?.toLowerCase()).toContain("mise");

    const text = formatDepsExecutionResult(execResult);
    expect(text).toContain("原配置已备份到");
    expect(text).toContain("请打开一个新的终端窗口");
  });

  test("macOS：备份原有 ~/.zshrc 后追加 mise shims PATH", async () => {
    const sys = createFakeSys({
      platform: "macos",
      homeDir: "/Users/alice",
      files: { "/Users/alice/.zshrc": "export LANG=zh_CN.UTF-8\n" },
      commands: {
        "brew --version": { exitCode: 0, stdout: "Homebrew 4.4.0\n" },
        "gh --version": { exitCode: 0, stdout: "gh 2.60.0\n" },
        "mise --version": { exitCode: 0, stdout: "2026.12.0\n" },
      },
    });

    const state = await detectDepsState(sys);
    const plan = planDeps(state, { needMise: true, needGh: true, needBrew: true }, sys.homeDir);
    expect(plan.actions.map((a) => a.kind)).toEqual(["enable-mise-shims"]);

    const execResult = await executeDepsPlan(plan, sys, { now: new Date(2026, 11, 21, 23, 15, 0) });
    expect(execResult.ok).toBe(true);
    const backup = execResult.results[0]?.backupPath;
    expect(backup).toContain("zshrc-20261221-231500.bak");
    expect(await sys.readFile(backup!)).toBe("export LANG=zh_CN.UTF-8\n");
    const updated = await sys.readFile("/Users/alice/.zshrc");
    expect(updated).toContain('export PATH="/Users/alice/.local/share/mise/shims:$PATH" # added by kitport');
  });
});
