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

describe("review 修复", () => {
  test("PATH 条目带引号也能认出来", () => {
    expect(pathContainsDir('C:\\a;"C:\\Users\\x\\mise\\shims\\";C:\\b', "C:\\Users\\x\\mise\\shims")).toBe(true);
  });

  test("--version 超时也算已安装（命令存在），不会重复安装", async () => {
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd) =>
        cmd === "mise" || cmd === "gh"
          ? { exitCode: -1, stdout: "", stderr: "", timedOut: true }
          : { exitCode: 0, stdout: "", stderr: "" },
    });
    const state = await detectDepsState(sys);
    expect(state.miseInstalled).toBe(true);
    expect(state.ghInstalled).toBe(true);
  });

  test("macOS 装 Homebrew：先下载到变量再执行；装完刷新 PATH 后接着 brew install", async () => {
    const sys = createFakeSys({
      platform: "macos",
      homeDir: "/Users/a",
      commands: () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const plan = planDeps(
      { platform: "macos", wingetInstalled: false, brewInstalled: false, miseInstalled: true, ghInstalled: false, miseShimsDir: "/Users/a/.local/share/mise/shims", miseShimsEnabled: true, conflictingManagers: [] },
      { needMise: false, needGh: true, needBrew: true },
      "/Users/a",
    );
    const result = await executeDepsPlan(plan, sys);
    expect(result.ok).toBe(true);
    const brewCall = sys.execCalls.find((c) => c.command === "/bin/bash")!;
    expect(brewCall.args[1]).toStartWith('script="$(curl -fsSL ');
    expect(brewCall.args[1]).toContain('/bin/bash -c "$script"');
    expect(sys.pathRefreshes).toBe(1);
    expect(sys.execCalls.some((c) => c.command === "brew" && c.args.join(" ") === "install gh")).toBe(true);
  });

  test("安装失败的原因只取一行，去掉进度条", async () => {
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd, args) =>
        cmd === "winget" && args[0] === "install"
          ? { exitCode: 1, stdout: "  ██████▒▒▒  \n\u001b[31m安装程序哈希不匹配\u001b[0m\n", stderr: "" }
          : { exitCode: 0, stdout: "", stderr: "" },
    });
    const plan = planDeps(
      { platform: "windows", wingetInstalled: true, brewInstalled: false, miseInstalled: true, ghInstalled: false, miseShimsDir: "C:\\x", miseShimsEnabled: true, conflictingManagers: [] },
      { needMise: false, needGh: true },
      "C:\\Users\\a",
    );
    const result = await executeDepsPlan(plan, sys);
    expect(result.results[0]!.error).toBe("安装程序哈希不匹配（退出码 1）");
  });
});

