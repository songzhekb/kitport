import { describe, expect, test } from "bun:test";
import { formatStored, type StoredAppSettings } from "@kitport/core";
import { simulatedMachine, type FakeRepos } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";

const ROAMING = "C:\\Users\\demo\\AppData\\Roaming";
const ZED = `${ROAMING}\\Zed\\settings.json`;
const SYNCED = "C:\\Users\\demo\\.kitport\\synced-settings.json";
const zed = (settings: object, extra: object = {}): StoredAppSettings => ({ app: "zed", platform: "windows", files: { "settings.json": settings, ...extra } });
const obsidian = (settings: object): StoredAppSettings => ({ app: "obsidian", vault: "笔记", platform: "windows", files: { "appearance.json": settings } });

type Machine = ReturnType<typeof simulatedMachine>;
/** 清单里只有 Snipaste，模拟电脑上已经装好，所以不用安装软件 */
async function machine(...stored: StoredAppSettings[]) {
  const repos: FakeRepos = new Map([["alice/my-kit", { description: "我的开发环境清单（由 kitport 创建）", file: 'schema_version: 1\npackages:\n  snipaste: { winget: "9P1WXPKB68KX" }\n', settings: formatStored(stored) }]]);
  const sys = simulatedMachine("new", 0, repos);
  await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
  await sys.exec("gh", ["auth", "login"]);
  return { sys, repo: repos.get("alice/my-kit")! };
}
async function sync(sys: Machine, args: string[] = [], answers: string[] = []) {
  const lines: string[] = [];
  const say = (t: string) => void lines.push(t);
  const code = await runCli(["sync", ...args], sys, { out: say, err: say, ask: async (p) => (say(p), answers.shift() ?? ""), isInteractive: () => true });
  return { code, text: lines.join("\n") };
}
const backups = (sys: Machine) => [...sys.files.keys()].filter((f) => f.includes("kitport-backup"));
const running = (sys: Machine, name: string) => {
  const { exec } = sys;
  sys.exec = (command, args, options) => (command === "tasklist" ? Promise.resolve({ exitCode: 0, stdout: `"System","4"\r\n"${name}","1234"\r\n`, stderr: "" }) : exec(command, args, options));
};

