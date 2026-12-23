import { describe, expect, test } from "bun:test";
import type { ApplyPlan } from "../src/apply.ts";
import { wingetInstall } from "../src/common.ts";
import { createFakeSys } from "../src/fake-sys.ts";
import { executeInstallPlan, formatInstallSummary, listInstallSteps, miseGlobalConfigPath } from "../src/install.ts";
import { mergePathEntries } from "../src/sys.ts";

function makePlan(partial: Partial<ApplyPlan>): ApplyPlan {
  return {
    platform: "windows",
    sources: ["team.kit.yaml"],
    packages: [],
    runtimes: [],
    tools: [],
    needMise: false,
    needWinget: false,
    needBrew: false,
    warnings: [],
    ...partial,
  } as ApplyPlan;
}

describe("mergePathEntries", () => {
  test("新读到的条目在前；原进程独有的保留；忽略大小写和末尾斜杠去重", () => {
    const merged = mergePathEntries(
      ["C:\\Windows", "C:\\Users\\a\\AppData\\Local\\mise\\shims", ""],
      ["c:\\windows\\", "C:\\tmp\\session-only", "C:\\Windows"],
      ";",
    );
    expect(merged).toBe("C:\\Windows;C:\\Users\\a\\AppData\\Local\\mise\\shims;C:\\tmp\\session-only");
  });
});

describe("miseGlobalConfigPath", () => {
  test("默认 ~/.config/mise/config.toml，优先级：MISE_GLOBAL_CONFIG_FILE > MISE_CONFIG_DIR > XDG_CONFIG_HOME", () => {
    const sys = createFakeSys({ platform: "windows", homeDir: "C:\\Users\\a" });
    expect(miseGlobalConfigPath(sys)).toBe("C:\\Users\\a\\.config\\mise\\config.toml");
    const byDir = createFakeSys({ platform: "windows", homeDir: "C:\\Users\\a", env: { MISE_CONFIG_DIR: "D:\\mise-cfg" } });
    expect(miseGlobalConfigPath(byDir)).toBe("D:\\mise-cfg\\config.toml");
    const custom = createFakeSys({
      platform: "macos",
      homeDir: "/Users/a",
      env: { MISE_GLOBAL_CONFIG_FILE: "/etc/m.toml", MISE_CONFIG_DIR: "/ignored" },
    });
    expect(miseGlobalConfigPath(custom)).toBe("/etc/m.toml");
  });
});

describe("executeInstallPlan", () => {
  test("只列出要装的项；已装和不适用的不执行", () => {
    const plan = makePlan({
      packages: [
        { id: "git", status: "installed", installer: { kind: "winget", name: "Git.Git" } },
        { id: "zed", status: "install", installer: { kind: "winget", name: "ZedIndustries.Zed" } },
        { id: "rect", status: "unsupported" },
      ] as ApplyPlan["packages"],
      runtimes: [{ name: "node", wanted: ["22"], status: "mismatch" }] as ApplyPlan["runtimes"],
    });
    expect(listInstallSteps(plan).map((s) => s.name)).toEqual(["node", "zed"]);
  });

  test("mise 找不到时先刷新 PATH 再试；仍找不到就记为失败，不影响软件安装", async () => {
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\a",
      commands: (cmd) => (cmd === "winget" ? { exitCode: 0, stdout: "", stderr: "" } : { exitCode: -1, stdout: "", stderr: "", notFound: true }),
    });
    const plan = makePlan({
      packages: [{ id: "zed", status: "install", installer: { kind: "winget", name: "ZedIndustries.Zed" } }] as ApplyPlan["packages"],
      runtimes: [
        { name: "node", wanted: ["22"], status: "install" },
        { name: "java", wanted: ["zulu-21"], status: "install" },
      ] as ApplyPlan["runtimes"],
    });
    const result = await executeInstallPlan(plan, sys);
    expect(sys.pathRefreshes).toBe(1); // 只刷新一次，结果缓存
    expect(result.ok).toBe(false);
    expect(result.results.map((r) => [r.step.name, r.status])).toEqual([
      ["node", "failed"],
      ["java", "failed"],
      ["zed", "done"],
    ]);
    expect(result.results[0]!.error).toContain("找不到 mise");
  });

  test("失败原因取最后一行有用的输出，去掉进度条并遮住代理密码", async () => {
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd, args) => {
        if (cmd === "mise" && args[0] === "install") {
          return { exitCode: 1, stdout: "", stderr: "\x1b[31mfetching via http://u:secret@proxy:8080\x1b[0m\n  -\\|/  \n  █████▒▒▒  \n" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const plan = makePlan({ runtimes: [{ name: "node", wanted: ["22"], status: "install" }] as ApplyPlan["runtimes"] });
    const result = await executeInstallPlan(plan, sys, { proxyUrl: "http://u:secret@proxy:8080" });
    const err = result.results[0]!.error!;
    expect(err).not.toContain("secret");
    expect(err).toContain("fetching via");
    expect(err).toContain("退出码 1");
    // 代理传给了 mise；mise 固定在主目录运行（不受项目目录的 .mise.toml 影响）
    const call = sys.execCalls.find((c) => c.command === "mise" && c.args[0] === "install")!;
    expect(call.options?.env?.HTTPS_PROXY).toBe("http://u:secret@proxy:8080");
    expect(call.options?.cwd).toBe(sys.homeDir);
  });

  test("没有 mise 全局配置时不生成备份；install 成功但 use 失败时说明已安装", async () => {
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd, args) =>
        cmd === "mise" && args[0] === "use" ? { exitCode: 1, stdout: "", stderr: "permission denied" } : { exitCode: 0, stdout: "", stderr: "" },
    });
    const plan = makePlan({ runtimes: [{ name: "node", wanted: ["22"], status: "install" }] as ApplyPlan["runtimes"] });
    const result = await executeInstallPlan(plan, sys);
    expect(result.miseConfigBackup).toBeUndefined();
    expect(result.results[0]!.error).toBe("已安装，但设为默认版本失败：permission denied（退出码 1）");
  });
});

