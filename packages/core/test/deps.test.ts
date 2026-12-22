import { describe, expect, test } from "bun:test";
import {
  appendWindowsPath,
  countInstallActions,
  createFakeSys,
  detectDepsState,
  executeDepsPlan,
  formatDepsProblems,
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

    expect(plan.actions[0]!.detail).toContain("GitHub 官方命令行工具");
    // 可能弹授权窗口的两项都要事先说明
    expect(plan.actions.slice(0, 2).every((a) => a.detail.includes("管理员权限"))).toBe(true);
    expect(plan.conflictingManagers).toEqual(["nvm"]);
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
      { platform: "macos", wingetInstalled: false, brewInstalled: false, miseInstalled: true, ghInstalled: false, miseShimsDir: "/Users/a/.local/share/mise/shims", miseShimsEnabled: true, pythonBlocked: false, conflictingManagers: [] },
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
      { platform: "windows", wingetInstalled: true, brewInstalled: false, miseInstalled: true, ghInstalled: false, miseShimsDir: "C:\\x", miseShimsEnabled: true, pythonBlocked: false, conflictingManagers: [] },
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

    expect(formatDepsProblems(execResult)).toBe("");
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
    const text = formatDepsProblems(execResult);
    expect(text).toContain("没有执行（mise 没装成功，没有修改 PATH）");
    expect(text).not.toContain("已存在，跳过");
  });
});