describe("kp sync 还原软件设置", () => {
  test("说明改几项，确认后先备份再写；本机独有的设置和注释保留；缺的字体给出下载页", async () => {
    const { sys } = await machine(zed({ theme: "One Dark", buffer_font_family: "JetBrains Mono" }, { "keymap.json": [{ bindings: {} }] }));
    const old = '{\n  // 我的\n  "theme": "Ayu",\n  "proxy": "本机"\n}\n';
    await sys.writeFile(ZED, old);
    const { code, text } = await sync(sys, [], [""]);
    expect(code).toBe(0);
    expect(text).toContain("会还原这些软件设置，原来的文件先备份：\nZed：2 项，快捷键\n还原？[Y/n]");
    expect(text).toContain("✓ 已还原设置：Zed");
    expect(text).toContain("JetBrains Mono  https://www.jetbrains.com/lp/mono/");
    const now = await sys.readFile(ZED);
    for (const part of ["// 我的", '"theme": "One Dark"', '"proxy": "本机"', "JetBrains Mono"]) expect(now).toContain(part);
    expect(backups(sys)).toHaveLength(1);
    expect(sys.files.get(backups(sys)[0]!)).toBe(old);
    // 再运行一次：不再问
    expect((await sync(sys)).text).not.toContain("还原？");
  });

  test("先问完再安装：设置在装完软件之后才写", async () => {
    const { sys, repo } = await machine(zed({ theme: "One Dark" }));
    repo.file = "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n";
    let atInstall: boolean | undefined;
    const { exec } = sys;
    sys.exec = async (command, args = [], options) => {
      if (args.includes("jqlang.jq") && args[0] === "install") atInstall = await sys.exists(ZED);
      return exec(command, args, options);
    };
    const { text } = await sync(sys, [], ["", ""]);
    expect(text.indexOf("还原？")).toBeLessThan(text.indexOf("jq"));
    expect(atInstall).toBe(false);
    expect(await sys.readFile(ZED)).toContain("One Dark");
  });

  test("回答 n、安装时取消、--dry-run：都不写", async () => {
    const { sys, repo } = await machine(zed({ theme: "One Dark" }));
    await sync(sys, [], ["n"]);
    expect((await sync(sys, ["--dry-run"])).text).toContain("Zed：1 项");
    repo.file = "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n";
    expect((await sync(sys, [], ["", "n"])).text).toContain("已取消");
    expect(await sys.exists(ZED)).toBe(false);
    expect(await sys.exists(SYNCED)).toBe(false);
  });

  test("同步后只有本机改过：不问也不改，--yes 也一样", async () => {
    const { sys } = await machine(zed({ theme: "One Dark" }));
    await sync(sys, [], [""]);
    await sys.writeFile(ZED, '{"theme": "本机新主题"}');
    for (const args of [[], ["--yes"]]) {
      const { text } = await sync(sys, args);
      expect(text).toContain("本机改过 Zed 的设置，保持不变。要更新清单，运行 kp init");
      expect(text).not.toContain("还原？");
    }
    expect(await sys.readFile(ZED)).toContain("本机新主题");
  });

  test("只有清单更新过：照常还原，--yes 不用问；两边都改过：默认不替换", async () => {
    const { sys, repo } = await machine(zed({ theme: "A" }));
    await sync(sys, ["--yes"]);
    repo.settings = formatStored([zed({ theme: "B" })]);
    await sync(sys, ["--yes"]);
    expect(await sys.readFile(ZED)).toContain('"B"');

    await sys.writeFile(ZED, '{"theme": "本机"}');
    repo.settings = formatStored([zed({ theme: "C" })]);
    expect((await sync(sys, ["--yes"])).text).toContain("--yes 不会替换");
    const asked = await sync(sys, [], [""]);
    expect(asked.text).toContain("⚠ 本机也改过 Zed 的设置，还原后会换成清单里的。\n还原？[y/N]");
    expect(await sys.readFile(ZED)).toContain("本机");
    await sync(sys, [], ["y"]);
    expect(await sys.readFile(ZED)).toContain('"C"');
  });

  test("本来就一样：不问，记下已经同步过", async () => {
    const { sys } = await machine(zed({ theme: "A" }));
    await sys.writeFile(ZED, '{"theme": "A"}');
    expect((await sync(sys)).text).not.toContain("还原");
    await sys.writeFile(ZED, '{"theme": "B"}');
    expect((await sync(sys)).text).toContain("本机改过 Zed");
  });

  test("Obsidian 正在运行：提醒先关闭；没关就跳过这一个，关闭后重新运行会再问", async () => {
    const { sys } = await machine(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
    await sys.writeFile(`${ROAMING}\\obsidian\\obsidian.json`, '{"vaults": {"a": {"path": "D:\\\\笔记"}}}');
    await sys.writeFile("D:\\笔记\\.obsidian\\appearance.json", '{"baseFontSize": 16}');
    await sys.writeFile("D:\\笔记", "");
    const { exec } = sys;
    running(sys, "obsidian.exe");
    const { code, text } = await sync(sys, [], [""]);
    expect(code).toBe(1);
    expect(text).toContain("⚠ 请先关闭 Obsidian，否则还原不了。");
    expect(text).toContain("✗ Obsidian（笔记库 笔记） 正在运行，没有还原设置");
    expect(await sys.readFile(ZED)).toContain('"A"');
    expect(await sys.readFile("D:\\笔记\\.obsidian\\appearance.json")).toContain("16");
    sys.exec = exec;
    const again = await sync(sys, [], [""]);
    expect(again.text).toContain("Obsidian（笔记库 笔记）：1 项");
    expect(await sys.readFile("D:\\笔记\\.obsidian\\appearance.json")).toContain("18");
  });

  test("本机没有同名笔记库：说明跳过，不算失败", async () => {
    const { sys } = await machine(obsidian({ baseFontSize: 18 }));
    const { code, text } = await sync(sys);
    expect(code).toBe(0);
    expect(text).toContain("没有还原：\n· Obsidian（笔记库 笔记）：本机没有这个笔记库");
  });

  test("仓库里的设置看不懂：说明原因，软件照常装", async () => {
    const { sys, repo } = await machine();
    repo.settings = '{"schema_version": 2}';
    const { code, text } = await sync(sys);
    expect(code).toBe(0);
    expect(text).toContain("运行 kp update 升级后再试");
    expect(text).toContain("本机和清单一致");
  });
});

test("kp init 保存后，在同一台电脑改设置再 kp sync：不会被换回去", async () => {
  const { sys } = await machine();
  await sys.writeFile(ZED, '{"theme": "旧"}');
  const { fakeScreen } = await import("./fake-screen.ts");
  const { screen } = fakeScreen("");
  screen.readKeys = (onKey) => fakeScreen("\r").screen.readKeys(onKey);
  const answers = ["", "y"];
  await runCli(["init"], sys, { out: () => {}, err: () => {}, screen, isInteractive: () => true, ask: async () => answers.shift() ?? "" });
  await sys.writeFile(ZED, '{"theme": "新"}');
  expect((await sync(sys)).text).toContain("本机改过 Zed");
  expect(await sys.readFile(ZED)).toContain("新");
});
