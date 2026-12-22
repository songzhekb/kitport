import { describe, expect, test } from "bun:test";
import { createFakeSys } from "@kitport/core";
import { resolve } from "node:path";
import { runCli } from "../src/main.ts";

// 真机反馈（2026-12-22）：Windows 自带的假 python 排在 mise 前面，装好了也用不到
const HOME = "C:\\Users\\alice";
const APPS = `${HOME}\\AppData\\Local\\Microsoft\\WindowsApps`;
const SHIMS = `${HOME}\\AppData\\Local\\mise\\shims`;
const RAW_APPS = "%LOCALAPPDATA%\\Microsoft\\WindowsApps";
const USER = "HKCU\\Environment\\Path";
const SYSTEM = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\\Path";
const MANIFEST = resolve(process.cwd(), "team.kit.yaml"); // 各系统都是绝对路径

/** 按 PATH 顺序找 python 的电脑；store：fake = 自带的占位程序，real = 真从微软商店装的 */
function pc(options: { user?: string; system?: string; store?: "fake" | "real"; installed?: boolean } = {}) {
  let installed = options.installed ?? false;
  const system = options.system ?? "C:\\Windows";
  let path = "";
  const latest = () => {
    const user = sys.userEnvWrites.at(-1)?.value ?? options.user ?? `${RAW_APPS};%NVM_HOME%;C:\\bin`;
    return `${system};${user}`.replace("%LOCALAPPDATA%", `${HOME}\\AppData\\Local`);
  };
  const sys = createFakeSys({
    platform: "windows",
    homeDir: HOME,
    env: { LOCALAPPDATA: `${HOME}\\AppData\\Local` },
    http: Object.fromEntries(
      ["https://github.com", "https://api.github.com", "https://release-assets.githubusercontent.com"].map((u) => [u, { ok: true, status: 200, body: "" }]),
    ),
    registry: { [USER]: options.user ?? `${RAW_APPS};%NVM_HOME%;C:\\bin`, [SYSTEM]: system },
    files: { [MANIFEST]: 'schema_version: 1\nruntimes:\n  python: "3.12"\n' },
    // 和真实情况一样：改了注册表后，要刷新才会用新的 PATH
    onRefreshPath: () => {
      path = latest();
    },
    commands: (cmd, args) => {
      path ||= latest();
      const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
      const found = path.split(";").flatMap((d) => (d === APPS ? [APPS] : d === SHIMS && installed ? [SHIMS] : []));
      if (cmd === "where" && args[0] === "python") return found.length > 0 ? ok(found.map((d) => `${d}\\python.exe`).join("\r\n")) : { ...ok(), exitCode: 1 };
      if (cmd === "python") {
        if (found[0] === SHIMS) return ok("Python 3.12.16\n");
        return options.store === "real" ? ok("Python 3.12.9\n") : { exitCode: 49, stdout: "", stderr: "Python " };
      }
      if (cmd === "mise" && args[0] === "ls") return ok(installed ? '{"python":[{"version":"3.12.16","installed":true,"active":true}]}' : "{}");
      if (cmd === "mise" && args[0] === "install") installed = true;
      if (cmd === "mise" && args[0] === "uninstall") installed = false;
      return ["mise", "winget", "cmd"].includes(cmd) ? ok() : { exitCode: -1, stdout: "", stderr: "", notFound: true };
    },
  });
  return sys;
}

async function run(sys: ReturnType<typeof pc>, args: string[], answers: string[] = []) {
  const out: string[] = [];
  const prompts: string[] = [];
  const io = {
    out: (t: string) => out.push(t),
    err: () => {},
    ask: async (p: string) => {
      prompts.push(p);
      return answers.shift() ?? "";
    },
  };
  const code = await runCli(args, sys, io);
  return { code, prompts, out: out.join("\n") };
}

