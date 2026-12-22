import { describe, expect, test } from "bun:test";
import { createFakeSys } from "@kitport/core";
import { resolve } from "node:path";
import { runCli } from "../src/main.ts";

const SCANNING = "正在扫描本机已安装的软件和运行环境…";

/** answer：每次提问的回答，按顺序取，用完后重复最后一个；true / false 相当于回车 / n */
function captureIO(answer: boolean | string[] = true) {
  const answers = Array.isArray(answer) ? [...answer] : [answer ? "" : "n"];
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  return {
    out,
    err,
    prompts,
    io: {
      out: (text: string) => out.push(text),
      err: (text: string) => err.push(text),
      ask: async (prompt: string) => {
        prompts.push(prompt);
        return answers.length > 1 ? answers.shift()! : answers[0]!;
      },
    },
  };
}

const GITHUB_OK_HTTP = {
  "https://github.com": { ok: true, status: 200, body: "" },
  "https://api.github.com": { ok: true, status: 200, body: "" },
  "https://release-assets.githubusercontent.com": { ok: true, status: 200, body: "" },
};

describe("CLI kp apply", () => {
  test("不加 --dry-run 时先展示依赖计划，用户取消则不改动电脑", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      files: { [filePath]: 'schema_version: 1\nruntimes:\n  node: "22.11.0"\n' },
      commands: { "winget --version": { exitCode: 0, stdout: "v1.9.0\n" } },
    });

    const { out, prompts, io } = captureIO(false);
    const code = await runCli(["apply", "./team.kit.yaml"], sys, io);
    expect(code).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(out.join("\n")).toContain("准备工作（安装下面的内容要用到）");
    expect(out.join("\n")).toContain("已取消，本机没有做任何改动");
    expect(sys.execCalls.some((c) => c.args[0] === "install")).toBe(false);
  });

  test("非交互终端且没加 --yes 时报错返回 1，不提问也不改动电脑", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      files: { [filePath]: 'schema_version: 1\nruntimes:\n  node: "22.11.0"\n' },
      commands: { "winget --version": { exitCode: 0, stdout: "v1.9.0\n" } },
    });
    const { err, prompts, io } = captureIO(true);
    const code = await runCli(["apply", "./team.kit.yaml"], sys, { ...io, isInteractive: () => false });
    expect(code).toBe(1);
    expect(prompts).toHaveLength(0);
    expect(err.join("\n")).toContain("当前不是交互终端");
    expect(err.join("\n")).toContain("kp apply ./team.kit.yaml --yes");
    expect(sys.execCalls.some((c) => c.args[0] === "install")).toBe(false);
    expect(sys.userEnvWrites).toEqual([]);
  });

  test("本地清单需要安装依赖但 GitHub 不通时立即停止，不改动电脑", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      http: {
        "https://github.com": { ok: false, error: "timed out", errorKind: "timeout" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://release-assets.githubusercontent.com": { ok: true, status: 200, body: "" },
      },
      files: { [filePath]: 'schema_version: 1\nruntimes:\n  node: "22.11.0"\n' },
      commands: { "winget --version": { exitCode: 0, stdout: "v1.9.0\n" } },
    });

    const { err, prompts, io } = captureIO(true);
    const code = await runCli(["apply", "./team.kit.yaml", "--yes"], sys, io);
    expect(code).toBe(1);
    expect(prompts).toHaveLength(0);
    expect(err.join("\n")).toContain("无法访问 GitHub");
    expect(sys.execCalls.some((c) => c.args[0] === "install")).toBe(false);
  });

  test("新电脑 --yes：装好 mise、刷新 PATH 后接着装运行环境，不提问", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    // 真实情况：winget 装好 mise 后，要刷新当前进程的 PATH 才能找到它
    let miseOnPath = false;
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      files: { [filePath]: 'schema_version: 1\nruntimes:\n  node: "22.11.0"\n' },
      onRefreshPath: () => {
        miseOnPath = true;
      },
      commands: (cmd) => {
        if (cmd === "winget") return { exitCode: 0, stdout: "", stderr: "" };
        if (cmd === "mise" && miseOnPath) return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, prompts, io } = captureIO(false);
    const code = await runCli(["apply", "./team.kit.yaml", "--yes"], sys, io);
    expect(code).toBe(0);
    expect(prompts).toHaveLength(0);
    expect(sys.pathRefreshes).toBeGreaterThanOrEqual(1);
    const miseCalls = sys.execCalls.filter((c) => c.command === "mise" && ["install", "use"].includes(c.args[0]!)).map((c) => c.args.join(" "));
    expect(miseCalls).toEqual(["install node@22.11.0", "use --global node@22.11.0"]);
    const text = out.join("\n");
    expect(text).toContain("原设置已备份到");
    expect(text).toContain("✓ 完成：1 项全部装好");
    expect(text).toContain("请打开一个新的终端窗口");
    expect(text).toContain("然后运行 kp check ./team.kit.yaml");
  });

  test("新电脑运行 kp apply github:... 且未装 gh 时：装好后刷新 PATH 仍找不到 gh，提示打开新终端并登录", async () => {
    // 例外情况：刷新 PATH 后仍然找不到 gh
    let ghInstalled = false;
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      commands: (cmd, args) => {
        if (cmd === "winget" && args[0] === "--version") return { exitCode: 0, stdout: "v1.9.0\n", stderr: "" };
        if (cmd === "winget" && args[0] === "install" && args.includes("GitHub.cli")) {
          ghInstalled = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "winget" && args[0] === "install" && args.includes("jdx.mise")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, err, prompts, io } = captureIO(true);
    const code = await runCli(["apply", "github:acme/team-env"], sys, io);
    // 还没按清单准备完，返回 1
    expect(code).toBe(1);
    expect(ghInstalled).toBe(true);
    // 只问了一次（只确认装 gh），也没有装 mise
    expect(prompts).toHaveLength(1);
    expect(sys.execCalls.some((c) => c.args.includes("jdx.mise"))).toBe(false);
    const text = out.join("\n");
    expect(text).toContain("要登录 GitHub，需要先安装");
    expect(text).toContain("  2. 运行 gh auth login 登录 GitHub");
    expect(text).toContain("  3. 重新运行 kp apply github:acme/team-env");
    // 不重复显示通用的「打开新终端」提示，也不误报「未安装 gh」
    expect(text).not.toContain("请打开一个新的终端窗口");
    expect(err.join("\n")).not.toContain("未安装 GitHub CLI");
    // GitHub 连通性只检查了一次（3 个地址）
    expect(sys.httpCalls.filter((c) => !c.url.includes("/repos/"))).toHaveLength(3);
  });

  test("所有依赖已就绪时直接跳过且不提问", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const shims = "C:\\Users\\alice\\AppData\\Local\\mise\\shims";
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      registry: { "HKCU\\Environment\\Path": shims },
      files: { [filePath]: 'schema_version: 1\nruntimes:\n  node: "22.11.0"\n' },
      commands: {
        "winget --version": { exitCode: 0, stdout: "v1.9.0\n" },
        "mise --version": { exitCode: 0, stdout: "2026.12.0\n" },
        "mise ls --json": { exitCode: 0, stdout: JSON.stringify({ node: [{ version: "22.11.0", installed: true, active: true }] }) },
        "node -v": { stdout: "v22.11.0\n" },
        "where node": { stdout: `${shims}\\node.exe\r\n` },
        "gh --version": { exitCode: 0, stdout: "gh 2.60.0\n" },
      },
    });

    const { out, prompts, io } = captureIO(false);
    const code = await runCli(["apply", "./team.kit.yaml"], sys, io);
    expect(code).toBe(0);
    expect(prompts).toHaveLength(0);
    expect(out.join("\n")).toContain("✓ 本机已经和清单一致");
    // 不需要下载任何东西：不检查网络，也不执行任何安装
    expect(sys.httpCalls).toEqual([]);
    expect(sys.execCalls.some((c) => c.args[0] === "install" || c.args[0] === "use")).toBe(false);
  });

  test("依赖已就绪时：一次确认后按 运行环境 → 工具 → 软件 的顺序安装，并备份 mise 全局配置", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const miseConfig = "C:\\Users\\alice\\.config\\mise\\config.toml";
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      registry: { "HKCU\\Environment\\Path": "C:\\Users\\alice\\AppData\\Local\\mise\\shims" },
      files: {
        [miseConfig]: '[tools]\nnode = "20"\n',
        [filePath]: [
          "schema_version: 1",
          "packages:",
          "  git: { winget: Git.Git }",
          "  zed: { winget: ZedIndustries.Zed }",
          "  mac-only: { cask: rectangle }",
          "runtimes:",
          '  java: ["zulu-21", "zulu-17"]',
          "tools:",
          '  "npm:pnpm": "9"',
          "",
        ].join("\n"),
      },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [{ PackageIdentifier: "Git.Git" }] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "mise" && args[0] === "ls") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (cmd === "winget" || cmd === "mise" || cmd === "gh") return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, err, prompts, io } = captureIO(true);
    const code = await runCli(["apply", "./team.kit.yaml"], sys, io);
    expect(code).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("回车  全部安装");
    const installs = sys.execCalls
      .filter((c) => ["install", "use"].includes(c.args[0]!))
      .map((c) => `${c.command} ${c.args.slice(0, 3).join(" ")}`);
    expect(installs).toEqual([
      "mise install java@zulu-21 java@zulu-17",
      "mise use --global java@zulu-21",
      "mise use --global npm:pnpm@9",
      "winget install --id ZedIndustries.Zed",
    ]);
    const backups = [...sys.files.keys()].filter((k) => k.includes("mise-config-"));
    expect(backups).toHaveLength(1);
    expect(await sys.readFile(backups[0]!)).toBe('[tools]\nnode = "20"\n');
    const text = out.join("\n");
    expect(text).toContain("✓ 完成：3 项全部装好（另有 1 项本来就装好了，1 项不适用于 Windows）");
    expect(text).toContain("已备份运行环境的全局配置");
    expect(err.join("\n")).toContain("[1/3] 正在安装 java zulu-21, zulu-17…");
  });

  test("一项失败不影响其他项；完成页列出原因并提示重新运行，退出码 1", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      env: { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      registry: { "HKCU\\Environment\\Path": "C:\\Users\\test\\AppData\\Local\\mise\\shims" },
      files: { [filePath]: "schema_version: 1\npackages:\n  zed: { winget: ZedIndustries.Zed }\n  git: { winget: Git.Git }\n" },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "winget" && args[0] === "install" && args.includes("ZedIndustries.Zed")) {
          return { exitCode: 1, stdout: "下载中\n  ████████\n安装程序哈希不匹配\n", stderr: "" };
        }
        if (cmd === "winget" || cmd === "gh" || cmd === "mise") return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, io } = captureIO(true);
    const code = await runCli(["apply", "./team.kit.yaml"], sys, io);
    expect(code).toBe(1);
    // zed 失败后 git 照样安装
    expect(sys.execCalls.some((c) => c.args[0] === "install" && c.args.includes("Git.Git"))).toBe(true);
    const text = out.join("\n");
    expect(text).toContain("完成：1 项成功，1 项失败");
    expect(text).toContain("✗ zed：安装程序哈希不匹配（退出码 1）");
    expect(text).toContain("处理好后重新运行 kp apply ./team.kit.yaml 即可，已经装好的会自动跳过");
  });

  test("清单内容已全装好、仅需把 mise shims 加入 PATH 时：不联网、提示准备依赖并保留新终端提示", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      registry: { "HKCU\\Environment\\Path": "C:\\Users\\alice\\bin" },
      files: { [filePath]: 'schema_version: 1\nruntimes:\n  node: "22.11.0"\n' },
      commands: {
        "winget --version": { exitCode: 0, stdout: "v1.9.0\n" },
        "gh --version": { exitCode: 0, stdout: "gh 2.60.0\n" },
        "mise --version": { exitCode: 0, stdout: "2026.12.0\n" },
        "mise ls --json": { exitCode: 0, stdout: JSON.stringify({ node: [{ version: "22.11.0", installed: true, active: true }] }) },
      },
    });

    const { out, prompts, io } = captureIO(true);
    const code = await runCli(["apply", "./team.kit.yaml"], sys, io);
    expect(code).toBe(0);
    expect(sys.httpCalls).toEqual([]);
    expect(prompts).toEqual(["\n继续？[Y/n] "]);
    const text = out.join("\n");
    expect(text).toContain("请打开一个新的终端窗口");
    expect(text).not.toContain("不需要安装任何东西");
  });

  test("mise 已装清单版本但当前生效的是其他版本时，kp apply 会执行切换默认版本", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      registry: { "HKCU\\Environment\\Path": "C:\\Users\\alice\\AppData\\Local\\mise\\shims" },
      files: { [filePath]: 'schema_version: 1\nruntimes:\n  node: "22.11.0"\n' },
      commands: (cmd, args) => {
        if (cmd === "mise" && args[0] === "ls") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              node: [
                { version: "20.10.0", installed: true, active: true },
                { version: "22.11.0", installed: true, active: false },
              ],
            }),
            stderr: "",
          };
        }
        if (cmd === "winget" || cmd === "gh" || cmd === "mise") return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, io } = captureIO(true);
    const code = await runCli(["apply", "./team.kit.yaml", "--yes"], sys, io);
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("已装好，只需设为默认版本");
    expect(sys.execCalls.some((c) => c.command === "mise" && c.args.join(" ") === "use --global node@22.11.0")).toBe(true);
  });

  test("mise 没装成功时：软件照装，运行环境说明是 mise 没装成功，不说「打开新终端」", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      env: { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      files: { [filePath]: 'schema_version: 1\npackages:\n  zed: { winget: ZedIndustries.Zed }\nruntimes:\n  node: "22.11.0"\n' },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "winget" && args.includes("jdx.mise")) return { exitCode: 1, stdout: "", stderr: "网络错误" };
        if (cmd === "winget" || cmd === "gh") return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, io } = captureIO(true);
    const code = await runCli(["apply", "./team.kit.yaml"], sys, io);
    expect(code).toBe(1);
    expect(sys.execCalls.some((c) => c.args.includes("ZedIndustries.Zed"))).toBe(true);
    const text = out.join("\n");
    expect(text).toContain("✗ node：mise 没装成功（见上方），这一项没有安装");
    expect(text).not.toContain("如果刚装好");
  });

  test("纯本地清单不需要 gh：没有 gh、也没有 winget 时不被拦下", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      env: { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      registry: { "HKCU\\Environment\\Path": "C:\\Users\\test\\AppData\\Local\\mise\\shims" },
      files: { [filePath]: 'schema_version: 1\nruntimes:\n  node: "22.11.0"\n' },
      commands: (cmd, args) => {
        if (cmd === "mise" && args[0] === "ls") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (cmd === "mise") return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true }; // 没有 gh、winget
      },
    });
    const { out, err, io } = captureIO(true);
    const code = await runCli(["apply", "./team.kit.yaml"], sys, io);
    expect(code).toBe(0);
    expect(err.join("\n")).not.toContain("未检测到 winget");
    expect(sys.execCalls.some((c) => c.args.includes("GitHub.cli"))).toBe(false);
    expect(out.join("\n")).toContain("✓ 完成：1 项全部装好");
  });

  test("本地清单 --dry-run 输出安装计划并返回 0", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      files: {
        [filePath]: `schema_version: 1
packages:
  git: { winget: Git.Git, brew: git }
  zed: { winget: ZedIndustries.Zed, cask: zed }
runtimes:
  node: "22.11.0"
`,
      },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [{ PackageIdentifier: "Git.Git" }] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, err, io } = captureIO();
    const code = await runCli(["apply", "./team.kit.yaml", "--dry-run"], sys, io);
    expect(code).toBe(0);
    expect(err).toEqual([SCANNING]);
    const text = out.join("\n");
    expect(text).toContain("已经装好，不用处理：git");
    expect(text).toContain("   1  node 22.11.0\n");
    expect(text).toContain("   2  zed（ZedIndustries.Zed）\n");
  });

  test("github: 清单先检查 GitHub 连通性，不通时立即停止", async () => {
    const sys = createFakeSys({
      http: {
        "https://github.com": { ok: false, error: "timed out", errorKind: "timeout" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://release-assets.githubusercontent.com": { ok: true, status: 200, body: "" },
      },
    });

    const { err, io } = captureIO();
    const code = await runCli(["apply", "github:acme/team-env", "--dry-run"], sys, io);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("无法访问 GitHub");
    expect(sys.execCalls).toEqual([]);
  });

  test("github: 清单连通时通过 gh 读取并输出计划", async () => {
    const sys = createFakeSys({
      platform: "windows",
      http: {
        "https://github.com": { ok: true, status: 200, body: "" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://release-assets.githubusercontent.com": { ok: true, status: 200, body: "" },
      },
      commands: async (cmd, args) => {
        if (cmd === "gh" && args[0] === "api") {
          return {
            exitCode: 0,
            stdout: 'schema_version: 1\npackages:\n  git: { winget: Git.Git }\n',
            stderr: "",
          };
        }
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, err, io } = captureIO();
    const code = await runCli(["apply", "github:acme/team-env", "--dry-run"], sys, io);
    expect(code).toBe(0);
    expect(err).toEqual([SCANNING]);
    expect(out.join("\n")).toContain("github:acme/team-env/kit.yaml");
    expect(out.join("\n")).toContain("   1  git（Git.Git）\n");
  });

  test("本地清单 extends GitHub 清单时，也先检查 GitHub 连通性", async () => {
    const filePath = resolve(process.cwd(), "my.kit.yaml");
    const sys = createFakeSys({
      files: { [filePath]: "schema_version: 1\nextends: github:acme/team-env\n" },
      http: {
        "https://github.com": { ok: false, error: "timed out", errorKind: "timeout" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://release-assets.githubusercontent.com": { ok: true, status: 200, body: "" },
      },
    });

    const { err, io } = captureIO();
    const code = await runCli(["apply", "./my.kit.yaml", "--dry-run"], sys, io);
    expect(code).toBe(1);
    const text = err.join("\n");
    expect(text).toContain("✗ 无法访问 GitHub（github.com：5 秒内无响应）");
    expect(text).toContain("重新运行  kp apply ./my.kit.yaml --dry-run");
    expect(text).not.toContain(SCANNING);
    expect(sys.execCalls).toEqual([]);
  });

  test("纯本地清单不检查 GitHub 连通性", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      files: { [filePath]: "schema_version: 1\n" },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    const { io } = captureIO();
    expect(await runCli(["apply", "./team.kit.yaml", "--dry-run"], sys, io)).toBe(0);
    expect(sys.httpCalls).toEqual([]);
  });

  test("扫描失败时在计划页顶部警告", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    // winget export 的参数里有临时文件路径，用函数形式模拟
    const sys = createFakeSys({
      platform: "windows",
      files: { [filePath]: 'schema_version: 1\npackages:\n  git: { winget: Git.Git }\nruntimes:\n  node: "22"\n' },
      commands: (cmd) => {
        if (cmd === "winget") return { exitCode: 1, stdout: "", stderr: "Failed to open source: winget\nmore detail" };
        if (cmd === "mise") return { exitCode: 1, stdout: "", stderr: "mise ERROR config file is broken" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, io } = captureIO();
    expect(await runCli(["apply", "./team.kit.yaml", "--dry-run"], sys, io)).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("⚠ 无法读取已安装的软件（winget export 失败，退出码 1：Failed to open source: winget）");
    expect(text).toContain("⚠ 无法读取已安装的运行环境和工具（mise ls 失败，退出码 1：mise ERROR config file is broken）");
    expect(text).toContain("以下结果可能不准确");
    expect(text).not.toContain("需要先安装 mise");
  });
});

describe("CLI kp apply：计划与提示", () => {
  const MISE_READY = JSON.stringify({ node: [{ version: "20.1.0", installed: true, active: true }] });

  test("macOS：mise 已装好、没有软件要用 brew 装时，不要求装 Homebrew", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "macos",
      env: { PATH: "/Users/test/.local/share/mise/shims" },
      http: { ...GITHUB_OK_HTTP, "https://ghcr.io/v2/": { ok: true, status: 401, body: "" } },
      files: { [filePath]: 'schema_version: 1\npackages:\n  git: { winget: Git.Git }\nruntimes:\n  node: "22"\n' },
      commands: { "mise --version": {}, "mise ls --json": { stdout: MISE_READY } },
    });
    const { out, prompts, io } = captureIO(false);
    await runCli(["apply", "./team.kit.yaml"], sys, io);
    expect(out.join("\n")).not.toContain("Homebrew");
    expect(out.join("\n")).toContain("共安装 1 项：node");
    expect(prompts).toHaveLength(1);
  });

  test("有软件要装但没有 winget：确认前就说明；地址含空格时提示的命令加引号", async () => {
    const filePath = resolve(process.cwd(), "my kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      http: GITHUB_OK_HTTP,
      files: { [filePath]: "schema_version: 1\npackages:\n  git: { winget: Git.Git }\n" },
    });
    const { out, err, io } = captureIO();
    const code = await runCli(["apply", "my kit.yaml"], sys, { ...io, isInteractive: () => false });
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("本机未检测到 winget");
    expect(err.join("\n")).toContain('kp apply "my kit.yaml" --yes');
  });

  test("没预料到的错误显示一行原因并返回 1，不抛出堆栈", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const fake = createFakeSys({ platform: "windows", files: { [filePath]: "schema_version: 1\n" } });
    const sys = { ...fake, readUserEnv: async () => { throw new Error("读不了注册表"); } };
    const { err, io } = captureIO();
    expect(await runCli(["apply", "./team.kit.yaml"], sys, io)).toBe(1);
    expect(err.at(-1)).toBe("✗ 出错了：读不了注册表");
  });

  // 真机测试（2026-12-22）遇到的情况：装好了 node，但系统 PATH 里的 nvm 排在前面
  const nvmSys = (installed: boolean) => {
    const shims = "C:\\Users\\alice\\AppData\\Local\\mise\\shims";
    let done = installed;
    return createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      registry: {
        "HKCU\\Environment\\Path": shims,
        "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\\Path": "C:\\nvm4w\\nodejs",
      },
      files: { [resolve(process.cwd(), "team.kit.yaml")]: 'schema_version: 1\nruntimes:\n  node: "22.11.0"\n' },
      commands: (cmd, args) => {
        const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
        if (cmd === "mise" && args[0] === "ls") return ok(done ? '{"node":[{"version":"22.11.0","installed":true,"active":true}]}' : "{}");
        if (cmd === "mise" && args[0] === "use") done = true;
        if (cmd === "mise") return ok();
        if (cmd === "node") return ok("v24.22.1\n");
        if (cmd === "where") return ok("C:\\nvm4w\\nodejs\\node.exe\r\n");
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
  };

  test("装好了但实际用的是 nvm 的版本：完成页只提醒，在「打开新终端」之前", async () => {
    const { out, io } = captureIO();
    expect(await runCli(["apply", "./team.kit.yaml"], nvmSys(false), io)).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("✓ 完成：1 项全部装好");
    expect(text).toContain("  node   清单 22.11.0，实际 24.22.1");
    expect(text).not.toContain("卸载");
    expect(text.indexOf("由 nvm 管理")).toBeLessThan(text.indexOf("请打开一个新的终端窗口"));
  });

  test("再次运行时不说「已经和清单一致」，与 kp check 的结论相同", async () => {
    const { out, io } = captureIO();
    expect(await runCli(["apply", "./team.kit.yaml"], nvmSys(true), io)).toBe(0);
    expect(out.join("\n")).not.toContain("已经和清单一致");
    expect(out.join("\n")).toContain("⚠ 提醒：1 项由 nvm 管理，版本和清单不同");
  });

  /** 新电脑：没有 gh，装好并刷新 PATH 后可用；login 决定 gh auth login 是否成功 */
  const newPc = (login: boolean) => {
    let installed = false;
    let onPath = false;
    let loggedIn = false;
    return createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      http: GITHUB_OK_HTTP,
      onRefreshPath: () => {
        onPath = installed;
      },
      commands: async (cmd, args) => {
        const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
        if (cmd === "winget" && args[0] === "install") installed = true;
        if (cmd === "winget") return ok("v1.9.0\n");
        if (cmd === "gh" && onPath) {
          if (args[1] === "login") loggedIn = login;
          if (args[1] === "status" || args[1] === "login") return { ...ok(), exitCode: loggedIn ? 0 : 1 };
          if (args[0] === "api") return ok("schema_version: 1\n");
          return ok("gh 2.106.1\n");
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
  };

  test("github: 清单，新电脑：装好 gh 后在当前终端登录，接着读清单，不用重新运行", async () => {
    const sys = newPc(true);
    const { out, io } = captureIO();
    expect(await runCli(["apply", "github:acme/team-env"], sys, io)).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("kitport 不会读取或保存你的密码和令牌");
    expect(text).toContain("✓ 已登录 GitHub");
    expect(text).toContain("✓ 本机已经和清单一致");
    expect(text).not.toContain("新终端");
    expect(JSON.parse(await sys.readFile("C:\\Users\\alice\\.kitport\\state.json"))).toEqual({
      lastManifest: "github:acme/team-env",
      installed: [{ kind: "gh" }, { kind: "login" }],
    });
  });

  test("登录没完成，或不是交互终端：说明怎么手动登录，返回 1，不继续安装", async () => {
    for (const interactive of [true, false]) {
      const sys = newPc(false);
      const { err, io } = captureIO();
      const code = await runCli(["apply", "github:acme/team-env", "--yes"], sys, { ...io, isInteractive: () => interactive });
      expect(code).toBe(1);
      expect(err.join("\n")).toContain("请先运行 gh auth login 登录 GitHub，再重新运行 kp apply github:acme/team-env");
      expect(sys.execCalls.some((c) => c.args[1] === "login")).toBe(interactive);
      expect(sys.execCalls.some((c) => c.args.includes("jdx.mise"))).toBe(false);
    }
  });

  /** mise 已就绪，要装 1 个运行环境和 2 个软件 */
  const mixed = () => {
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      http: GITHUB_OK_HTTP,
      registry: { "HKCU\\Environment\\Path": "C:\\Users\\alice\\AppData\\Local\\mise\\shims" },
      files: {
        [resolve(process.cwd(), "team.kit.yaml")]:
          'schema_version: 1\npackages:\n  git: { winget: Git.Git }\n  zed: { winget: ZedIndustries.Zed }\nruntimes:\n  node: "22"\n',
      },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") await sys.writeFile(args[2]!, JSON.stringify({ Sources: [] }));
        if (cmd === "mise" && args[0] === "ls") return { exitCode: 0, stdout: "{}", stderr: "" };
        // Git.Git：winget 说本来就装好了
        if (args[0] === "install" && args.includes("Git.Git")) return { exitCode: 0x2b, stdout: "", stderr: "" };
        if (cmd === "winget" || cmd === "mise") return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    return sys;
  };
  const installed = (sys: ReturnType<typeof mixed>) =>
    sys.execCalls.filter((c) => c.args[0] === "install").map((c) => (c.command === "mise" ? c.args[1] : c.args[2]));
  const records = async (sys: ReturnType<typeof mixed>) =>
    JSON.parse(await sys.readFile("C:\\Users\\alice\\.kitport\\state.json")).installed;

  test("审阅时输入编号跳过、输入 s 只装开发工具；看不懂时重新问，不会当作确认", async () => {
    const byNumber = mixed();
    const first = captureIO(["9", "abc", "3"]);
    expect(await runCli(["apply", "./team.kit.yaml"], byNumber, first.io)).toBe(0);
    expect(first.prompts).toHaveLength(3);
    expect(first.out.join("\n")).toContain("跳过：zed\n将安装：node、git");
    expect(installed(byNumber)).toEqual(["node@22", "Git.Git"]);

    for (const [args, answers] of [[[], ["s"]], [["--dev-only"], [""]]] as const) {
      const sys = mixed();
      expect(await runCli(["apply", "./team.kit.yaml", ...args], sys, captureIO([...answers]).io)).toBe(0);
      expect(installed(sys)).toEqual(["node@22"]);
    }

    const confused = mixed();
    expect(await runCli(["apply", "./team.kit.yaml"], confused, captureIO(["abc"]).io)).toBe(0);
    expect(installed(confused)).toEqual([]);
  });

  test("只记录真正装上的：winget 说本来就有的不记，避免 kp reset 误删", async () => {
    const sys = mixed();
    const { err, io } = captureIO();
    expect(await runCli(["apply", "./team.kit.yaml"], sys, io)).toBe(0);
    expect(await records(sys)).toEqual([
      { kind: "runtime", name: "node", version: "22" },
      { kind: "package", name: "ZedIndustries.Zed" },
    ]);
    expect(err).toContain("[1/3] node 22 ✓  （总进度 33%）");
    expect(err).toContain("[3/3] zed ✓  （总进度 100%）");
    expect(err.join("\n")).not.toMatch(/\d+ 秒/);
  });

  test("公开仓库的清单不需要 gh；owner/repo 可以省略 github:", async () => {
    const url = "https://api.github.com/repos/acme/team-env/contents/kit.yaml";
    const sys = createFakeSys({
      platform: "windows",
      http: { ...GITHUB_OK_HTTP, [url]: { ok: true, status: 200, body: "schema_version: 1\n" } },
    });
    const { out, prompts, io } = captureIO();
    expect(await runCli(["apply", "acme/team-env"], sys, io)).toBe(0);
    expect(prompts).toEqual([]);
    expect(out.join("\n")).toContain("清单：github:acme/team-env/kit.yaml");
    expect(sys.execCalls.some((c) => c.args[0] === "install")).toBe(false);
  });
});
