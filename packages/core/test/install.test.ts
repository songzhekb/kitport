import { describe, expect, test } from "bun:test";
import type { ApplyPlan } from "../src/apply.ts";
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

test("formatInstallSummary：有失败时先说哪些没装好；有的没生效时只写真正能用的", () => {
  const step = (name: string, error?: string) => ({ step: { kind: "tool" as const, name, detail: "" }, status: error ? ("failed" as const) : ("done" as const), error });
  expect(formatInstallSummary({ results: [step("a"), step("b", "网络错误")] }, { usable: ["a 1.0.0"] })).toBe(
    [
      "✗ 1 项没装好，其余 1 项成功",
      "· b：网络错误",
      "处理好后重新运行 kp apply，已经装好的会自动跳过。",
      "打开新终端就能用，再运行 kp check 确认。",
    ].join("\n"),
  );
  const done = { results: [step("a"), step("b")] };
  expect(formatInstallSummary(done, { working: ["a"], confirmed: true })).toBe("✓ 完成\n打开新终端，就能用 a。");
  expect(formatInstallSummary(done, { working: [], confirmed: true })).toBe("✓ 完成");
  // 只改了 PATH、没有安装内容时，说明什么能用了
  expect(formatInstallSummary({ results: [] }, { usable: ["a 1.0.0"], confirmed: true })).toBe("✓ 完成，可以使用：a 1.0.0\n打开新终端就能用。");
});
