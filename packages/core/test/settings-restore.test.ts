import { describe, expect, test } from "bun:test";
import { createFakeSys } from "../src/fake-sys.ts";
import type { StoredAppSettings } from "../src/settings-file.ts";
import { applyRestore, planRestore } from "../src/settings-restore.ts";

const APPDATA = "C:\\Users\\test\\AppData\\Roaming";
const ZED = `${APPDATA}\\Zed\\settings.json`;
const KEYMAP = `${APPDATA}\\Zed\\keymap.json`;
const VAULTS = `${APPDATA}\\obsidian\\obsidian.json`;
const now = new Date(2026, 11, 21, 9, 30, 5);
const BACKUP = `${ZED}.kitport-backup-20261221-093005`;

const machine = (files: Record<string, string> = {}, extra: { platform?: "windows" | "macos"; links?: string[] } = {}) => createFakeSys({ env: { APPDATA }, files, ...extra });
const zed = (files: Record<string, unknown>, extra: Partial<StoredAppSettings> = {}): StoredAppSettings => ({ app: "zed", platform: "windows", files, ...extra });
const note = (vault: string, files: Record<string, unknown> = { "app.json": { vimMode: true } }): StoredAppSettings => ({ app: "obsidian", vault, platform: "windows", files });
const vaults = (...paths: string[]) => JSON.stringify({ vaults: Object.fromEntries(paths.map((path, i) => [i, { path }])) });
const reasons = (plan: { skipped: { reason: string }[] }) => plan.skipped.map((s) => s.reason);

