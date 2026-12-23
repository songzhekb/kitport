import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { createFakeSys } from "@kitport/core";
import { runCli } from "../src/main.ts";
import { checkLines } from "../src/check-view.ts";
import { accent, green, paint } from "../src/screen.ts";
import { createProgressView, fitPage } from "../src/views.ts";
import { fakeScreen } from "./fake-screen.ts";

const HOME = "C:\\Users\\alice";
const MANIFEST = resolve(process.cwd(), "team.kit.yaml");
const OK = { ok: true, status: 200, body: "" };

/** 新电脑：没有 mise；清单里有两个开发工具、两个软件 */
function machine(options: { failing?: string; manifest?: string; nvm?: boolean; offline?: boolean } = {}) {
  let miseOnPath = false;
  const sys = createFakeSys({
    platform: "windows",
    homeDir: HOME,
    env: { LOCALAPPDATA: `${HOME}\\AppData\\Local` },
    http: { "https://github.com": options.offline ? { ok: false, error: "x", errorKind: "timeout" } : OK, "https://api.github.com": OK, "https://release-assets.githubusercontent.com": OK },
    files: {
      [MANIFEST]:
        options.manifest ??
        'schema_version: 1\nruntimes:\n  node: "22.11.0"\ntools:\n  "npm:pnpm": "9"\npackages:\n  zed: { winget: ZedIndustries.Zed }\n  jq: { winget: jqlang.jq }\n',
    },
    onRefreshPath: () => void (miseOnPath = true),
    commands: async (cmd, args) => {
      const ok = { exitCode: 0, stdout: "", stderr: "" };
      if (options.nvm && cmd === "node") return { ...ok, stdout: "v20.11.0\n" };
      if (options.nvm && cmd === "where" && args[0] === "node") return { ...ok, stdout: "C:\\nvm4w\\nodejs\\node.exe\r\n" };
      if (cmd === "winget" && args[0] === "export") await sys.writeFile(args[2]!, JSON.stringify({ Sources: [] }));
      if (args[0] === "install" && options.failing && args.includes(options.failing)) return { exitCode: 1, stdout: "安装程序哈希不匹配\n", stderr: "" };
      if (cmd === "winget" || (cmd === "mise" && miseOnPath)) return ok;
      return { exitCode: -1, stdout: "", stderr: "", notFound: true };
    },
  });
  return sys;
}

async function run(sys: ReturnType<typeof machine>, input: string, options: { args?: string[]; interactive?: boolean; rows?: number } = {}) {
  const fake = fakeScreen(input, options.rows);
  const out: string[] = [];
  const io = {
    out: (t: string) => out.push(t),
    err: (t: string) => out.push(t),
    isInteractive: () => options.interactive ?? true,
    ask: async () => {
      throw new Error("有画面时不应该再用文字提问");
    },
    screen: fake.screen,
  };
  const code = await runCli(["apply", "./team.kit.yaml", ...(options.args ?? [])], sys, io);
  const installs = sys.execCalls
    .filter((c) => c.args[0] === "install" || c.args[0] === "use")
    .map((c) => (c.command === "winget" ? c.args[2]! : c.args.at(-1)!));
  return { ...fake, code, installs, out: out.join("\n") };
}

/** 每行的标记和名称，如「✓ node」 */
const marks = (frame: string) => frame.trim().split("\n").map((l) => l.trim().split(/\s+/).slice(0, 2).join(" "));