describe("安装结果判断", () => {
  const zed = makePlan({
    packages: [{ id: "zed", status: "install", installer: { kind: "winget", name: "ZedIndustries.Zed" } }] as ApplyPlan["packages"],
  });
  const node = makePlan({ runtimes: [{ name: "node", wanted: ["22"], status: "install" }] as ApplyPlan["runtimes"] });

  test("winget 说已经装好（退出码低 8 位为 0x2B / 0x61）算成功，其他非 0 算失败", async () => {
    for (const [exitCode, status] of [[0x2b, "done"], [0x61, "done"], [-1978335189, "done"], [1, "failed"], [-1, "failed"]] as const) {
      const sys = createFakeSys({
        platform: "windows",
        commands: (_, args) => ({ exitCode: args[0] === "install" ? exitCode : 0, stdout: "", stderr: "" }),
      });
      const result = await executeInstallPlan(zed, sys);
      expect({ exitCode, status: result.results[0]!.status }).toEqual({ exitCode, status });
    }
  });

  test("mise 失败时显示真正的原因，不是末尾的「Run with --verbose」", async () => {
    const stderr =
      "mise ERROR Failed to install core:node@99: HTTP 404\nmise ERROR Version: 2026.12.10 windows-x64 (2026-12-16)\nmise ERROR Run with --verbose or MISE_VERBOSE=1 for more information\n";
    const sys = createFakeSys({
      platform: "windows",
      commands: (_, args) => (args[0] === "install" ? { exitCode: 1, stdout: "", stderr } : { exitCode: 0, stdout: "", stderr: "" }),
    });
    const result = await executeInstallPlan(node, sys);
    expect(result.results[0]!.error).toBe("mise ERROR Failed to install core:node@99: HTTP 404（退出码 1）");
  });

  test("备份 mise 全局配置失败时不改配置，只记为这一项失败", async () => {
    const fake = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\a",
      files: { "C:\\Users\\a\\.config\\mise\\config.toml": "[tools]\n" },
      commands: () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const sys = { ...fake, writeFile: async () => { throw new Error("磁盘已满"); } };
    const result = await executeInstallPlan(node, sys);
    expect(result.results[0]!.error).toBe("备份运行环境的全局配置失败，没有改动：磁盘已满");
    expect(fake.execCalls.some((c) => c.args[0] === "use" || c.args[0] === "install")).toBe(false);
  });
});