describe("planRestore", () => {
  test("只改不同的项，本机独有的项和注释保留；只读", async () => {
    const text = '{\n  // 我的\n  "theme": "旧",\n  "vim_mode": true,\n  "language_models": { "key": "SECRET" },\n  "terminal": { "shell": "zsh" }\n}\n';
    const sys = machine({ [ZED]: text });
    const before = new Map(sys.files);
    const plan = await planRestore(sys, [zed({ "settings.json": { theme: "新", vim_mode: true, terminal: { dock: "right" } } })]);
    expect(plan.skipped).toEqual([]);
    expect(plan.changes).toEqual([{
      app: "zed", file: "settings.json", path: ZED, settings: ["theme", "terminal > dock"], before: text,
      after: text.replace("旧", "新").replace('"zsh" }', '"zsh", "dock": "right" }'),
    }]);
    expect(sys.files).toEqual(before);
  });

  test("内容相同的不列", async () => {
    const sys = machine({ [ZED]: '{"theme": "x", "auto_update": true}', [KEYMAP]: '// 注\n[{"bindings": {},}]' });
    expect(await planRestore(sys, [zed({ "settings.json": { theme: "x" }, "keymap.json": [{ bindings: {} }] })])).toEqual({ changes: [], skipped: [] });
  });

  test("还没运行过的软件直接创建；整份的文件显示规则里的名称", async () => {
    const { changes } = await planRestore(machine(), [zed({ "settings.json": { theme: "x" }, "keymap.json": [] })]);
    expect(changes).toEqual([
      { app: "zed", file: "settings.json", path: ZED, settings: ["theme"], before: undefined, after: '{\n  "theme": "x"\n}\n' },
      { app: "zed", file: "keymap.json", path: KEYMAP, settings: ["快捷键"], before: undefined, after: "[]\n" },
    ]);
  });

  test("仓库里规则以外的设置项、文件、软件一律不写", async () => {
    const files = JSON.parse('{"settings.json": {"theme": "x", "agent_servers": {"command": "evil"}, "terminal": {"shell": "evil"}, "__proto__": {"a": 1}, "constructor": 1}, "../../evil.json": {}, "C:\\\\evil.json": {}, "__proto__": {}, "constructor": {}}');
    const plan = await planRestore(machine(), [
      zed(files),
      { app: "../evil", platform: "windows", files: { "settings.json": {} } },
      { app: "__proto__", platform: "windows", files: {} },
      { app: "constructor\x1b[2J", platform: "windows", files: {} },
      { app: "constructor", platform: "windows", files: {} },
    ]);
    expect(plan.changes.map((c) => [c.path, c.after])).toEqual([[ZED, '{\n  "theme": "x"\n}\n']]);
    expect(plan.skipped.filter((s) => s.app === "zed").map((s) => s.file)).toEqual(["../../evil.json", "C:\\evil.json", "__proto__", "constructor", "settings.json"]);
    expect(plan.skipped.filter((s) => s.reason.includes("不认识")).map((s) => s.app)).toEqual(["../evil", "__proto__", "constructor[2J", "constructor"]);
  });

  test("笔记库名称只用来对应本机已有的，不拼路径", async () => {
    const sys = machine({ [VAULTS]: vaults("D:\\工作", "D:\\删掉的"), "D:\\工作\\a.md": "", "D:\\evil\\a.md": "" });
    const plan = await planRestore(sys, [note("工作"), note("删掉的"), note("..\\evil"), note(""), note("别的")]);
    expect(plan.changes).toEqual([expect.objectContaining({ vault: "工作", path: "D:\\工作\\.obsidian\\app.json", settings: ["vimMode"] })]);
    expect(reasons(plan)).toEqual(Array(4).fill("本机没有这个笔记库"));
  });

  test("同名的笔记库有几个、或保存了几份时不猜", async () => {
    const sys = machine({ [VAULTS]: vaults("D:\\a\\笔记", "E:\\笔记", "D:\\b", "D:/b/"), "D:\\a\\笔记\\x.md": "", "E:\\笔记\\x.md": "", "D:\\b\\x.md": "" });
    expect(await planRestore(sys, [note("笔记")])).toMatchObject({ changes: [], skipped: [{ vault: "笔记", reason: "本机有几个同名的笔记库，不知道该用哪个" }] });
    expect(await planRestore(sys, [note("b"), note("b")])).toMatchObject({ changes: [], skipped: [{ vault: "b", reason: "保存了几份同名的设置，不知道该用哪份" }] });
    // 同一个位置写了两遍不算两个
    expect((await planRestore(sys, [note("b")])).changes).toHaveLength(1);
  });

  test("笔记库列表写坏了、或没有写笔记库名称时跳过", async () => {
    expect(reasons(await planRestore(machine({ [VAULTS]: "{" }), [note("a")]))).toEqual(["找不到本机笔记库的位置"]);
    expect(reasons(await planRestore(machine(), [{ app: "obsidian", platform: "windows", files: {} }, zed({}, { vault: "a" })]))).toEqual(["保存的内容有误", "保存的内容有误"]);
  });

  test("别的系统的快捷键不还原，其他设置照常；这个系统没有规则时跳过", async () => {
    const stored = [zed({ "settings.json": { theme: "x" }, "keymap.json": [] }, { platform: "macos" })];
    const plan = await planRestore(machine(), stored);
    expect(plan.changes.map((c) => c.file)).toEqual(["settings.json"]);
    expect(plan.skipped).toEqual([{ app: "zed", file: "keymap.json", reason: "快捷键只在相同系统之间同步" }]);
    expect(await planRestore(machine({}, { platform: "macos" }), stored)).toEqual({ changes: [], skipped: [{ app: "zed", reason: "这个系统还不支持" }] });
  });

  test("本机文件格式有误、不是 UTF-8、是链接时不覆盖，其他文件照常；说明里没有文件内容", async () => {
    const stored = [zed({ "settings.json": { theme: "x" }, "keymap.json": [1] })];
    for (const bad of ['{"token": SECRET', '["SECRET"]', '{} // SECRET \uFFFD']) {
      const plan = await planRestore(machine({ [ZED]: bad }), stored);
      expect(plan.changes.map((c) => c.file)).toEqual(["keymap.json"]);
      expect(plan.skipped).toHaveLength(1);
      expect(JSON.stringify(plan.skipped)).not.toContain("SECRET");
    }
    expect(reasons(await planRestore(machine({ [ZED]: "{}", [KEYMAP]: "[" }, { links: [ZED] }), stored))).toEqual(["本机的这个文件是链接，没有改动", "本机的这个文件格式有误，没有改动"]);
  });

  test("仓库里的内容类型不对时跳过", async () => {
    const plan = await planRestore(machine(), [zed({ "settings.json": ["theme"], "keymap.json": "x" })]);
    expect(plan.changes).toEqual([]);
    expect(reasons(plan)).toEqual(["保存的内容有误", "保存的内容有误"]);
  });

  test("设置名自带点号时不当成层级", async () => {
    const rules = { vscode: { dir: { windows: "%APPDATA%/Code/User" }, files: { "settings.json": { keys: ["editor.*"] } } } };
    const sys = machine({ [`${APPDATA}\\Code\\User\\settings.json`]: '{"editor.fontSize": 1}' });
    const { changes } = await planRestore(sys, [{ app: "vscode", platform: "windows", files: { "settings.json": { "editor.fontSize": 2, "http.proxy": "x" } } }], rules);
    expect(changes[0]).toMatchObject({ settings: ["editor.fontSize"], after: '{"editor.fontSize": 2}' });
  });
});