describe("kp apply 的勾选画面", () => {
  test("默认全部勾选，回车就安装；准备工作和内容连成一个列表，结束后每项留一行结果", async () => {
    const { code, frames, kept, installs, out, busy } = await run(machine(), "\r");
    expect(frames[0]!.split("\n").map((l) => l.trimEnd())).toEqual([
      `  选择要安装的内容   清单  ${MANIFEST.split(/[\\/]/).at(-1)}`,
      "  开发工具",
      "❯ ● node   22.11.0",
      "  ● pnpm   9",
      "  软件（弹出管理员授权时请选「是」）",
      "  ● Zed    ZedIndustries.Zed",
      "  ● jq     jqlang.jq",
      "",
      "  • 会先安装需要用到的 mise",
      "  • 会修改用户 PATH",
      "  已选 4 项",
      "  ↑↓ 移动   空格 勾选   回车 安装   q 取消",
    ]);
    expect(code).toBe(0);
    expect(installs).toEqual(["jdx.mise", "node@22.11.0", "node@22.11.0", "npm:pnpm@9", "ZedIndustries.Zed", "jqlang.jq"]);
    expect(kept).toHaveLength(1);
    expect(marks(kept[0]!)).toEqual(["✓ mise", "✓ node", "✓ pnpm", "✓ Zed", "✓ jq"]);
    expect(out).toContain("✓ 安装完成");
    // 安装进度不显示已用时间（见 PLAN.md）
    expect(kept[0]).not.toMatch(/\d+\.\ds/);
    // 每页最多空一行，不在开头
    for (const f of [...frames, ...kept]) {
      expect(f).not.toStartWith("\n");
      expect(f.trimEnd().split("\n").filter((l) => l.trim() === "").length).toBeLessThanOrEqual(1);
    }
    // 画面上有了，不再输出编号清单
    expect(out).not.toContain("1. node");
    expect(busy).toContain("正在扫描本机…");
  });

  test("取消时什么都不装", async () => {
    for (const input of ["q", "Q", "\x1b", "\x03", "", " q"]) {
      const sys = machine();
      const { code, installs, out } = await run(sys, input);
      expect(code).toBe(0);
      expect(installs).toEqual([]);
      expect(sys.userEnvWrites).toEqual([]);
      expect(out).toContain("已取消，本机没有改动");
    }
  });

  test("本机在用 nvm 的其他版本：默认不勾选；--yes 照清单装", async () => {
    const { frames, installs } = await run(machine({ nvm: true }), "\r");
    expect(frames[0]).toMatch(/○ node +22\.11\.0，本机在用 nvm 的 20\.11\.0，装了也不会生效\n +● pnpm/);
    expect(installs).not.toContain("node@22.11.0");
    expect((await run(machine({ nvm: true }), "", { args: ["--yes"] })).installs).toContain("node@22.11.0");
  });

  test("连不上 GitHub：开发环境默认不勾选，只装软件；--yes 仍然报错停下", async () => {
    const { code, frames, installs } = await run(machine({ offline: true }), "\r");
    expect(frames[0]).toContain("现在连不上 GitHub，开发环境装不了");
    expect(frames[0]).toContain("○ node");
    expect(installs).toEqual(["ZedIndustries.Zed", "jqlang.jq"]);
    expect(code).toBe(0);
    const yes = await run(machine({ offline: true }), "", { args: ["--yes"] });
    expect(yes).toMatchObject({ code: 1, installs: [] });
  });

  test("取消勾选所有开发工具后，不再装 mise、不改 PATH，说明也跟着变", async () => {
    const sys = machine();
    const { installs, frames } = await run(sys, " \x1b[B \r");
    expect(installs).toEqual(["ZedIndustries.Zed", "jqlang.jq"]);
    expect(sys.userEnvWrites).toEqual([]);
    const last = frames.filter((f) => f.includes("选择要安装的内容")).at(-1)!;
    expect(last).toContain("已选 2 项");
    expect(last).not.toContain("mise");
    expect(last).not.toContain("PATH");
  });

  test("全部取消勾选时不能往下走", async () => {
    const sys = machine({ manifest: "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n" });
    const { installs, frames } = await run(sys, " \r");
    expect(installs).toEqual([]);
    expect(frames.at(-1)).toContain("还没有勾选");
  });

  test("一项失败时标 ✗，其他照常安装；原因写在完成页", async () => {
    const { code, kept, out } = await run(machine({ failing: "ZedIndustries.Zed" }), "\r");
    expect(code).toBe(1);
    expect(marks(kept[0]!)).toEqual(["✓ mise", "✓ node", "✓ pnpm", "✗ Zed", "✓ jq"]);
    expect(out).toContain("• Zed：安装程序哈希不匹配");
  });

  test("mise 没装成功：它的错误在进度画面结束后才输出", async () => {
    const { code, kept, out } = await run(machine({ failing: "jdx.mise" }), "\r");
    expect(code).toBe(1);
    expect(marks(kept[0]!)).toEqual(["✗ mise", "✗ node", "✗ pnpm", "✓ Zed", "✓ jq"]);
    expect(out).toContain("安装程序哈希不匹配");
  });

  test("--yes 不出现勾选页，但仍说明会改什么；不能输入时列出清单并提示加 --yes", async () => {
    const yes = await run(machine(), "", { args: ["--yes"] });
    expect(yes.code).toBe(0);
    expect(yes.frames.join("\n")).not.toContain("选择要安装的内容");
    expect(yes.out).toContain("会修改用户 PATH");
    const piped = await run(machine(), "", { interactive: false });
    expect(piped.code).toBe(1);
    expect(piped.installs).toEqual([]);
    expect(piped.out).toContain("1. node 22.11.0");
    expect(piped.out).toContain("--yes");
  });

  test("窗口很矮时不超过窗口高度，光标所在的行始终看得到", async () => {
    for (const rows of [6, 9, 14]) {
      const { frames } = await run(machine(), "\x1b[B\x1b[B\x1b[B\x1b", { rows });
      for (const f of frames) {
        expect(f).toContain("❯");
        expect(f.split("\n").length).toBeLessThan(rows);
      }
    }
  });
});