describe("Windows 自带的假 python", () => {
  test("安装时一起处理，只确认一次；装完直接说能用；nvm 等的先后不变；kp reset 恢复原样", async () => {
    const sys = pc();
    const { code, prompts, out } = await run(sys, ["apply", MANIFEST]);
    expect(code).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(out).toContain("会修改用户 PATH");
    expect(sys.userEnvWrites.at(-1)!.value).toBe(`%NVM_HOME%;C:\\bin;${SHIMS};${RAW_APPS}`);
    expect(out).toContain("✓ 完成，可以使用：python 3.12.16");
    expect(out).not.toContain("kp check");
    // 改了两次 PATH：两份备份都在，最早的那份是原始内容
    const backups = [...sys.files.keys()].filter((k) => k.includes("user-path-")).sort((a, b) => a.length - b.length);
    expect(backups).toHaveLength(2);
    expect((await sys.readFile(backups[0]!)).trimEnd().split("\n").at(-1)).toBe(`${RAW_APPS};%NVM_HOME%;C:\\bin`);

    expect((await run(sys, ["reset"], ["a", "yes"])).code).toBe(0);
    expect(sys.userEnvWrites.at(-1)!.value).toBe(`${RAW_APPS};%NVM_HOME%;C:\\bin`);
  });

  test("以前装好但被挡住：kp check 让用户运行 kp apply，运行后就能用；再检查正常", async () => {
    const sys = pc({ user: `${RAW_APPS};${SHIMS}`, installed: true });
    const before = await run(sys, ["check", MANIFEST]);
    expect(before.code).toBe(1);
    expect(before.out).toContain(`运行 kp apply ${MANIFEST} 让 python 命令使用 kitport 安装的版本`);
    expect(before.out).not.toContain("应用执行别名");
    expect((await run(sys, ["apply"])).out).toContain("✓ 完成，可以使用：python 3.12.16");
    expect((await run(sys, ["check"])).code).toBe(0);
  });

  test("顺序已经调好、只是当前终端没更新：提示打开新终端，不反复让用户运行 kp apply", async () => {
    const sys = pc({ user: `${RAW_APPS};${SHIMS}`, installed: true });
    await run(sys, ["check", MANIFEST]); // 当前终端记住了旧的 PATH
    await sys.writeUserEnv("Path", `${SHIMS};${RAW_APPS}`, "ExpandString");
    const { out } = await run(sys, ["check"]);
    expect(out).toContain("请打开新终端再试");
    expect(out).not.toContain("Windows 自带");
  });

  test("写在系统 PATH 里：不改，装完说明并帮忙打开设置；回答 n 或加 --yes 时不打开", async () => {
    const opened = (sys: ReturnType<typeof pc>) => sys.execCalls.some((c) => c.args.includes("ms-settings:advanced-apps"));
    for (const [args, answers, expected] of [[[], ["", ""], true], [[], ["", "n"], false], [["--yes"], [], false]] as const) {
      const sys = pc({ system: `C:\\Windows;${APPS}`, user: "C:\\bin" });
      const { out } = await run(sys, ["apply", MANIFEST, ...args], [...answers]);
      expect(sys.userEnvWrites.map((w) => w.value)).toEqual([`C:\\bin;${SHIMS}`]);
      expect(out).toContain("关闭 python.exe、python3.exe");
      expect(opened(sys)).toBe(expected);
    }
  });

  test("真从微软商店装的 python：不调整顺序", async () => {
    const sys = pc({ store: "real" });
    const { out } = await run(sys, ["apply", MANIFEST]);
    expect(out).not.toContain("假 python");
    expect(sys.userEnvWrites.map((w) => w.value)).toEqual([`${RAW_APPS};%NVM_HOME%;C:\\bin;${SHIMS}`]);
  });
});

test("真机场景：nvm + 假 python，只装 python。整个输出逐字对照，防止又变长", async () => {
  const shims = `${RAW_APPS};${SHIMS}`;
  const base = pc({ user: shims });
  let python = false;
  const sys = Object.assign(Object.create(base), {
    exec: async (cmd: string, args: string[] = [], o = {}) => {
      if (cmd === "winget" && args[0] === "export") await base.writeFile(args[2]!, JSON.stringify({ Sources: [] }));
      if (cmd === "node") return { exitCode: 0, stdout: "v24.22.1\n", stderr: "" };
      if (cmd === "where" && args[0] === "node") return { exitCode: 0, stdout: "C:\\nvm4w\\nodejs\\node.exe\r\n", stderr: "" };
      if (cmd === "mise" && args[0] === "install") python = true;
      if (cmd === "mise" && args[0] === "ls") {
        const v = (version: string) => [{ version, installed: true, active: true }];
        return { exitCode: 0, stdout: JSON.stringify({ node: v("22.11.0"), ...(python ? { python: v("3.12.16") } : {}) }), stderr: "" };
      }
      return base.exec(cmd, args, o);
    },
  });
  await sys.writeFile(MANIFEST, 'schema_version: 1\nruntimes:\n  node: "22.11.0"\n  python: "3.12"\n');
  const lines: string[] = [];
  const io = {
    out: (t: string) => lines.push(t),
    err: (t: string) => lines.push(t),
    status: () => {},
    ask: async (p: string) => (lines.push(p), ""),
  };
  expect(await runCli(["apply", MANIFEST], sys, io)).toBe(0);
  expect(lines.join("\n")).toBe(
    [
      "清单：team.kit.yaml",
      "",
      "要安装：",
      "   1  python 3.12",
      "",
      "会修改用户 PATH",
      "",
      "回车安装，n 取消：",
      "",
      "[1/1] python 3.12 ✓",
      "",
      "✓ 完成，可以使用：python 3.12.16",
      "",
      "⚠ node 正在用 nvm 的 24.22.1；清单的 22.11.0 已装好，但没有生效",
      "",
      "打开新终端就能用。",
      `改动前的设置备份在 ${HOME}\\.kitport\\backups`,
    ].join("\n"),
  );
});