describe("executeDepsPlan", () => {
  test("用户 PATH 是 REG_SZ 时写回仍用 REG_SZ；已有 %LOCALAPPDATA%\\mise\\shims 时认作已启用", async () => {
    const sz = createFakeSys({
      platform: "windows",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      registry: { [`${WINDOWS_USER_ENV_KEY}\\Path`]: "C:\\bin" },
      userEnvKinds: { Path: "String" },
      commands: () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const plan = planDeps(await detectDepsState(sz), { needMise: true, needGh: false }, sz.homeDir);
    await executeDepsPlan(plan, sz);
    expect(sz.userEnvWrites[0]?.kind).toBe("String");

    const already = createFakeSys({
      platform: "windows",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      registry: { [`${WINDOWS_USER_ENV_KEY}\\Path`]: "C:\\bin;%LOCALAPPDATA%\\mise\\shims" },
      commands: () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const state = await detectDepsState(already);
    expect(state.miseShimsEnabled).toBe(true);
    expect(planDeps(state, { needMise: true, needGh: false }, already.homeDir).actions).toEqual([]);
  });

  test("读取用户 PATH 失败时不写入、不备份", async () => {
    const sys = createFakeSys({ platform: "windows", commands: () => ({ exitCode: 0, stdout: "", stderr: "" }) });
    sys.readUserEnv = async () => {
      throw new Error("boom");
    };
    const result = await executeDepsPlan(
      { platform: "windows", actions: [{ kind: "enable-mise-shims", label: "x", detail: "", shimsDir: "C:\\s" }], alreadyReady: [], conflictingManagers: [], backupDir: "C:\\b" },
      sys,
    );
    expect(result.ok).toBe(false);
    expect(result.results[0]?.error).toContain("读取用户 PATH 失败：boom");
    expect(sys.userEnvWrites).toEqual([]);
    expect([...sys.files.keys()]).toEqual([]);
  });

  test("备份用户 PATH 失败时不修改 PATH", async () => {
    const fake = createFakeSys({ platform: "windows", registry: { "HKCU\\Environment\\Path": "C:\\a" } });
    const sys = { ...fake, writeFile: async () => { throw new Error("拒绝访问"); } };
    const plan = planDeps(
      { ...(await detectDepsState(sys)), miseInstalled: true },
      { needMise: true, needGh: false },
      sys.homeDir,
    );
    const result = await executeDepsPlan(plan, sys);
    expect(result.ok).toBe(false);
    expect(result.results[0]!.error).toBe("备份用户 PATH 失败，没有修改：拒绝访问");
    expect(fake.userEnvWrites).toEqual([]);
  });

  test("Windows：安装依赖、备份原用户 PATH，写入时保留 %变量% 和注册表类型", async () => {
    const original = "%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;%NVM_HOME%;C:\\Users\\alice\\bin";
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", USERPROFILE: "C:\\Users\\alice" },
      registry: { [`${WINDOWS_USER_ENV_KEY}\\Path`]: original },
      userEnvKinds: { Path: "ExpandString" },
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

    // 备份文件：注明类型和恢复方法，最后一行是原值（未展开）
    const pathStep = execResult.results[2]!;
    expect(pathStep.backupPath).toContain("user-path-20261221-231000.txt");
    const backup = await sys.readFile(pathStep.backupPath!);
    expect(backup).toContain("# 注册表类型：ExpandString（REG_EXPAND_SZ）");
    expect(backup.trimEnd().split("\n").at(-1)).toBe(original);

    // 写回：%变量% 原样保留，类型仍是 ExpandString，shims 追加在末尾
    expect(sys.userEnvWrites).toEqual([
      { name: "Path", value: `${original};C:\\Users\\alice\\AppData\\Local\\mise\\shims`, kind: "ExpandString" },
    ]);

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

  test("install-mise 失败时跳过 enable-mise-shims，不修改用户 PATH 也不生成备份", async () => {
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      registry: { [`${WINDOWS_USER_ENV_KEY}\\Path`]: "C:\\Users\\alice\\bin" },
      userEnvKinds: { Path: "ExpandString" },
      commands: (cmd, args) => {
        if (cmd === "winget" && args[0] === "--version") return { exitCode: 0, stdout: "v1.9.0\n", stderr: "" };
        if (cmd === "winget" && args[0] === "install" && args.includes("jdx.mise")) {
          return { exitCode: 1, stdout: "", stderr: "network error" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const state = await detectDepsState(sys);
    const plan = planDeps(state, { needMise: true, needGh: false }, sys.homeDir);
    const execResult = await executeDepsPlan(plan, sys);
    expect(execResult.ok).toBe(false);
    expect(execResult.results.map((r) => [r.action.kind, r.status])).toEqual([
      ["install-mise", "failed"],
      ["enable-mise-shims", "skipped"],
    ]);
    expect(sys.userEnvWrites).toEqual([]);

    // 输出要说明 PATH 没改，不能显示成「已存在，跳过」
    const text = formatDepsExecutionResult(execResult);
    expect(text).toContain("没有执行（mise 没装成功，没有修改 PATH）");
    expect(text).not.toContain("已存在，跳过");
  });

  test("newTerminalHint: false 时不显示「打开新终端」提示", () => {
    const result = {
      ok: true,
      needNewTerminal: true,
      results: [{ action: { kind: "install-gh" as const, label: "安装 GitHub CLI (gh)", detail: "" }, status: "done" as const }],
    };
    expect(formatDepsExecutionResult(result)).toContain("请打开一个新的终端窗口");
    expect(formatDepsExecutionResult(result, { newTerminalHint: false })).not.toContain("新的终端窗口");
  });
});