describe("共用画面", () => {
  test("每行写明状态，不另外显示进度条；窄窗口里状态仍然看得到", () => {
    const { screen, frames } = fakeScreen("");
    const view = createProgressView([{ name: "java", detail: "zulu-21.54.201.0、zulu-17.70.201.0" }, { name: "jq" }], { ...screen, columns: () => 40 });
    view.begin(0, "正在安装");
    view.update(0, "已下载 45%");
    view.pause();
    view.resume();
    const lines = frames.at(-1)!.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("已下载 45%");
    expect(Bun.stringWidth(lines[0]!)).toBeLessThan(40);
    view.end(0, false);
    view.finish();
    expect(frames.at(-1)).toMatch(/· jq .*没有执行/);
  });

  test("窗口放不下全部项目时才写完成了几项", () => {
    const { screen, frames } = fakeScreen("", 8);
    const view = createProgressView(Array.from({ length: 12 }, (_, i) => ({ name: `item${i}` })), screen);
    view.begin(0, "正在安装");
    view.end(0, false);
    view.begin(1, "正在安装");
    expect(frames.at(-1)).toContain("已完成 1/12");
    expect(frames.at(-1)).toContain("item1");
    expect(frames.at(-1)!.split("\n").length).toBeLessThan(8);
    view.finish();
  });

  test("放不下时先去掉头部，保留正文和最后的按键提示", () => {
    expect(fitPage(["h", "h"], ["1", "2", "3", "4"], 3, ["n", "k"], 20)).toEqual(["h", "h", "1", "2", "3", "4", "n", "k"]);
    expect(fitPage(["h", "h"], ["1", "2", "3", "4"], 3, ["n", "k"], 6)).toEqual(["2", "3", "4", "n", "k"]);
  });

  test("结果文字：统一缩进，行首标记和命令上色，⚠ 换成不会变成表情的 !，次要信息用灰色", () => {
    const text = "清单：a.yaml\n✓ 完成\n⚠ node 没有生效\n• a：✗\n\n运行 kp apply owner/repo 就可以重新测试。\n改动前的 PATH 备份在 C:\\b";
    expect(Bun.stripANSI(paint(text)).split("\n")).toEqual([
      "  清单  a.yaml",
      "  ✓ 完成",
      "  ! node 没有生效",
      "  • a：✗",
      "",
      "  运行 kp apply owner/repo 就可以重新测试。",
      "  PATH 备份  C:\\b",
    ]);
    expect(paint(text)).toContain(accent("kp apply owner/repo"));
    expect(paint("运行 kp apply 安装")).toContain(`${accent("kp apply")} 安装`);
    expect(paint("✓ 完成")).toBe(`  ${green("✓")} 完成`);
  });

  test("kp check 分列对齐；说明太长时在自己那一列换行", () => {
    const details = {
      source: "kit.yaml",
      warnings: [],
      rows: [
        { name: "pnpm", wanted: "9", text: "未安装", failed: true },
        { name: "node", wanted: "22.11.0", text: "没有生效，正在用 nvm 的 24.22.1", failed: false },
      ],
      okText: "其余 2 项正常",
      fixes: ["运行 kp apply 安装"],
    };
    const plain = (columns: number) => checkLines(details, columns).map((l) => Bun.stripANSI(l));
    expect(plain(80)).toEqual([
      "  清单  kit.yaml",
      "  ✗ pnpm   9         未安装",
      "  ! node   22.11.0   没有生效，正在用 nvm 的 24.22.1",
      "  ✓ 其余 2 项正常",
      "",
      "  运行 kp apply 安装",
    ]);
    const narrow = plain(42);
    expect(narrow).toHaveLength(7);
    for (const l of narrow) expect(Bun.stringWidth(l)).toBeLessThan(42);
    expect(narrow[3]).toMatch(/^ {21}\S/);
  });
});