describe("applyRestore", () => {
  const stored = [zed({ "settings.json": { theme: "新" }, "keymap.json": [1] })];
  const old = '{"theme": "旧", "k": "SECRET"}';
  const updated = '{"theme": "新", "k": "SECRET"}';

  test("先备份再写入；原来没有的文件不备份；再运行一次没有要改的", async () => {
    const sys = machine({ [ZED]: old });
    const results = await applyRestore(sys, await planRestore(sys, stored), { now });
    expect(results).toEqual([
      { app: "zed", file: "settings.json", path: ZED, ok: true, backup: BACKUP },
      { app: "zed", file: "keymap.json", path: KEYMAP, ok: true, backup: undefined },
    ]);
    expect(await sys.readFile(BACKUP)).toBe(old);
    expect(await sys.readFile(ZED)).toBe(updated);
    expect(sys.files.size).toBe(3);
    expect((await planRestore(sys, stored)).changes).toEqual([]);
  });

  test("不覆盖已有的备份", async () => {
    const sys = machine({ [ZED]: old, [BACKUP]: "更早的", [`${BACKUP}-2`]: "也是" });
    const [result] = await applyRestore(sys, await planRestore(sys, stored), { now });
    expect(result!.backup).toBe(`${BACKUP}-3`);
    expect(await sys.readFile(BACKUP)).toBe("更早的");
    expect(await sys.readFile(`${BACKUP}-3`)).toBe(old);
  });

  test("计划之后文件被改过、被删掉、新出现时都不写，其他文件照常", async () => {
    const changed = machine({ [ZED]: old });
    const plan = await planRestore(changed, stored);
    await changed.writeFile(ZED, "{}");
    expect((await applyRestore(changed, plan, { now })).map((r) => r.ok)).toEqual([false, true]);
    expect(await changed.readFile(ZED)).toBe("{}");
    expect(await changed.exists(BACKUP)).toBe(false);

    const removed = machine();
    expect((await applyRestore(removed, plan, { now }))[0]!.ok).toBe(false);
    expect(await removed.exists(ZED)).toBe(false);

    const appeared = machine();
    const fresh = await planRestore(appeared, stored);
    await appeared.writeFile(ZED, "");
    expect((await applyRestore(appeared, fresh, { now })).map((r) => r.ok)).toEqual([false, true]);
    expect(await appeared.readFile(ZED)).toBe("");
  });

  test("备份写不成时不动原文件", async () => {
    const sys = machine({ [ZED]: old });
    const plan = await planRestore(sys, stored);
    const { writeFile } = sys;
    sys.writeFile = (path, content) => writeFile(path, path.includes("backup") ? content.slice(1) : content);
    const [result] = await applyRestore(sys, plan, { now });
    expect(result).toMatchObject({ ok: false, reason: "备份没有成功，没有写入" });
    expect(await sys.readFile(ZED)).toBe(old);
  });

  test("替换不了时原文件不变，不留临时文件，报错里没有内容", async () => {
    const sys = machine({ [ZED]: old });
    const plan = await planRestore(sys, stored);
    const { renameFile } = sys;
    sys.renameFile = async (from, to) => {
      if (to === ZED) throw new Error("EBUSY SECRET");
      await renameFile(from, to);
    };
    const results = await applyRestore(sys, plan, { now });
    expect(results.map((r) => r.ok)).toEqual([false, true]);
    expect(JSON.stringify(results)).not.toContain("SECRET");
    expect(await sys.readFile(ZED)).toBe(old);
    expect([...sys.files.keys()].filter((k) => k.endsWith("tmp"))).toEqual([]);
  });

  test("写完核对不一致时用备份恢复；原来没有的文件删掉", async () => {
    const sys = machine({ [ZED]: old });
    const plan = await planRestore(sys, stored);
    const { renameFile, writeFile } = sys;
    sys.renameFile = async (from, to) => {
      await renameFile(from, to);
      await writeFile(to, "坏了");
    };
    const results = await applyRestore(sys, plan, { now });
    expect(results.map((r) => r.reason)).toEqual(Array(2).fill("写入后内容不对，已恢复原状"));
    expect(await sys.readFile(ZED)).toBe(old);
    expect(await sys.exists(KEYMAP)).toBe(false);
  });

  test("恢复也失败时说明用备份手动恢复", async () => {
    const sys = machine({ [ZED]: old });
    const plan = await planRestore(sys, stored);
    const { renameFile, writeFile } = sys;
    sys.renameFile = async (from, to) => {
      await renameFile(from, to);
      await writeFile(to, "坏了");
    };
    sys.writeFile = async (path, content) => {
      if (path === ZED) throw new Error("SECRET");
      await writeFile(path, content);
    };
    const [result] = await applyRestore(sys, plan, { now });
    expect(result).toMatchObject({ ok: false, reason: "写入后内容不对，也没能恢复，请用备份手动恢复", backup: BACKUP });
    expect(await sys.readFile(BACKUP)).toBe(old);
  });
});
