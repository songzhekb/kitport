import { describe, expect, test } from "bun:test";
import { formatStored, saveLastManifest, saveSyncedSettings, saveVaultChoices, type StoredAppSettings } from "@kitport/core";
import { simulatedMachine, type FakeRepos } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";
import { isDefault, pendingTodos, prepareSettings, type ChooseRestore, type RestoreRow } from "../src/settings-sync.ts";
import { fakeScreen } from "./fake-screen.ts";

const ROAMING = "C:\\Users\\demo\\AppData\\Roaming";
const ZED = `${ROAMING}\\Zed\\settings.json`;
const SYNCED = "C:\\Users\\demo\\.kitport\\synced-settings.json";
const zed = (settings: object, extra: object = {}): StoredAppSettings => ({ app: "zed", platform: "windows", files: { "settings.json": settings, ...extra } });
const obsidian = (settings: object): StoredAppSettings => ({ app: "obsidian", platform: "windows", files: { "appearance.json": settings } });

type Machine = ReturnType<typeof simulatedMachine>;
const install = (sys: Machine, id: string) => sys.exec("winget", ["install", "--id", id]);
/** 装好了 Zed 和 Obsidian 的电脑 */
async function machine(...stored: StoredAppSettings[]) {
  const m = await bare(...stored);
  await install(m.sys, "ZedIndustries.Zed");
  await install(m.sys, "Obsidian.Obsidian");
  return m;
}
/** 清单里只有 Snipaste，模拟电脑上已经装好，所以不用安装软件 */
async function bare(...stored: StoredAppSettings[]) {
  const repos: FakeRepos = new Map([["alice/my-kit", { description: "我的开发环境清单（由 kitport 创建）", file: 'schema_version: 1\npackages:\n  snipaste: { winget: "9P1WXPKB68KX" }\n', settings: formatStored(stored) }]]);
  const sys = simulatedMachine("new", 0, repos);
  await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
  await sys.exec("gh", ["auth", "login"]);
  return { sys, repo: repos.get("alice/my-kit")! };
}
/** 「要做什么？」选还原，「清单保存在哪里？」选 GitHub，answers 只写后面的回答 */
async function sync(sys: Machine, args: string[] = [], answers: string[] = []) {
  const lines: string[] = [];
  const say = (t: string) => void lines.push(t);
  const ask = async (prompt: string) => {
    const title = lines.at(-1);
    say(prompt);
    return /^(要做什么？|清单保存在哪里？)/.test(title ?? "") ? "2" : (answers.shift() ?? "");
  };
  const code = await runCli(["sync", ...args], sys, { out: say, err: say, ask, isInteractive: () => true });
  return { code, text: lines.join("\n") };
}
/** 清单在 alice/my-kit，每个画面和提问都直接回车 */
async function init(sys: Machine) {
  await saveLastManifest(sys, "github:alice/my-kit");
  const { screen } = fakeScreen("");
  screen.readKeys = (onKey) => fakeScreen("\r").screen.readKeys(onKey);
  expect(await runCli(["init"], sys, { out: () => {}, err: () => {}, screen, isInteractive: () => true, ask: async () => "" })).toBe(0);
}
/** 双向时，没有勾选页的终端只说有几项变化 */
const CHANGED = "本机有 1 项变化没有存到清单，运行 kp sync 选择";
const backups = (sys: Machine) => [...sys.files.keys()].filter((f) => f.includes("kitport-backup"));
/**
 * 让某个软件看起来正在运行。stuck：关不掉；onExit：退出时做的事（如把设置写回文件）。
 * 返回依次做了什么，stop 让它退出
 */