describe("开发环境装到其他盘", () => {
  const DIR = "D:\\Dev\\mise";
  const LOCAL = "C:\\Users\\alice\\AppData\\Local";
  const DEFAULT_SHIMS = `${LOCAL}\\mise\\shims`;
  const REQ = { needMise: true, needGh: false, miseDataDir: DIR };

  /** 还没装 mise 的电脑；installExit 是 winget install 的退出码 */
  const fresh = (options: { installExit?: number; env?: Record<string, string>; saved?: string; path?: string } = {}) =>
    createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: LOCAL, ...options.env },
      registry: {
        [`${WINDOWS_USER_ENV_KEY}\\Path`]: options.path ?? "C:\\bin",
        ...(options.saved ? { [`${WINDOWS_USER_ENV_KEY}\\MISE_DATA_DIR`]: options.saved } : {}),
      },
      commands: (cmd, args) =>
        cmd === "winget"
          ? { exitCode: args[0] === "install" ? (options.installExit ?? 0) : 0, stdout: "", stderr: "" }
          : { exitCode: -1, stdout: "", stderr: "", notFound: true },
    });
  const makePlan = async (sys: ReturnType<typeof fresh>, req = REQ) => planDeps(await detectDepsState(sys), req, sys.homeDir);
  const summary = (r: Awaited<ReturnType<typeof executeDepsPlan>>) => r.results.map((s) => [s.action.kind, s.status, s.fresh ?? false]);

  test("先设位置再装 mise，shims 用新位置；同一次运行里马上生效", async () => {
    const sys = fresh();
    const plan = await makePlan(sys);
    expect(plan.actions.map((a) => a.label)).toEqual([`开发环境装到 ${DIR}`, "mise", `把 ${DIR}\\shims 加入用户 PATH`]);
    expect(countInstallActions(plan)).toBe(1);

    const result = await executeDepsPlan(plan, sys);
    expect(summary(result)).toEqual([
      ["set-mise-dir", "done", true],
      ["install-mise", "done", true],
      ["enable-mise-shims", "done", true],
    ]);
    expect(sys.userEnvWrites).toEqual([
      { name: "MISE_DATA_DIR", value: DIR, kind: "String" },
      { name: "Path", value: `C:\\bin;${DIR}\\shims`, kind: "ExpandString" },
    ]);
    expect(resolveMiseShimsDir(sys)).toBe(`${DIR}\\shims`);
    expect(sys.userEnvRemovals).toEqual([]);
  });

  test("PATH 里留着默认位置的 shims 时，仍会加上新位置", async () => {
    const plan = await makePlan(fresh({ path: DEFAULT_SHIMS }));
    expect(plan.actions.at(-1)?.shimsDir).toBe(`${DIR}\\shims`);
  });

  test("没选其他盘、已有 mise、不需要 mise、不是 Windows：都不设位置", async () => {
    const state = await detectDepsState(fresh());
    const kinds = (s: typeof state, req: Parameters<typeof planDeps>[1]) => planDeps(s, req, "C:\\Users\\alice").actions.map((a) => a.kind);
    expect(kinds(state, { needMise: true, needGh: false })).toEqual(["install-mise", "enable-mise-shims"]);
    expect(kinds({ ...state, miseInstalled: true }, REQ)).toEqual(["enable-mise-shims"]);
    expect(kinds(state, { ...REQ, needMise: false })).toEqual([]);
    expect(kinds({ ...state, platform: "macos", brewInstalled: true }, REQ)).toEqual(["install-mise", "enable-mise-shims"]);
  });

  test("已经设过 MISE_DATA_DIR 时不改，包括当前终端还没更新的情况", async () => {
    for (const sys of [fresh({ env: { MISE_DATA_DIR: "E:\\mise" } }), fresh({ saved: "E:\\mise" })]) {
      const plan = await makePlan(sys);
      expect(plan.actions.map((a) => a.kind)).toEqual(["install-mise", "enable-mise-shims"]);
      expect(plan.actions[1]?.shimsDir).toBe("E:\\mise\\shims");
      expect(sys.env("MISE_DATA_DIR")).toBe("E:\\mise");
      expect(sys.userEnvWrites).toEqual([]);
    }
  });

  test("位置没设成：退回默认位置，PATH 里不会出现 D 盘", async () => {
    const sys = fresh();
    const write = sys.writeUserEnv;
    sys.writeUserEnv = async (name, value, kind) => {
      if (name === "MISE_DATA_DIR") throw new Error("拒绝访问");
      return write(name, value, kind);
    };
    const result = await executeDepsPlan(await makePlan(sys), sys);
    expect(summary(result)).toEqual([
      ["set-mise-dir", "failed", false],
      ["install-mise", "done", true],
      ["enable-mise-shims", "done", true],
    ]);
    expect(sys.env("MISE_DATA_DIR")).toBeUndefined();
    expect(sys.userEnvWrites.map((w) => w.value)).toEqual([`C:\\bin;${DEFAULT_SHIMS}`]);
    expect(result.results[2]!.action.label).toBe(`把 ${DEFAULT_SHIMS} 加入用户 PATH`);
    expect(formatDepsProblems(result)).toBe(`✗ 开发环境装到 ${DIR}：没有设成，改用默认位置（拒绝访问）`);
  });

  test("mise 没装成功：撤销位置设置，不改 PATH", async () => {
    const sys = fresh({ installExit: 1 });
    const result = await executeDepsPlan(await makePlan(sys), sys);
    expect(summary(result)).toEqual([
      ["set-mise-dir", "skipped", false],
      ["install-mise", "failed", false],
      ["enable-mise-shims", "skipped", false],
    ]);
    expect(result.needNewTerminal).toBe(false);
    expect(sys.userEnvRemovals).toEqual(["MISE_DATA_DIR"]);
    expect(sys.env("MISE_DATA_DIR")).toBeUndefined();
    expect(sys.userEnvWrites.map((w) => w.name)).toEqual(["MISE_DATA_DIR"]);
    expect(formatDepsProblems(result)).toContain(`— 开发环境装到 ${DIR}：没有执行（mise 没装成功）`);
  });

  test("撤销失败时仍算设过，留给 kp reset 处理", async () => {
    const sys = fresh({ installExit: 1 });
    sys.removeUserEnv = async () => {
      throw new Error("拒绝访问");
    };
    const result = await executeDepsPlan(await makePlan(sys), sys);
    expect(summary(result)[0]).toEqual(["set-mise-dir", "done", true]);
  });

  test("winget 说 mise 早就装过：位置不变，shims 用默认位置", async () => {
    const sys = fresh({ installExit: 0x2b });
    const result = await executeDepsPlan(await makePlan(sys), sys);
    expect(summary(result)).toEqual([
      ["set-mise-dir", "skipped", false],
      ["install-mise", "done", false],
      ["enable-mise-shims", "done", true],
    ]);
    expect(sys.env("MISE_DATA_DIR")).toBeUndefined();
    expect(sys.userEnvWrites.at(-1)?.value).toBe(`C:\\bin;${DEFAULT_SHIMS}`);
  });
});