describe("软件装到其他盘", () => {
  const appsRoot = "D:\\Apps";
  const one = (name = "Git.Git") =>
    makePlan({ packages: [{ id: "git", status: "install", installer: { kind: "winget", name } }] as ApplyPlan["packages"] });
  /** 模拟 winget；codes 是每次 install 的退出码，honors 表示软件支持换位置 */
  function machine({ codes = [0], honors = true, files = {} }: { codes?: number[]; honors?: boolean; files?: Record<string, string> } = {}) {
    let n = 0;
    const sys = createFakeSys({
      platform: "windows",
      files,
      commands: async (_, args) => {
        if (args[0] !== "install") return { exitCode: 0, stdout: "", stderr: "" };
        const exitCode = codes[n++] ?? 0;
        const at = args.indexOf("--location");
        if (exitCode === 0 && honors && at >= 0) await sys.writeFile(`${args[at + 1]}\\app.exe`, "bin");
        return { exitCode, stdout: "", stderr: "" };
      },
    });
    /** 每次 install 传的位置 */
    const locations = () =>
      sys.execCalls.filter((c) => c.args[0] === "install").map((c) => (c.args.includes("--location") ? c.args[c.args.indexOf("--location") + 1] : undefined));
    return { sys, locations };
  }

  test("每个软件装到自己的文件夹，装过去了就不标记", async () => {
    const plan = makePlan({
      packages: [
        { id: "git", status: "install", installer: { kind: "winget", name: "Git.Git" } },
        { id: "zed", status: "install", installer: { kind: "winget", name: "ZedIndustries.Zed" } },
      ] as ApplyPlan["packages"],
    });
    const { sys, locations } = machine();
    const result = await executeInstallPlan(plan, sys, { appsRoot });
    expect(locations().sort()).toEqual(["D:\\Apps\\git", "D:\\Apps\\zed"]);
    expect(result.results.map((r) => r.defaultLocation)).toEqual([undefined, undefined]);
  });

  test("XP 开头的商店软件照样传位置；9 开头的不传，并标记装在默认位置", async () => {
    const xp = machine();
    expect((await executeInstallPlan(one("XP89DCGQ3K6VLD"), xp.sys, { appsRoot })).results[0]!.defaultLocation).toBeUndefined();
    expect(xp.locations()).toEqual(["D:\\Apps\\git"]);
    const store = machine();
    expect((await executeInstallPlan(one("9NKSQGP7F2NH"), store.sys, { appsRoot })).results[0]!.defaultLocation).toBe(true);
    expect(store.locations()).toEqual([undefined]);
  });

  test("winget 说不支持换位置（0x59）时去掉位置重试一次", async () => {
    for (const code of [0x59, -1978335143]) {
      const { sys, locations } = machine({ codes: [code, 0] });
      const result = await executeInstallPlan(one(), sys, { appsRoot });
      expect(locations()).toEqual(["D:\\Apps\\git", undefined]);
      expect(result.results[0]).toMatchObject({ status: "done", fresh: true, defaultLocation: true });
    }
  });

  test("重试后仍失败就记为失败，不再试；其他错误（如用户取消）不重试", async () => {
    const again = machine({ codes: [0x59, 0x59] });
    const result = await executeInstallPlan(one(), again.sys, { appsRoot });
    expect(result.results[0]!.status).toBe("failed");
    expect(result.results[0]!.defaultLocation).toBeUndefined();
    expect(again.locations()).toHaveLength(2);
    const cancelled = machine({ codes: [0x0c] });
    expect((await executeInstallPlan(one(), cancelled.sys, { appsRoot })).results[0]!.error).toContain("已取消");
    expect(cancelled.locations()).toHaveLength(1);
  });

  test("装到当前用户时遇到 0x59：先去掉位置，仍按当前用户装；再失败才改用默认方式，也不再传位置", async () => {
    const run = async (codes: number[]) => {
      const { sys } = machine({ codes });
      let elevated = 0;
      await wingetInstall(sys, "Git.Git", { userScope: true, location: "D:\\Apps\\git", onElevate: () => elevated++, timeoutMs: 1000 });
      return { elevated, calls: sys.execCalls.map((c) => c.args.slice(c.args.indexOf("--accept-source-agreements") + 1).join(" ")) };
    };
    expect(await run([0x59, 0])).toEqual({ elevated: 0, calls: ["--scope user --location D:\\Apps\\git", "--scope user"] });
    expect(await run([0x59, 1, 0])).toEqual({ elevated: 1, calls: ["--scope user --location D:\\Apps\\git", "--scope user", ""] });
    expect(await run([1, 0])).toEqual({ elevated: 1, calls: ["--scope user --location D:\\Apps\\git", "--location D:\\Apps\\git"] });
  });

  test("winget 成功但文件夹里没有东西：标记装在默认位置", async () => {
    const { sys, locations } = machine({ honors: false });
    const result = await executeInstallPlan(one(), sys, { appsRoot });
    expect(locations()).toEqual(["D:\\Apps\\git"]);
    expect(result.results[0]).toMatchObject({ status: "done", defaultLocation: true });
  });

  test("文件夹里原来就有东西：不传位置，原来的文件不动", async () => {
    const { sys, locations } = machine({ files: { "D:\\Apps\\git\\我的笔记.txt": "a" } });
    const result = await executeInstallPlan(one(), sys, { appsRoot });
    expect(locations()).toEqual([undefined]);
    expect(result.results[0]!.defaultLocation).toBe(true);
    expect(await sys.readFile("D:\\Apps\\git\\我的笔记.txt")).toBe("a");
  });

  test("文件夹读不了：不影响安装，按没装过去处理", async () => {
    const readDir = async () => { throw new Error("拒绝访问"); };
    // 装之前就在、但看不了：不往里装
    const before = machine({ files: { "D:\\Apps\\git\\a.txt": "a" } });
    expect((await executeInstallPlan(one(), { ...before.sys, readDir }, { appsRoot })).results[0]).toMatchObject({ status: "done", defaultLocation: true });
    expect(before.locations()).toEqual([undefined]);
    // 装完后看不了
    const after = machine();
    expect((await executeInstallPlan(one(), { ...after.sys, readDir }, { appsRoot })).results[0]).toMatchObject({ status: "done", defaultLocation: true });
    expect(after.locations()).toEqual(["D:\\Apps\\git"]);
  });

  test("本来就装好的不标记", async () => {
    for (const code of [0x2b, 0x61]) {
      const { sys } = machine({ codes: [code] });
      const result = await executeInstallPlan(one(), sys, { appsRoot });
      expect(result.results[0]).toMatchObject({ status: "done", fresh: false });
      expect(result.results[0]!.defaultLocation).toBeUndefined();
    }
  });

  test("不传 appsRoot、或用 brew 安装时，命令不变，也不标记", async () => {
    const { sys } = machine();
    const result = await executeInstallPlan(one(), sys);
    expect(sys.execCalls.find((c) => c.args[0] === "install")!.args).toEqual([
      "install", "--id", "Git.Git", "-e", "--source", "winget", "--silent", "--accept-package-agreements", "--accept-source-agreements",
    ]);
    expect(result.results[0]).not.toHaveProperty("defaultLocation");
    const mac = createFakeSys({ platform: "macos", commands: () => ({ exitCode: 0, stdout: "", stderr: "" }) });
    const plan = makePlan({ platform: "macos", packages: [{ id: "git", status: "install", installer: { kind: "brew", name: "git" } }] as ApplyPlan["packages"] });
    expect((await executeInstallPlan(plan, mac, { appsRoot })).results[0]).not.toHaveProperty("defaultLocation");
    expect(mac.execCalls.at(-1)!.args).toEqual(["install", "git"]);
  });

  test("总结里列出装在默认位置的软件：在结论之后、下一步之前，不算失败", () => {
    const step = (name: string, defaultLocation?: boolean) => ({ step: { kind: "package" as const, name, detail: "" }, status: "done" as const, defaultLocation });
    expect(formatInstallSummary({ results: [step("a", true), step("b", true), step("c")] }, { confirmed: true })).toBe(
      ["✓ 安装完成", "这些软件没能换盘，装在默认位置：a、b", "请重新打开终端，再使用新装的命令。"].join("\n\n"),
    );
  });
});