const running = (sys: Machine, name: string, { stuck = false, onExit = async () => {} } = {}) => {
  const { exec } = sys;
  const log: string[] = [];
  let alive = true;
  const exit = async (how: string) => {
    log.push(how);
    if (!stuck && alive) {
      alive = false;
      await onExit();
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  sys.exec = async (command, args = [], options) => {
    if (command === "tasklist") return { exitCode: 0, stdout: `"System","4"\r\n${alive ? `"${name}","1234"\r\n` : ""}`, stderr: "" };
    if (command === "taskkill") return exit(args.join(" "));
    if (args.join() === "exit") return exit(`${command} exit`);
    if (options?.env?.KITPORT_PROCESS) return { exitCode: 0, stdout: `C:\\Apps\\${name}\r\n`, stderr: "" };
    // explorer 成功时退出码也是 1
    if (command === "explorer") return log.push(`打开 ${args[0]}`), { exitCode: 1, stdout: "", stderr: "" };
    return exec(command, args, options);
  };
  return { log, stop: () => void (alive = false) };
};

describe("kp sync 还原软件设置", () => {
  test("说明改几项，确认后先备份再写；本机独有的设置和注释保留；缺的字体给出下载页", async () => {
    const { sys } = await machine(zed({ theme: "One Dark", buffer_font_family: "JetBrains Mono" }, { "keymap.json": [{ bindings: {} }] }));
    const old = '{\n  // 我的\n  "proxy": "本机"\n}\n';
    await sys.writeFile(ZED, old);
    const { code, text } = await sync(sys, [], [""]);
    expect(code).toBe(0);
    expect(text).toContain("会还原这些软件设置，本机原来的设置先备份：\nZed：2 项，快捷键\n还原？回车还原，n 不还原：");
    expect(text).toContain("✓ 已还原设置：Zed");
    expect(text).toContain("JetBrains Mono\n  https://www.jetbrains.com/lp/mono/");
    const now = await sys.readFile(ZED);
    for (const part of ["// 我的", '"theme": "One Dark"', '"proxy": "本机"', "JetBrains Mono"]) expect(now).toContain(part);
    expect(backups(sys)).toHaveLength(1);
    expect(sys.files.get(backups(sys)[0]!)).toBe(old);
    // 再运行一次：不再问
    expect((await sync(sys)).text).not.toContain("还原？");
  });

  test("清单里删掉的设置项：本机没改过的跟着删，注释保留；本机改过的、从来不在清单里的不删", async () => {
    const run = async (vim: boolean) => {
      const { sys } = await machine(zed({ theme: "A" }));
      await saveSyncedSettings(sys, [zed({ theme: "A", vim_mode: true })]);
      await sys.writeFile(ZED, `{\n  // 主题\n  "theme": "A",\n  "vim_mode": ${vim},\n  "tab_size": 4\n}\n`);
      await sync(sys, [], [""]);
      return sys.readFile(ZED);
    };
    expect(await run(true)).toBe('{\n  // 主题\n  "theme": "A",\n  "tab_size": 4\n}\n');
    expect(await run(false)).toContain('"vim_mode": false');
  });

  test("没有列出来的说明原因：已经一样的写一行；本机改过的、所有仓库都不用的不算一样", async () => {
    const SAME = "的设置已经和清单一致";
    const { sys, repo } = await machine(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
    await sys.writeFile(ZED, '{"theme":"A"}');
    // 只有 Obsidian 要还原
    const first = await sync(sys, [], [""]);
    expect(first.text).toContain(`✓ Zed ${SAME}`);
    expect(first.text).toContain("✓ 已还原设置：Obsidian");
    // 新建的文件夹还没在 Obsidian 里打开，不算一致；打开之后才算
    expect((await sync(sys)).text).toContain(`✓ Zed ${SAME}`);
    await sys.writeFile(`${ROAMING}\\obsidian\\obsidian.json`, JSON.stringify({ vaults: { a: { path: "C:\\Users\\demo\\Documents\\MDFiles", ts: 1 } } }));
    expect((await sync(sys)).text).toContain(`✓ Zed、Obsidian ${SAME}`);

    await sys.writeFile(ZED, '{"theme":"B"}');
    const edited = await sync(sys);
    expect(edited.text).toContain(CHANGED);
    expect(edited.text).toContain(`✓ Obsidian ${SAME}`);

    const { sys: other } = await machine(obsidian({ baseFontSize: 18 }));
    await other.writeFile("D:\\a\\.obsidian\\appearance.json", "{}");
    await other.writeFile(`${ROAMING}\\obsidian\\obsidian.json`, JSON.stringify({ vaults: { a: { path: "D:\\a", ts: 1 } } }));
    await saveVaultChoices(other, ["D:\\a"], false);
    expect((await sync(other)).text).not.toContain(SAME);
    expect(repo.settings).toContain("baseFontSize");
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
    // 先选软件，再确认设置，都在开始安装之前
    const at = ["回车安装", "还原？", "正在安装 jq"].map((part) => text.indexOf(part));
    expect(at[0]).toBeGreaterThan(0);
    expect(text).toContain("还原？回车还原，n 不还原（软件照样安装）：");
    expect(at).toEqual(at.toSorted((a, b) => a - b));
    expect(atInstall).toBe(false);
    expect(await sys.readFile(ZED)).toContain("One Dark");
  });

  test("回答 n、安装时取消、--dry-run：都不写", async () => {
    const { sys } = await machine(zed({ theme: "One Dark" }));
    expect((await sync(sys, [], ["n"])).text).toContain("还原？");
    expect((await sync(sys, ["--dry-run"])).text).toContain("Zed：1 项");
    expect([await sys.exists(ZED), await sys.exists(SYNCED)]).toEqual([false, false]);

    const other = await machine(zed({ theme: "One Dark" }));
    other.repo.file = "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n";
    expect((await sync(other.sys, [], ["n"])).text).toContain("已取消");
    expect([await other.sys.exists(ZED), await other.sys.exists(SYNCED)]).toEqual([false, false]);
  });

  test("同步后只有本机改过：不问也不改，--yes 也一样", async () => {
    const { sys } = await machine(zed({ theme: "One Dark" }));
    await sync(sys, [], [""]);
    await sys.writeFile(ZED, '{"theme": "本机新主题"}');
    for (const args of [[], ["--yes"]]) {
      const { text } = await sync(sys, args);
      expect(text).toContain(CHANGED);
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
    expect((await sync(sys, ["--dry-run"])).text).toContain("不会还原 Zed 的设置：本机也改过。运行 kp sync 可以选择");
    expect((await sync(sys, ["--yes"])).text).toContain("没有还原 Zed 的设置：本机也改过。运行 kp sync 可以选择");
    // 这样的终端显示不了勾选页，再运行一次也不能选
    const { text } = await sync(sys);
    expect(text).toContain("没有还原 Zed 的设置：本机也改过。在 Windows Terminal 里运行 kp sync 可以选择");
    expect(text).not.toContain("还原？");
    expect(await sys.readFile(ZED)).toContain("本机");
  });

  test("从没同步过、和本机现有的不同：--yes、文字提问都不还原，也不记；只新增的照常", async () => {
    const { sys } = await machine(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
    await sys.writeFile(ZED, '{"theme": "本机"}');
    for (const args of [["--dry-run"], ["--yes"], []]) {
      const { text } = await sync(sys, args, [""]);
      expect(text).toContain("还原 Zed 的设置：和本机现有的不同。");
      expect(await sys.readFile(ZED)).toBe('{"theme": "本机"}');
    }
    expect(JSON.parse(await sys.readFile(SYNCED)).apps.map((a: { app: string }) => a.app)).toEqual(["obsidian"]);
  });

  test("本来就一样：不问，记下已经同步过", async () => {
    const { sys } = await machine(zed({ theme: "A" }));
    await sys.writeFile(ZED, '{"theme": "A"}');
    expect((await sync(sys)).text).not.toMatch(/还原？|已还原/);
    await sys.writeFile(ZED, '{"theme": "B"}');
    expect((await sync(sys)).text).toContain(CHANGED);
    expect(await sys.readFile(ZED)).toContain("B");
  });

  test("Obsidian 正在运行：先正常关闭，写完再打开，不用重新运行；不强行结束", async () => {
    const NOTES = "D:\\笔记\\.obsidian\\appearance.json";
    const open = async () => {
      const { sys } = await machine(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
      await sys.writeFile(`${ROAMING}\\obsidian\\obsidian.json`, '{"vaults": {"a": {"path": "D:\\\\笔记"}}}');
      await sys.writeFile(NOTES, '{"showRibbon": false}');
      return sys;
    };
    const sys = await open();
    // 退出时又写了一次设置：不能盖掉它
    const { log } = running(sys, "Obsidian.exe", { onExit: () => sys.writeFile(NOTES, '{"showRibbon": true}') });
    const { code, text } = await sync(sys, [], [""]);
    expect(code).toBe(0);
    expect(text).toContain("应用新设置需要先关闭 Obsidian，完成后会自动打开。");
    expect(text).toContain("✓ 已还原设置：Zed、Obsidian");
    expect(log).toEqual(["/IM Obsidian.exe", "打开 C:\\Apps\\Obsidian.exe"]);
    expect(JSON.parse(await sys.readFile(NOTES))).toEqual({ showRibbon: true, baseFontSize: 18 });

    // --yes 没有人确认：不关，和以前一样提醒
    const other = await open();
    const untouched = running(other, "Obsidian.exe");
    const quiet = await sync(other, ["--yes"]);
    expect(quiet.code).toBe(1);
    expect(quiet.text).toContain("⚠ 请先关闭 Obsidian，否则还原不了。");
    expect(quiet.text).toContain("✗ Obsidian 正在运行，没有还原设置");
    expect(untouched.log).toEqual([]);
  });

  describe("本机还没有 Obsidian 仓库", () => {
    const DOCS = "C:\\Users\\demo\\Documents";
    const font = (vault: string) => `${vault}\\.obsidian\\appearance.json`;
    const OPEN = "• 打开 Obsidian，选「打开本地仓库」→ 文档\\MDFiles，设置就会生效";
    /** 装好了 Obsidian，没有打开过仓库；picks：在窗口里依次选了什么，写了就当作找不到「文档」 */
    const fresh = async (picks?: string[]) => {
      const m = await machine(obsidian({ baseFontSize: 18 }), zed({ theme: "A" }));
      await m.sys.exec("winget", ["install", "--id", "Obsidian.Obsidian"]);
      const { exec } = m.sys;
      if (picks)
        m.sys.exec = async (command, args = [], options) => {
          const script = args.join(" ");
          if (script.includes("MyDocuments")) return { exitCode: 0, stdout: "\r\n", stderr: "" };
          if (!script.includes("FolderPicker")) return exec(command, args, options);
          const folder = picks.shift();
          return { exitCode: folder === undefined ? 1 : 0, stdout: `${folder ?? ""}\r\n`, stderr: "" };
        };
      return m;
    };
    const madeIn = (sys: Machine) => [...sys.files.keys()].filter((f) => /MDFiles/i.test(f));

    test("和其他设置一起确认，在「文档」里建好；没打开前再运行不重复提醒，也不重复新建", async () => {
      const { sys, repo } = await fresh();
      const { code, text } = await sync(sys, [], ["", ""]);
      expect(code).toBe(0);
      expect(text).toContain(`\nObsidian：1 项，在「文档」里新建文件夹 MDFiles\nZed：1 项\n还原？回车还原，n 不还原：`);
      expect(text).toMatch(/✓ 已还原设置：Obsidian、Zed$/m);
      expect(text).toMatch(new RegExp(`${RegExp.escape(OPEN)}(\\n正在扫描本机…)?(\\n本机另外有 \\d+ 项.*)?\\s*$`));
      expect(await sys.readFile(font(`${DOCS}\\MDFiles`))).toContain("18");

      await sys.writeFile(`${DOCS}\\MDFiles`, "");
      expect(madeIn(sys).length).toBeGreaterThan(1);
      const again = (await sync(sys)).text;
      expect(again).not.toContain("打开本地仓库");
      expect(again).not.toContain("还原？");
      expect(await pendingTodos(sys)).toEqual([OPEN]);
      // 还没打开时清单更新了：写进同一个文件夹
      repo.settings = formatStored([obsidian({ baseFontSize: 20 })]);
      expect((await sync(sys, [], [""])).text).not.toContain("新建文件夹");
      expect(await sys.readFile(font(`${DOCS}\\MDFiles`))).toContain("20");
      expect(madeIn(sys).some((f) => /MDFiles2/i.test(f))).toBe(false);

      await sys.writeFile(`${ROAMING}\\obsidian\\obsidian.json`, JSON.stringify({ vaults: { a: { path: `${DOCS}\\MDFiles` } } }));
      const opened = (await sync(sys)).text;
      for (const part of ["打开本地仓库", "还原？", "选仓库"]) expect(opened).not.toContain(part);
      expect(await pendingTodos(sys)).toEqual([]);
    });

    test("已有同名文件夹：建 MDFiles2，不动原来的", async () => {
      const { sys } = await fresh();
      await sys.writeFile(`${DOCS}\\MDFiles`, "");
      expect((await sync(sys, [], ["", ""])).text).toContain("→ 文档\\MDFiles2，");
      expect(await sys.exists(font(`${DOCS}\\MDFiles`))).toBe(false);
      expect(await sys.exists(font(`${DOCS}\\MDFiles2`))).toBe(true);
    });

    test("不还原、只预览时不建文件夹", async () => {
      const { sys } = await fresh();
      expect((await sync(sys, ["--dry-run"])).text).toContain("新建文件夹");
      expect((await sync(sys, [], ["n"])).text).not.toContain("打开本地仓库");
      expect(madeIn(sys)).toEqual([]);
    });

    test("安装时跳过了 Obsidian：不提它，也不建文件夹", async () => {
      const { sys, repo } = await bare(obsidian({ baseFontSize: 18 }), zed({ theme: "A" }));
      await install(sys, "ZedIndustries.Zed");
      repo.file = "schema_version: 1\npackages:\n  obsidian: { winget: Obsidian.Obsidian }\n  jq: { winget: jqlang.jq }\n";
      const { text } = await sync(sys, [], ["1", ""]);
      expect(text).toContain("跳过：obsidian");
      expect(text).toContain("先备份：\nZed：1 项\n还原？");
      expect(text).toMatch(/✓ 已还原设置：Zed$/m);
      expect(text).not.toContain("没有还原");
      expect(text).not.toContain("没有检测到");
      expect(madeIn(sys)).toEqual([]);
    });

    test("安装期间用户自己建了仓库：用那个", async () => {
      const { sys, repo } = await fresh();
      repo.file = "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n";
      const { exec } = sys;
      sys.exec = async (command, args = [], options) => {
        if (args[0] === "install" && args.includes("jqlang.jq")) {
          await sys.writeFile(`${ROAMING}\\obsidian\\obsidian.json`, '{"vaults": {"a": {"path": "D:\\\\mine"}}}');
          await sys.writeFile("D:\\mine", "");
        }
        return exec(command, args, options);
      };
      const { text } = await sync(sys, [], ["", "", ""]);
      expect(text).toContain("✓ 已还原设置：Obsidian");
      expect(text).not.toContain("打开本地仓库");
      expect(await sys.readFile(font("D:\\mine"))).toContain("18");
      expect(madeIn(sys)).toEqual([]);
    });

    test("找不到「文档」：确认后弹窗选；取消或弹不出来时只跳过 Obsidian，下次再问", async () => {
      const { sys } = await fresh(["", "D:\\资料"]);
      const cancelled = await sync(sys, [], ["", ""]);
      expect(cancelled.code).toBe(0);
      expect(cancelled.text).toMatch(/新建文件夹 MDFiles\n[^]*还原？回车还原，n 不还原：\n找不到「文档」文件夹，请在弹出的窗口里选择 MDFiles 建在哪里。\n等待选择…/);
      expect(cancelled.text).toContain("✓ 已还原设置：Zed\n\n没有还原：\n\n• Obsidian：没有选择位置，没有新建仓库");
      expect(madeIn(sys)).toEqual([]);
      expect((await sync(sys, [], [""])).text).toContain("→ D:\\资料\\MDFiles，设置就会生效");
      expect(await sys.exists(font("D:\\资料\\MDFiles"))).toBe(true);

      const { sys: remote } = await fresh([]);
      expect((await sync(remote, ["--yes"])).text).toContain("• Obsidian：找不到「文档」文件夹，没有新建仓库");
      expect(await remote.readFile(ZED)).toContain('"A"');
    });

    test("Obsidian 正开着也能新建：文件夹还没有在里面打开", async () => {
      const { sys } = await fresh();
      running(sys, "obsidian.exe");
      const { code, text } = await sync(sys, [], ["", ""]);
      expect(code).toBe(0);
      expect(text).not.toContain("请先关闭");
      expect(await sys.exists(font(`${DOCS}\\MDFiles`))).toBe(true);
    });
  });

  describe("本机有几个 Obsidian 仓库", () => {
    const fontFile = (vault: string) => `D:\\${vault}\\.obsidian\\appearance.json`;
    /** 前面的是最近打开的 */
    const addVaults = async (sys: Machine, ...names: string[]) => {
      await sys.writeFile(`${ROAMING}\\obsidian\\obsidian.json`, JSON.stringify({ vaults: Object.fromEntries(names.map((n, i) => [n, { path: `D:\\${n}`, ts: names.length - i }])) }));
      for (const n of names) if (!(await sys.exists(`D:\\${n}`))) await sys.writeFile(`D:\\${n}`, "");
    };
    const size = async (sys: Machine, vault: string) => ((await sys.exists(fontFile(vault))) ? JSON.parse(await sys.readFile(fontFile(vault))).baseFontSize : undefined);

    test("和其他设置一起只确认一次，默认全部使用；以后新建的仓库再确认一次", async () => {
      const { sys } = await machine(obsidian({ baseFontSize: 18 }), zed({ theme: "A" }));
      await addVaults(sys, "a", "b");
      const { text } = await sync(sys, [], ["", ""]);
      expect(text).toContain("\nObsidian：1 项，用到 a、b\nZed：1 项\n回车还原，n 不还原，s 选仓库：");
      expect(text).toMatch(/✓ 已还原设置：Obsidian、Zed$/m);
      expect([await size(sys, "a"), await size(sys, "b")]).toEqual([18, 18]);
      expect((await sync(sys)).text).not.toContain("选仓库");

      await addVaults(sys, "a", "b", "c");
      expect((await sync(sys, [], [""])).text).toContain("Obsidian：1 项，用到 c\n");
      expect(await size(sys, "c")).toBe(18);
    });

    test("按 s 只用其中几个：选完直接还原；没选的以后不问也不改，清单更新后仍然不改", async () => {
      const { sys, repo } = await machine(obsidian({ baseFontSize: 18 }), zed({ theme: "A" }));
      await addVaults(sys, "a", "b");
      const { text } = await sync(sys, [], ["s", "2"]);
      expect(text).toContain("s 选仓库：\n  1. a  D:\\a\n  2. b  D:\\b\n输入要用的编号，回车全部使用，n 都不用：");
      expect([await size(sys, "a"), await size(sys, "b")]).toEqual([undefined, 18]);
      expect((await sync(sys)).text).not.toContain("选仓库");
      repo.settings = formatStored([obsidian({ baseFontSize: 20 }), zed({ theme: "A" })]);
      expect((await sync(sys, [], [""])).text).toContain("用到 b\n");
      expect([await size(sys, "a"), await size(sys, "b")]).toEqual([undefined, 20]);
    });

    test("s 之后都不用：其他软件照样还原；n 不还原时什么都不记，下次再问", async () => {
      const { sys } = await machine(obsidian({ baseFontSize: 18 }), zed({ theme: "A" }));
      await addVaults(sys, "a", "b");
      await sync(sys, [], ["n"]);
      expect(await sys.exists(ZED)).toBe(false);
      expect((await sync(sys, [], ["s", "n"])).text).toMatch(/✓ 已还原设置：Zed$/m);
      expect([await size(sys, "a"), await size(sys, "b")]).toEqual([undefined, undefined]);
      expect((await sync(sys)).text).not.toContain("选仓库");
    });

    test("两边都改过：不问，不还原，其他仓库照常", async () => {
      const { sys, repo } = await machine(obsidian({ baseFontSize: 18 }));
      await addVaults(sys, "a", "b");
      await sync(sys, [], ["", ""]);
      await sys.writeFile(fontFile("a"), '{"baseFontSize": 30}');
      repo.settings = formatStored([obsidian({ baseFontSize: 20 })]);
      const { text } = await sync(sys, [], [""]);
      expect(text).toContain("用到 b\n没有还原 Obsidian（仓库 a）的设置：本机也改过。");
      expect([await size(sys, "a"), await size(sys, "b")]).toEqual([30, 20]);
      // 在选仓库里去掉的只有列出来的，a 还没有选过不用
      expect((await sync(sys)).text).toContain("Obsidian（仓库 a）");
    });

    test("--dry-run 只说明；--yes 和直接回车一样，全部使用", async () => {
      const { sys } = await machine(obsidian({ baseFontSize: 18 }));
      await addVaults(sys, "a", "b");
      expect((await sync(sys, ["--dry-run"])).text).toContain("用到 a、b");
      expect([await size(sys, "a"), await size(sys, "b")]).toEqual([undefined, undefined]);
      await sync(sys, ["--yes"]);
      expect([await size(sys, "a"), await size(sys, "b")]).toEqual([18, 18]);
    });

    test("设置本来就一样的仓库不问；以后在本机改了也不当成新的", async () => {
      const { sys } = await machine(obsidian({ baseFontSize: 18 }));
      await addVaults(sys, "a", "b");
      for (const v of ["a", "b"]) await sys.writeFile(fontFile(v), '{"baseFontSize": 18}');
      expect((await sync(sys)).text).not.toContain("选仓库");
      await sys.writeFile(fontFile("a"), '{"baseFontSize": 30}');
      const { text } = await sync(sys);
      expect(text).toContain(CHANGED);
      expect(text).not.toContain("选仓库");
      expect(await size(sys, "a")).toBe(30);
    });

    describe("kp init 合并之后", () => {
      const appearance = async (sys: Machine, vault: string) => JSON.parse(await sys.readFile(fontFile(vault)));
      const setAppearance = (sys: Machine, vault: string, settings: object) => sys.writeFile(fontFile(vault), JSON.stringify(settings));
      const A = { baseFontSize: 18, showRibbon: false };
      const B = { accentColor: "#112233" };
      const MERGED = { ...B, ...A };
      /** 两个仓库各有独有的设置，已经合并存进清单 */
      const merged = async () => {
        const m = await machine();
        await addVaults(m.sys, "a", "b");
        await setAppearance(m.sys, "a", A);
        await setAppearance(m.sys, "b", B);
        await init(m.sys);
        return { ...m, saved: () => JSON.parse(m.repo.settings!).apps[0].files["appearance.json"] };
      };

      test("同一台电脑同步：确认一次，各仓库补齐成一样的；再运行不问，也不提示改过", async () => {
        const { sys, saved } = await merged();
        expect(saved()).toEqual(MERGED);
        const { text } = await sync(sys, [], [""]);
        expect(text).toContain("用到 a、b\n回车还原，n 不还原，s 选仓库：");
        expect(text).not.toContain("改过");
        expect([await appearance(sys, "a"), await appearance(sys, "b")]).toEqual([MERGED, MERGED]);
        const again = (await sync(sys)).text;
        for (const part of ["选仓库", "还原", "改过", "没有存到清单"]) expect(again).not.toContain(part);
      });

      test("设置不一样的仓库不改，下次还说；没有设置的照常", async () => {
        const { sys } = await machine();
        await addVaults(sys, "a", "b", "c");
        await setAppearance(sys, "a", A);
        await setAppearance(sys, "b", { baseFontSize: 11 });
        await init(sys);
        const { text } = await sync(sys, [], [""]);
        expect(text).toContain("用到 c\n没有还原 Obsidian（仓库 b）的设置：和清单不同。");
        expect([await appearance(sys, "b"), await appearance(sys, "c")]).toEqual([{ baseFontSize: 11 }, A]);
        expect((await sync(sys)).text).toContain("没有还原 Obsidian（仓库 b）");
      });

      test("同步前又改了其中一个：不覆盖它，其他仓库照常补齐", async () => {
        const { sys } = await merged();
        const edited = { ...B, baseFontSize: 30 };
        await setAppearance(sys, "b", edited);
        const { text } = await sync(sys, [], [""]);
        expect(text).toContain(CHANGED);
        expect(text).toContain("用到 a\n");
        expect([await appearance(sys, "a"), await appearance(sys, "b")]).toEqual([MERGED, edited]);
      });

      test("改过后 kp init 没有保存就退出：仍然认得出改过，不会被旧的盖掉", async () => {
        const { sys, saved } = await merged();
        await sync(sys, [], [""]);
        const edited = { ...MERGED, baseFontSize: 30 };
        await setAppearance(sys, "b", edited);
        const quit = async () => {
          const { screen, frames } = fakeScreen("");
          screen.readKeys = (onKey) => fakeScreen(frames.at(-1)!.includes("保存到哪里？") ? "q" : "\r").screen.readKeys(onKey);
          await runCli(["init"], sys, { out: () => {}, err: () => {}, ask: async (p) => (p.includes("接着保存") ? "n" : ""), isInteractive: () => true, screen });
          expect(frames.at(-1)).toContain("保存到哪里？");
        };
        await quit();
        expect((await sync(sys)).text).toContain(CHANGED);
        expect(await appearance(sys, "b")).toEqual(edited);
        // 重新选择，再接着保存
        await quit();
        await init(sys);
        expect(saved()).toEqual(edited);
        expect((await sync(sys, [], [""])).text).toContain("用到 a\n");
        expect(await appearance(sys, "b")).toEqual(edited);
      });

      test("同步后只改了不是最近打开的那个：再 kp init 存新值，没改过的仓库跟着更新；自己又改过的不换", async () => {
        const { sys, saved } = await merged();
        await sync(sys, [], [""]);
        const edited = { ...MERGED, baseFontSize: 30 };
        await setAppearance(sys, "b", edited);
        await init(sys);
        expect(saved()).toEqual(edited);
        // a 在 init 之后自己又改过：不换
        const own = { ...MERGED, baseFontSize: 7 };
        await setAppearance(sys, "a", own);
        await sync(sys);
        expect(await appearance(sys, "a")).toEqual(own);
        // 没有改过：跟着更新
        await setAppearance(sys, "a", MERGED);
        expect((await sync(sys, [], [""])).text).toContain("用到 a\n");
        expect([await appearance(sys, "a"), await appearance(sys, "b")]).toEqual([edited, edited]);
      });

      test("按 s 去掉的仓库不合并，之后也不改它", async () => {
        const { sys, saved } = await merged();
        // 1 是 a
        await sync(sys, [], ["s", "1"]);
        const own = { baseFontSize: 9, translucency: true };
        await setAppearance(sys, "b", own);
        await setAppearance(sys, "a", { ...MERGED, baseFontSize: 30 });
        await init(sys);
        expect(saved()).toEqual({ ...MERGED, baseFontSize: 30 });
        expect((await sync(sys)).text).not.toContain("选仓库");
        expect(await appearance(sys, "b")).toEqual(own);
      });

      test("改过之后清单又被别的电脑更新：都不改", async () => {
        const { sys, repo } = await merged();
        const edited = { ...B, baseFontSize: 30 };
        await setAppearance(sys, "b", edited);
        repo.settings = formatStored([obsidian({ baseFontSize: 20 })]);
        const { text } = await sync(sys, [], [""]);
        expect(text).toContain("没有还原 Obsidian（仓库 a）的设置：和清单不同。");
        expect(text).toContain("没有还原 Obsidian（仓库 b）的设置：本机也改过。");
        expect([await appearance(sys, "a"), await appearance(sys, "b")]).toEqual([A, edited]);
      });
    });
  });

  test("0.2.1 按仓库分开存了几份：用第一份", async () => {
    const { sys, repo } = await machine();
    const old = [{ ...obsidian({ baseFontSize: 18 }), vault: "x" }, { ...obsidian({ baseFontSize: 9 }), vault: "y" }];
    repo.settings = JSON.stringify({ ...JSON.parse(formatStored([])), apps: old });
    await sys.writeFile(`${ROAMING}\\obsidian\\obsidian.json`, '{"vaults": {"a": {"path": "D:\\\\n"}}}');
    await sys.writeFile("D:\\n", "");
    await sync(sys, [], ["", ""]);
    expect(await sys.readFile("D:\\n\\.obsidian\\appearance.json")).toContain("18");
  });

  test("仓库里的设置看不懂：说明原因，软件照常装", async () => {
    const { sys, repo } = await machine();
    repo.settings = '{"schema_version": 2}';
    const { code, text } = await sync(sys);
    expect(code).toBe(0);
    expect(text).toContain("运行 kp update 升级后再试");
    expect(text).toContain("软件和开发环境都已装好");
  });
});

describe("在勾选页里选要还原哪些设置", () => {
  const DOCS = "C:\\Users\\demo\\Documents";
  const fontFile = (vault: string) => `D:\\${vault}\\.obsidian\\appearance.json`;
  const setSize = (sys: Machine, vault: string, baseFontSize: number) => sys.writeFile(fontFile(vault), JSON.stringify({ baseFontSize }));
  const size = async (sys: Machine, vault: string) => ((await sys.exists(fontFile(vault))) ? JSON.parse(await sys.readFile(fontFile(vault))).baseFontSize : undefined);
  const addVaults = async (sys: Machine, ...names: string[]) => {
    await sys.writeFile(`${ROAMING}\\obsidian\\obsidian.json`, JSON.stringify({ vaults: Object.fromEntries(names.map((n, i) => [n, { path: `D:\\${n}`, ts: names.length - i }])) }));
    for (const n of names) if (!(await sys.exists(`D:\\${n}`))) await sys.writeFile(`D:\\${n}`, "");
  };
  /** 如「● Zed | 1 项」 */
  const show = (rows: RestoreRow[], picked: Set<RestoreRow>) => rows.map((r) => `${picked.has(r) ? "●" : "○"} ${r.name} | ${r.detail}`);
  /**
   * 模拟勾选页：默认勾选的先勾好，toggle 是按过空格的行，写名称；同名时写仓库的位置。"q" 是取消。
   * rows、notes 是刚打开时的，after 是改完勾选之后的；没有出现时都是 undefined。during：确认后、写入前发生的事
   */
  async function restore(sys: Machine, toggle: string[] | "q" = [], { yes = false, dryRun = false, installing = [] as string[], skipped = [] as string[], notReady = [] as string[], during = async () => {}, answers = [] as (() => boolean)[] } = {}) {
    const lines: string[] = [];
    let sections = 0;
    const say = (t: string, look?: { step?: string }) => {
      lines.push(t);
      if (look?.step !== undefined) sections++;
    };
    const { screen, frames } = fakeScreen("");
    const noText = async (): Promise<never> => {
      throw new Error("有画面时不应该用文字提问");
    };
    type Page = { rows: string[]; notes: string[] };
    let first: Page | undefined;
    let after: Page | undefined;
    const choose: ChooseRestore = async (rows, notes) => {
      expect(first).toBeUndefined();
      const picked = new Set(rows.filter(isDefault));
      const chosen = () => rows.filter((r) => picked.has(r));
      const page = (): Page => ({ rows: show(rows, picked), notes: notes(chosen()).map((n) => `${n.warn ? "! " : ""}${n.text}`) });
      first = page();
      if (toggle === "q") return undefined;
      for (const name of toggle) {
        const found = rows.filter((r) => r.name === name || r.vault === name);
        if (found.length !== 1) throw new Error(`「${name}」有 ${found.length} 行：${first.rows.join("；")}`);
        if (!picked.delete(found[0]!)) picked.add(found[0]!);
      }
      after = page();
      return chosen();
    };
    const io = { out: say, err: say, busy: <T>(t: string, run: () => Promise<T>) => (say(t), run()), confirm: async (prompt: string) => (say(prompt), (answers.shift() ?? (await noText()))()), ask: noText, closeWaitMs: 0, canPrompt: true, screen };
    // 和 kp sync 一样，--yes、--dry-run 时没有勾选页
    const run = await (await prepareSettings(sys, "alice/my-kit", { yes, dryRun, saveWith: "要存到清单，运行 kp sync" }, io))!({ skipped, installing, ...(!yes && !dryRun && { choose }) });
    await during();
    const cancelled = run === "cancel";
    const failed = run === "cancel" ? undefined : await run?.(notReady);
    // 页面由调用方画
    expect(frames).toEqual([]);
    return { cancelled, failed, text: lines.join("\n"), rows: first?.rows, notes: first?.notes, after, sections };
  }

  test("默认全部勾选，回车就还原；没有要替换的文件时不提备份", async () => {
    const { sys } = await machine(zed({ theme: "A", tab_size: 2 }), obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "docs", "work");
    const { rows, notes, text } = await restore(sys);
    expect(rows).toEqual(["● Zed | 2 项", "● Obsidian（仓库 docs） | 1 项", "● Obsidian（仓库 work） | 1 项"]);
    expect(notes).toEqual([]);
    expect(text).toContain("✓ 已还原设置：Zed、Obsidian");
    expect(await sys.readFile(ZED)).toContain('"A"');
    expect([await size(sys, "docs"), await size(sys, "work")]).toEqual([18, 18]);
    // 全都一样时不出现，也不用说：调用方会一起说
    const again = await restore(sys);
    expect(again.rows).toBeUndefined();
    expect(again.text).not.toContain("一致");
  });

  test("quiet：只看有哪些，不输出文字，什么都不改；选的时候照样列出来", async () => {
    const { sys } = await machine(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "a");
    await sys.writeFile(ZED, '{"theme": "本机"}');
    const before = new Map(sys.files);
    const out: string[] = [];
    const say = (t: string) => void out.push(t);
    const { screen } = fakeScreen("");
    const no = async (): Promise<never> => {
      throw new Error("只看时不应该提问");
    };
    const look = (await prepareSettings(sys, "alice/my-kit", { yes: false, dryRun: false }, { out: say, err: say, busy: (_, run) => run(), confirm: no, ask: no, canPrompt: true, screen }))!;
    let rows: string[] = [];
    expect(await look({ skipped: [], installing: [], quiet: true, choose: async (found) => void (rows = show(found, new Set(found.filter(isDefault)))) })).toBe("cancel");
    expect(rows).toEqual(["○ Zed | 1 项，和本机现有的设置不同", "● Obsidian | 1 项"]);
    expect(out).toEqual([]);
    expect(new Map(sys.files)).toEqual(before);
    expect((await restore(sys)).rows).toEqual(rows);
  });

  test("从没同步过：和本机现有的不同时默认不勾，下次还列出；只新增的默认勾选", async () => {
    const { sys } = await machine(zed({ theme: "A" }, { "keymap.json": [{ bindings: {} }] }), obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "a", "b");
    await setSize(sys, "a", 9);
    await sys.writeFile(fontFile("b"), '{"showRibbon": false}');
    await sys.writeFile(ZED.replace("settings.json", "keymap.json"), '[{"context": "我的"}]');
    const { rows } = await restore(sys);
    expect(rows).toEqual(["○ Zed | 1 项，快捷键（整份替换），和本机现有的设置不同", "○ Obsidian（仓库 a） | 1 项，和本机现有的设置不同", "● Obsidian（仓库 b） | 1 项"]);
    expect([await size(sys, "a"), await size(sys, "b"), await sys.exists(ZED)]).toEqual([9, 18, false]);
    // b 已经同步：以后在本机改了不会被换掉；a 没动过，还列出来
    await setSize(sys, "b", 30);
    const again = await restore(sys);
    expect(again.text).toContain("本机改过 Obsidian 的设置，没有还原");
    expect(again.rows).toEqual(["○ Zed | 1 项，快捷键（整份替换），和本机现有的设置不同", "○ Obsidian（仓库 a） | 1 项，和本机现有的设置不同"]);
    expect([await size(sys, "a"), await size(sys, "b")]).toEqual([9, 30]);
    // 勾上就换掉
    await restore(sys, ["Zed", "Obsidian（仓库 a）"]);
    expect([await size(sys, "a"), await sys.exists(ZED)]).toEqual([18, true]);
  });

  test("清单新加的项，本机早就设成别的：算本机也改过", async () => {
    const { sys, repo } = await machine(zed({ theme: "A" }));
    await sys.writeFile(ZED, '{"tab_size": 4}');
    await restore(sys);
    repo.settings = formatStored([zed({ theme: "A", tab_size: 2 })]);
    expect((await restore(sys)).rows).toEqual(["○ Zed | 1 项，本机也改过"]);
    expect(await sys.readFile(ZED)).toContain("4");
  });

  test("没装成功的软件：不写、不新建仓库、不记，下次再列出；其他照常", async () => {
    const { sys } = await bare(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
    const both = { installing: ["zed", "obsidian"] };
    const { text, failed } = await restore(sys, [], { ...both, notReady: ["obsidian"] });
    expect(text).toContain("✓ 已还原设置：Zed\n");
    expect(text).toContain("Obsidian 没有装好，设置下次再还原");
    expect(failed).toBe(false);
    expect([...sys.files.keys()].filter((f) => f.includes("MDFiles"))).toEqual([]);
    const again = await restore(sys, [], both);
    expect(again.rows).toEqual(["● Obsidian | 1 项，在「文档」里新建文件夹 MDFiles"]);
    expect(await sys.exists(`${DOCS}\\MDFiles\\.obsidian\\appearance.json`)).toBe(true);
  });

  test("没装成功的软件，本来就一样也不记", async () => {
    const { sys } = await machine(zed({ theme: "A" }));
    await sys.writeFile(ZED, '{"theme": "A"}');
    expect((await restore(sys, [], { notReady: ["zed"] })).rows).toBeUndefined();
    expect(await sys.exists(SYNCED)).toBe(false);
  });

  test("取消勾选一个软件：只还原其他的，下次还会列出；只有一个仓库时不写仓库名", async () => {
    const { sys } = await machine(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "docs");
    await sys.writeFile(ZED, '{"tab_size": 2}');
    const { rows, notes, after } = await restore(sys, ["Zed"]);
    expect(rows).toEqual(["● Zed | 1 项", "● Obsidian | 1 项"]);
    // 要替换的只有 Zed，取消勾选后不用再提
    expect(notes).toEqual(["本机原来的设置会先备份"]);
    expect(after).toEqual({ rows: ["○ Zed | 1 项", "● Obsidian | 1 项"], notes: [] });
    expect(await sys.readFile(ZED)).toBe('{"tab_size": 2}');
    expect(await size(sys, "docs")).toBe(18);
    const again = await restore(sys);
    expect(again.rows).toEqual(["● Zed | 1 项"]);
    expect(await sys.readFile(ZED)).toContain('"A"');
  });

  test("本机也改过的默认不勾，下次还列出；手动勾选后还原", async () => {
    const { sys, repo } = await machine(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "a", "b");
    await restore(sys);
    await setSize(sys, "a", 30);
    await sys.writeFile(ZED, '{"theme": "本机"}');
    repo.settings = formatStored([zed({ theme: "C" }), obsidian({ baseFontSize: 20 })]);
    const { rows } = await restore(sys);
    expect(rows).toEqual(["○ Zed | 1 项，本机也改过", "○ Obsidian（仓库 a） | 1 项，本机也改过", "● Obsidian（仓库 b） | 1 项"]);
    expect([await size(sys, "a"), await size(sys, "b")]).toEqual([30, 20]);
    expect(await sys.readFile(ZED)).toContain("本机");
    const again = await restore(sys, ["Zed", "Obsidian（仓库 a）"]);
    expect(again.rows).toEqual(["○ Zed | 1 项，本机也改过", "○ Obsidian（仓库 a） | 1 项，本机也改过"]);
    expect(await size(sys, "a")).toBe(20);
    expect(await sys.readFile(ZED)).toContain('"C"');
    expect((await restore(sys)).rows).toBeUndefined();
  });

  test("去掉一个仓库：以后不列出，清单更新后也不改它", async () => {
    const { sys, repo } = await machine(obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "a", "b");
    await restore(sys, ["Obsidian（仓库 a）"]);
    expect([await size(sys, "a"), await size(sys, "b")]).toEqual([undefined, 18]);
    expect((await restore(sys)).rows).toBeUndefined();
    repo.settings = formatStored([obsidian({ baseFontSize: 20 })]);
    expect((await restore(sys)).rows).toEqual(["● Obsidian（仓库 b） | 1 项"]);
    expect([await size(sys, "a"), await size(sys, "b")]).toEqual([undefined, 20]);
  });

  test("仓库全部取消勾选：其他软件照常还原，仓库下次还会列出", async () => {
    const { sys } = await machine(obsidian({ baseFontSize: 18 }), zed({ theme: "A" }));
    await addVaults(sys, "a", "b");
    await restore(sys, ["Obsidian（仓库 a）", "Obsidian（仓库 b）"]);
    expect(await sys.readFile(ZED)).toContain('"A"');
    expect([await size(sys, "a"), await size(sys, "b")]).toEqual([undefined, undefined]);
    expect((await restore(sys)).rows).toEqual(["● Obsidian（仓库 a） | 1 项", "● Obsidian（仓库 b） | 1 项"]);
  });

  test("别的仓库已经在用，只列出一个新仓库：取消勾选后以后不再列出，也不改它；按 q 下次还列出", async () => {
    const { sys, repo } = await machine(obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "a");
    await restore(sys);
    await addVaults(sys, "a", "b");
    expect((await restore(sys, "q")).rows).toEqual(["● Obsidian（仓库 b） | 1 项"]);
    expect((await restore(sys, ["Obsidian（仓库 b）"])).after?.rows).toEqual(["○ Obsidian（仓库 b） | 1 项"]);
    expect((await restore(sys)).rows).toBeUndefined();
    repo.settings = formatStored([obsidian({ baseFontSize: 20 })]);
    expect((await restore(sys)).rows).toEqual(["● Obsidian（仓库 a） | 1 项"]);
    expect([await size(sys, "a"), await size(sys, "b")]).toEqual([20, undefined]);
  });

  test("在用的仓库全部取消勾选：只是这次不还原，下次还会列出", async () => {
    const { sys, repo } = await machine(obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "a", "b");
    await restore(sys);
    repo.settings = formatStored([obsidian({ baseFontSize: 20 })]);
    await restore(sys, ["Obsidian（仓库 a）", "Obsidian（仓库 b）"]);
    expect([await size(sys, "a"), await size(sys, "b")]).toEqual([18, 18]);
    expect((await restore(sys)).rows).toEqual(["● Obsidian（仓库 a） | 1 项", "● Obsidian（仓库 b） | 1 项"]);
  });

  describe("本机还没有仓库", () => {
    const fresh = async (noDocuments = false) => {
      const { sys } = await machine(obsidian({ baseFontSize: 18 }), zed({ theme: "A" }));
      await sys.exec("winget", ["install", "--id", "Obsidian.Obsidian"]);
      const { exec } = sys;
      if (noDocuments)
        sys.exec = async (command, args = [], options) => {
          const script = args.join(" ");
          if (script.includes("MyDocuments")) return { exitCode: 0, stdout: "\r\n", stderr: "" };
          return script.includes("FolderPicker") ? { exitCode: 0, stdout: "D:\\资料\r\n", stderr: "" } : exec(command, args, options);
        };
      return sys;
    };
    const made = (sys: Machine) => [...sys.files.keys()].filter((f) => f.includes("MDFiles")).map((f) => f.replaceAll("/", "\\"));

    test("取消勾选：不新建，不弹窗，下次还列出；勾选时才新建", async () => {
      const sys = await fresh();
      const { rows, text } = await restore(sys, ["Obsidian"]);
      expect(rows).toEqual(["● Obsidian | 1 项，在「文档」里新建文件夹 MDFiles", "● Zed | 1 项"]);
      expect(text).toContain("✓ 已还原设置：Zed");
      expect(text).not.toContain("Obsidian");
      expect(made(sys)).toEqual([]);
      expect((await restore(sys)).rows).toEqual(["● Obsidian | 1 项，在「文档」里新建文件夹 MDFiles"]);
      expect(made(sys)).toEqual([`${DOCS}\\MDFiles\\.obsidian\\appearance.json`]);

      const lost = await fresh(true);
      expect((await restore(lost, ["Obsidian"])).text).not.toContain("找不到「文档」");
      expect(made(lost)).toEqual([]);
      expect((await restore(lost)).text).toContain("找不到「文档」");
      expect(made(lost)).toEqual(["D:\\资料\\MDFiles\\.obsidian\\appearance.json"]);
    });

    test("安装期间用户自己建了仓库：勾选了就用那个，没勾选就不改", async () => {
      for (const [toggle, expected] of [[[], 18], [["Obsidian"], undefined]] as [string[], number | undefined][]) {
        const sys = await fresh();
        await restore(sys, toggle, { during: () => addVaults(sys, "mine") });
        expect(await size(sys, "mine")).toBe(expected);
        expect(made(sys)).toEqual([]);
        // 没勾选的不能记成已经在用
        expect((await restore(sys, "q")).rows).toEqual(expected === undefined ? ["● Obsidian | 1 项"] : undefined);
      }
    });
  });

  test("按 q 整个停下，一项都不选只是不还原：都不记，下次照样列出", async () => {
    const { sys } = await machine(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "a", "b");
    const names = ["Zed", "Obsidian（仓库 a）", "Obsidian（仓库 b）"];
    for (const toggle of ["q", names] as const) {
      const { cancelled, failed, rows } = await restore(sys, toggle === "q" ? "q" : [...toggle]);
      expect([cancelled, failed]).toEqual(toggle === "q" ? [true, undefined] : [false, false]);
      expect(rows).toEqual(names.map((n) => `● ${n} | 1 项`));
      expect(await sys.exists(ZED)).toBe(false);
      expect([await size(sys, "a"), await size(sys, "b")]).toEqual([undefined, undefined]);
      expect(await sys.exists(SYNCED)).toBe(false);
    }
  });

  test("正在运行的软件：勾选时才说会关闭，没勾的不关", async () => {
    const { sys } = await machine(obsidian({ baseFontSize: 18 }), zed({ theme: "A" }));
    await addVaults(sys, "a");
    const { log } = running(sys, "Obsidian.exe");
    const { notes, after, failed } = await restore(sys, ["Obsidian"]);
    expect(notes).toEqual(["! 应用新设置需要先关闭 Obsidian，完成后会自动打开"]);
    expect(after).toEqual({ rows: ["○ Obsidian | 1 项", "● Zed | 1 项"], notes: [] });
    expect(failed).toBe(false);
    expect(log).toEqual([]);
  });

  test("关不掉时：等用户手动退出后接着还原；跳过时不写，下次再列出", async () => {
    for (const skip of [false, true]) {
      const { sys } = await machine(obsidian({ baseFontSize: 18 }));
      await addVaults(sys, "a");
      const app = running(sys, "Obsidian.exe", { stuck: true });
      // 第一次回车时还没退出，会再问
      const answers = skip ? [() => false] : [() => true, () => (app.stop(), true)];
      const { text, failed } = await restore(sys, [], { answers });
      expect(text).toContain("没能关闭 Obsidian。请手动退出它，然后回车继续，n 跳过：");
      expect([failed, await size(sys, "a")]).toEqual(skip ? [true, undefined] : [false, 18]);
      expect(app.log.at(-1)).toBe(skip ? "/IM Obsidian.exe" : "打开 C:\\Apps\\Obsidian.exe");
      if (skip) expect((await restore(sys, "q")).rows).toEqual(["● Obsidian | 1 项"]);
    }
  });

  test("确认之后才打开的：先问再关", async () => {
    const { sys } = await machine(obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "a");
    const { notes, text } = await restore(sys, [], { during: async () => void running(sys, "Obsidian.exe"), answers: [() => true] });
    expect(notes).toEqual([]);
    expect(text).toContain("应用新设置需要先关闭 Obsidian，完成后会自动打开。现在关闭？[Y/n]");
    expect(await size(sys, "a")).toBe(18);
  });

  test("确认之后才出现的改动：不写，下次再列出", async () => {
    const { sys } = await machine(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "a");
    await sys.writeFile(ZED, '{"theme": "A"}');
    const { rows } = await restore(sys, [], { during: () => sys.writeFile(ZED, '{"theme": "刚改的"}') });
    expect(rows).toEqual(["● Obsidian | 1 项"]);
    expect(await sys.readFile(ZED)).toContain("刚改的");
    expect(await size(sys, "a")).toBe(18);
    expect((await restore(sys)).rows).toEqual(["○ Zed | 1 项，和本机现有的设置不同"]);
  });

  test("仓库同名时写出位置；仓库套着仓库时各算各的", async () => {
    const { sys } = await machine(obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "x", "x\\x");
    const { rows } = await restore(sys, ["D:\\x"]);
    expect(rows).toEqual(["● Obsidian（仓库 x） | 1 项，D:\\x", "● Obsidian（仓库 x） | 1 项，D:\\x\\x"]);
    expect([await size(sys, "x"), await size(sys, "x\\x")]).toEqual([undefined, 18]);
  });

  describe("本机没装的软件", () => {
    const VAULT = `${DOCS}\\MDFiles\\.obsidian\\appearance.json`;
    const scans = (sys: Machine) => sys.execCalls.filter((c) => c.command === "winget" && c.args[0] === "export").length;

    test("默认不勾选；装好后再运行会列出并默认勾选", async () => {
      const { sys } = await bare(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
      const { rows, text, failed } = await restore(sys);
      expect(rows).toEqual(["○ Zed | 1 项，没有检测到 Zed，装好后才生效", "○ Obsidian | 1 项，在「文档」里新建文件夹 MDFiles，没有检测到 Obsidian，装好后才生效"]);
      // 两个软件只扫描一次
      expect(scans(sys)).toBe(1);
      expect([failed, await sys.exists(ZED), await sys.exists(VAULT)]).toEqual([false, false, false]);
      expect(text).not.toContain("还原");

      await install(sys, "ZedIndustries.Zed");
      await install(sys, "Obsidian.Obsidian");
      expect((await restore(sys)).rows).toEqual(["● Zed | 1 项", "● Obsidian | 1 项，在「文档」里新建文件夹 MDFiles"]);
      expect([await sys.exists(ZED), await sys.exists(VAULT)]).toEqual([true, true]);
    });

    test("勾上就先把文件放好，之后当作已经同步", async () => {
      const { sys } = await bare(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
      const { text } = await restore(sys, ["Zed", "Obsidian"]);
      expect(text).toContain("✓ 已还原设置：Zed、Obsidian");
      expect(await sys.readFile(ZED)).toContain('"A"');
      expect(await sys.readFile(VAULT)).toContain("18");
      expect((await restore(sys)).rows).toBeUndefined();
    });

    test("这次要装的、本机有设置文件的算装了，不用扫描；只有别的设置文件也算", async () => {
      const { sys } = await bare(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
      const { rows } = await restore(sys, "q", { installing: ["zed", "obsidian"] });
      expect(rows).toEqual(["● Zed | 1 项", "● Obsidian | 1 项，在「文档」里新建文件夹 MDFiles"]);
      await sys.writeFile(ZED.replace("settings.json", "keymap.json"), "[]");
      await addVaults(sys, "a");
      expect((await restore(sys, "q")).rows).toEqual(["● Zed | 1 项", "● Obsidian | 1 项"]);
      expect(scans(sys)).toBe(0);
    });

    test("扫描出错（如没有 winget）：当作没有检测到；有设置文件的算装了", async () => {
      const { sys } = await bare(zed({ theme: "A" }));
      const { exec } = sys;
      sys.exec = (command, args = [], options) => (args[0] === "export" ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "x" }) : exec(command, args, options));
      expect((await restore(sys)).rows).toEqual(["○ Zed | 1 项，没有检测到 Zed，装好后才生效"]);
      await sys.writeFile(ZED, "{}");
      expect((await restore(sys)).rows).toEqual(["● Zed | 1 项"]);
    });

    test("--yes、--dry-run、文字提问：不还原也不记，列一行；装了的照常", async () => {
      const LINE = "没有检测到 Zed、Obsidian，没有还原它们的设置";
      const { sys } = await bare(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
      for (const args of [["--yes"], ["--dry-run"], []]) {
        const { code, text } = await sync(sys, args);
        expect(code).toBe(0);
        expect(text).toContain(LINE);
        for (const part of ["还原？", "会还原", "已还原"]) expect(text).not.toContain(part);
      }
      expect([await sys.exists(ZED), await sys.exists(VAULT), await sys.exists(SYNCED)]).toEqual([false, false, false]);
      await install(sys, "ZedIndustries.Zed");
      const { text } = await sync(sys, [], [""]);
      expect(text).toContain("没有检测到 Obsidian，没有还原它的设置\n会还原这些软件设置，本机原来的设置先备份：\nZed：1 项\n还原？回车还原，n 不还原：");
      expect(await sys.readFile(ZED)).toContain('"A"');
      await install(sys, "Obsidian.Obsidian");
      expect((await sync(sys, ["--yes"])).text).toContain("✓ 已还原设置：Obsidian");
    });

    test("--yes 和 --dry-run 时，清单里这次要装的照常还原", async () => {
      const { sys, repo } = await bare(zed({ theme: "A" }));
      repo.file = "schema_version: 1\npackages:\n  zed: { winget: ZedIndustries.Zed }\n";
      const preview = (await sync(sys, ["--dry-run"])).text;
      expect(preview).toContain("Zed：1 项");
      expect(preview).not.toContain("没有检测到");
      await sync(sys, ["--yes"]);
      expect(await sys.readFile(ZED)).toContain('"A"');
    });

    test("没装的一直不还原时，其他本来就一样的仍记成已同步：以后本机改了不会被覆盖", async () => {
      for (const options of [{}, { yes: true }]) {
        const { sys } = await bare(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
        await sys.writeFile(ZED, '{"theme": "A"}');
        await restore(sys, [], options);
        await sys.writeFile(ZED, '{"theme": "本机"}');
        await restore(sys, [], options);
        expect(await sys.readFile(ZED)).toContain("本机");
      }
    });
  });

  describe("要用户自己做的事", () => {
    const MONO = "• 安装设置用到的字体 JetBrains Mono\n  https://www.jetbrains.com/lp/mono/";
    const withFont = (font: string) => zed({ buffer_font_family: font });
    const addFonts = (sys: Machine, ...names: string[]) => {
      const { exec } = sys;
      sys.exec = (command, args = [], options) => (args.join(" ").includes("SystemFontFamilies") ? Promise.resolve({ exitCode: 0, stdout: names.join("\r\n"), stderr: "" }) : exec(command, args, options));
    };

    test("每个字体只说一次，新的字体再说；pendingTodos 一直返回，装好后不返回", async () => {
      const { sys, repo } = await machine(withFont("JetBrains Mono"));
      expect(await pendingTodos(sys)).toEqual([]);
      expect((await restore(sys)).text).toContain(MONO);
      expect((await restore(sys)).text).not.toContain("安装设置用到的字体");
      expect(await pendingTodos(sys)).toEqual([MONO]);

      repo.settings = formatStored([zed({ buffer_font_family: "JetBrains Mono", ui_font_family: "Example Sans" })]);
      expect((await restore(sys)).text).toContain("安装设置用到的字体 Example Sans");
      expect(await pendingTodos(sys)).toEqual([`${MONO}\n\n• 安装设置用到的字体 Example Sans`]);
      addFonts(sys, "JetBrains Mono", "Example Sans");
      expect(await pendingTodos(sys)).toEqual([]);
    });

    test("没有还原的软件，不提它的字体；还原后才提", async () => {
      const { sys } = await machine(withFont("JetBrains Mono"));
      expect((await restore(sys, ["Zed"])).text).not.toContain("字体");
      expect(await pendingTodos(sys)).toEqual([]);
      expect((await restore(sys)).text).toContain(MONO);
    });

    test("没有新的可说：不多出一步", async () => {
      const { sys } = await machine(withFont("JetBrains Mono"));
      expect((await restore(sys)).sections).toBeGreaterThan(0);
      expect((await restore(sys)).sections).toBe(0);
    });

    test("查不出本机的字体：pendingTodos 不当成都没装", async () => {
      const { sys } = await machine(withFont("JetBrains Mono"));
      await restore(sys);
      addFonts(sys);
      expect(await pendingTodos(sys)).toEqual([]);
    });
  });

  test("--yes 只跳过本机也改过的，其他照常还原；--dry-run 不出现勾选页", async () => {
    const { sys, repo } = await machine(zed({ theme: "A" }), obsidian({ baseFontSize: 18 }));
    await addVaults(sys, "a", "b");
    await restore(sys, [], { yes: true });
    await setSize(sys, "a", 30);
    repo.settings = formatStored([zed({ theme: "C" }), obsidian({ baseFontSize: 20 })]);
    // 有画面的终端里也不出现勾选页；还有没勾的行，不加这些参数时会出现
    const pages = async (...args: string[]) => {
      const { screen, frames } = fakeScreen("q");
      await runCli(["sync", "--restore", ...args], sys, { out: () => {}, err: () => {}, screen, isInteractive: () => true, ask: async () => "" });
      return frames.length;
    };
    expect(await pages("--dry-run")).toBe(0);
    const preview = await restore(sys, [], { dryRun: true });
    expect(preview.text).toContain("Zed：1 项\nObsidian：1 项，用到 b\n不会还原 Obsidian（仓库 a）的设置：本机也改过。运行 kp sync 可以选择");
    const { text } = await restore(sys, [], { yes: true });
    expect(text).toContain("Zed：1 项\nObsidian：1 项，用到 b\n没有还原 Obsidian（仓库 a）的设置：本机也改过。运行 kp sync 可以选择");
    expect(await sys.readFile(ZED)).toContain('"C"');
    expect([await size(sys, "a"), await size(sys, "b")]).toEqual([30, 20]);
    expect((await restore(sys)).rows).toEqual(["○ Obsidian（仓库 a） | 1 项，本机也改过"]);
    expect(await pages("--yes")).toBe(0);
    expect(await pages()).toBeGreaterThan(0);
    expect(await size(sys, "a")).toBe(30);
  });
});

test("kp init 保存后，在同一台电脑改设置再 kp sync：不会被换回去", async () => {
  const { sys } = await machine();
  await sys.writeFile(ZED, '{"theme": "旧"}');
  await init(sys);
  await sys.writeFile(ZED, '{"theme": "新"}');
  expect((await sync(sys)).text).toContain(CHANGED);
  expect(await sys.readFile(ZED)).toContain("新");
});

describe("Snipaste：设置文件夹由安装过程创建", () => {
  const LOCAL = "C:\\Users\\demo\\AppData\\Local";
  const STORE = `${LOCAL}\\Packages\\45479liulios.17062D84F7C46_p7pnf6hceqser\\LocalState`;
  const PORTABLE = `${LOCAL}\\Microsoft\\WinGet\\Packages\\liule.Snipaste_Microsoft.Winget.Source_8wekyb3d8bbwe`;
  const HOTKEY = { Hotkey: { snip: '"67108933, 69"' } };
  const snipaste = (content: object): StoredAppSettings => ({ app: "snipaste", platform: "windows", files: { "config.ini": content } });

  test("kp init 存、另一台还原：正开着时用它自己的命令退出，写完再打开；原来的先备份", async () => {
    const a = await bare();
    await a.sys.writeFile(`${STORE}\\config.ini`, '[General]\nas_admin=true\n[Hotkey]\nsnip="67108933, 69"\n');
    await init(a.sys);
    expect(JSON.parse(a.repo.settings!).apps).toEqual([snipaste(HOTKEY)]);

    const { sys } = await bare(...JSON.parse(a.repo.settings!).apps);
    const old = "[Snip]\nmax_records=9\n";
    await sys.writeFile(`${STORE}\\config.ini`, old);
    const { log } = running(sys, "snipaste.exe");
    expect((await sync(sys, [], [""])).text).toContain("✓ 已还原设置：Snipaste");
    expect(log).toEqual([`${LOCAL}\\Microsoft\\WindowsApps\\Snipaste.exe exit`, "打开 shell:AppsFolder\\45479liulios.17062D84F7C46_p7pnf6hceqser!Snipaste"]);
    expect(await sys.readFile(`${STORE}\\config.ini`)).toBe(`${old}\n[Hotkey]\nsnip="67108933, 69"\n`);
    expect(backups(sys)).toHaveLength(1);
  });

  test("本机没装：说一行，不列出来，也不记成已同步；装好后再运行就会还原", async () => {
    const { sys } = await bare(snipaste(HOTKEY));
    const first = await sync(sys);
    expect(first.code).toBe(0);
    expect(first.text).toContain("没有找到 Snipaste 的设置位置，没有还原它的设置");
    expect(first.text).not.toContain("还原？");
    await sys.writeFile(STORE, "");
    expect((await sync(sys, [], [""])).text).toContain("✓ 已还原设置：Snipaste");
  });

  // 用户真机反馈（2026-12-23）：卸载时设置一起删掉了，重装后却说「本机改过」，没有还原
  test("同步过之后卸载又重装：默认勾选还原，不当成本机改过；打开过一次、只有运行记录时也一样", async () => {
    for (const config of [undefined, "[General]\nfirst_run=false\n"]) {
      const { sys } = await bare(snipaste(HOTKEY));
      await sys.writeFile(STORE, "");
      await sync(sys, [], [""]);
      await sys.removeFile(`${STORE}\\config.ini`);
      if (config) await sys.writeFile(`${STORE}\\config.ini`, config);
      const check: string[] = [];
      await runCli(["check"], sys, { out: (t) => void check.push(t), err: () => {} });
      expect(check.join("\n")).toContain("Snipaste：本机还没有这些设置，运行 kp sync 取回");
      const { text } = await sync(sys, [], [""]);
      expect(text).not.toMatch(/本机改过|变化没有存到清单/);
      expect(text).toContain("✓ 已还原设置：Snipaste");
      expect(await sys.readFile(`${STORE}\\config.ini`)).toContain('snip="67108933, 69"');
    }
    // 还有别的设置，只是改掉了几项：仍然算本机改过
    const { sys } = await bare(snipaste({ ...HOTKEY, Snip: { max_records: "9" } }));
    await sys.writeFile(STORE, "");
    await sync(sys, [], [""]);
    await sys.writeFile(`${STORE}\\config.ini`, "[Snip]\nmax_records=9\n");
    expect((await sync(sys)).text).toContain(CHANGED);
  });

  test("同一次里装官网版：装好才有文件夹，写到官网版的位置；没装成功时不写", async () => {
    for (const ok of [true, false]) {
      const { sys, repo } = await bare(snipaste(HOTKEY));
      repo.file = "schema_version: 1\npackages:\n  snipaste: { winget: liule.Snipaste }\n";
      const { exec } = sys;
      sys.exec = async (command, args = [], options) => {
        if (!args.includes("liule.Snipaste") || args[0] !== "install") {
          const res = await exec(command, args, options);
          // 模拟电脑自带商店版，这里要没装过的
          return { ...res, stdout: res.stdout.replaceAll("45479liulios", "other") };
        }
        if (!ok) return { exitCode: 1, stdout: "", stderr: "下载失败" };
        await sys.writeFile(`${PORTABLE}\\Snipaste.exe`, "");
        return exec(command, args, options);
      };
      const { text } = await sync(sys, [], ["", "", ""]);
      expect(text).toContain("Snipaste：1 项");
      expect(text).toContain(ok ? "✓ 已还原设置：Snipaste" : "Snipaste 没有装好，设置下次再还原");
      expect(await sys.exists(`${PORTABLE}\\config.ini`)).toBe(ok);
      expect(await sys.exists(STORE)).toBe(false);
    }
  });
});

test("7-Zip 右键菜单（存在注册表里）：一台存，另一台还原；没装的不还原；两边都改过时用看得懂的名称", async () => {
  const KEY = "HKCU\\Software\\7-Zip\\Options";
  const a = await bare();
  await install(a.sys, "7zip.7zip");
  await a.sys.writeRegistryDword(KEY, "ContextMenu", 0x1104);
  await init(a.sys);
  const apps = JSON.parse(a.repo.settings!).apps;
  expect(apps).toEqual([{ app: "7zip", platform: "windows", files: { Options: { ContextMenu: 0x1104 } } }]);

  const none = await bare(...apps);
  expect((await sync(none.sys)).text).toContain("没有检测到 7-Zip，没有还原它的设置");
  expect(await none.sys.readRegistryValue(KEY, "ContextMenu")).toBeUndefined();

  const b = await bare(...apps);
  await install(b.sys, "7zip.7zip");
  await b.sys.writeRegistryDword(KEY, "CascadedMenu", 1);
  const { text } = await sync(b.sys, [], [""]);
  expect(text).toContain("✓ 已还原设置：7-Zip");
  expect(text).toMatch(/7-Zip 原来的设置备份在 C:\\Users\\demo\\\.kitport\\backups\\7zip-[\d-]+\.reg，双击就能换回去。/);
  expect(text).not.toContain("文件名带 kitport-backup");
  expect([await b.sys.readRegistryValue(KEY, "ContextMenu"), await b.sys.readRegistryValue(KEY, "CascadedMenu")]).toEqual([0x1104, 1]);
  expect((await sync(b.sys)).text).toContain("✓ 7-Zip 的设置已经和清单一致");

  a.repo.settings = a.repo.settings!.replace(String(0x1104), "5");
  await a.sys.writeRegistryDword(KEY, "ContextMenu", 6);
  // 另外改了一项没有冲突的，这时才写明是哪一项
  await a.sys.writeRegistryDword(KEY, "MenuIcons", 1);
  const { screen, frames } = fakeScreen("");
  screen.readKeys = (onKey) => fakeScreen("q").screen.readKeys(onKey);
  await runCli(["init"], a.sys, { out: () => {}, err: () => {}, screen, isInteractive: () => true, ask: async () => "" });
  expect(frames.at(-1)).toContain("7-Zip 的 右键菜单的项目 两边都改过");
});