test("formatInstallSummary：只装了图形软件时不提终端；开发类和不认识的软件照样提", () => {
  const step = (id: string) => ({ step: { kind: "package" as const, name: "x", detail: `winget: ${id}` }, status: "done" as const });
  expect(formatInstallSummary({ results: [step("Obsidian.Obsidian")] })).toBe("✓ 安装完成");
  for (const id of ["GitHub.cli", "Unknown.Tool"]) {
    expect(formatInstallSummary({ results: [step("Obsidian.Obsidian"), step(id)] })).toBe("✓ 安装完成\n\n请重新打开终端，再使用新装的命令。");
  }
});

test("formatInstallSummary：有失败时先说哪些没装好；有的没生效时只写真正能用的", () => {
  const step = (name: string, error?: string) => ({ step: { kind: "tool" as const, name, detail: "" }, status: error ? ("failed" as const) : ("done" as const), error });
  expect(formatInstallSummary({ results: [step("a"), step("b", "网络错误")] }, { usable: ["a 1.0.0"] })).toBe(
    [
      "✗ 1 项没装好，其余 1 项成功",
      "",
      "• b：网络错误",
      "",
      "处理好后重新运行 kp apply，已经装好的会自动跳过。",
      "",
      "请重新打开终端，再使用新装的命令。运行 kp check 可以确认是否正常。",
    ].join("\n"),
  );
  const done = { results: [step("a"), step("b")] };
  expect(formatInstallSummary(done, { working: ["a"], confirmed: true })).toBe("✓ 安装完成\n\n请重新打开终端，再使用 a。");
  expect(formatInstallSummary(done, { working: [], confirmed: true })).toBe("✓ 安装完成");
  // 只改了 PATH、没有安装内容时，说明什么能用了
  expect(formatInstallSummary({ results: [] }, { usable: ["a 1.0.0"], confirmed: true })).toBe("✓ 完成，可以使用：a 1.0.0\n\n请重新打开终端，再使用这些命令。");
});
