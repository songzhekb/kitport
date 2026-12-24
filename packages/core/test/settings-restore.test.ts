import { describe, expect, test } from "bun:test";
import { createFakeSys } from "../src/fake-sys.ts";
import type { StoredAppSettings } from "../src/settings-file.ts";
import { applyRestore, hasLocalSettings, planRestore } from "../src/settings-restore.ts";

const APPDATA = "C:\\Users\\test\\AppData\\Roaming";
const ZED = `${APPDATA}\\Zed\\settings.json`;
const KEYMAP = `${APPDATA}\\Zed\\keymap.json`;
const VAULTS = `${APPDATA}\\obsidian\\obsidian.json`;
const now = new Date(2026, 11, 21, 9, 30, 5);
const BACKUP = `${ZED}.kitport-backup-20261221-093005`;

const machine = (files: Record<string, string> = {}, extra: { platform?: "windows" | "macos"; links?: string[] } = {}) => createFakeSys({ env: { APPDATA }, files, ...extra });
const zed = (files: Record<string, unknown>, extra: Partial<StoredAppSettings> = {}): StoredAppSettings => ({ app: "zed", platform: "windows", files, ...extra });
const note = (files: Record<string, unknown> = { "app.json": { vimMode: true } }): StoredAppSettings => ({ app: "obsidian", platform: "windows", files });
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
      app: "zed", file: "settings.json", path: ZED, settings: ["theme", "terminal > dock"], replaced: ["theme"], before: text,
      after: text.replace("旧", "新").replace('"zsh" }', '"zsh", "dock": "right" }'),
    }]);
    expect(sys.files).toEqual(before);
  });

  test("replaced：本机已有不同的值才算；整份的文件有内容才算；外层不是对象时会整个换掉", async () => {
    const replaced = async (local: string, keymap: string) => {
      const sys = machine({ [ZED]: local, [KEYMAP]: keymap });
      return (await planRestore(sys, [zed({ "settings.json": { theme: "新", terminal: { dock: "right" } }, "keymap.json": [{ bindings: {} }] })])).changes.map((c) => c.replaced);
    };
    expect(await replaced('{"terminal": {"dock": "left"}}', "// 空的\n[]")).toEqual([["terminal > dock"], undefined]);
    expect(await replaced('{"terminal": 1, "theme": null}', '[{"context": "x"}]')).toEqual([["theme", "terminal > dock"], ["快捷键"]]);
    expect(await replaced('{"vim_mode": true, "terminal": {"shell": "zsh"}}', "[]")).toEqual([undefined, undefined]);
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

  test("Obsidian：同一份设置用到本机的几个仓库，不看名称；删掉的不管，写了两遍的只算一个", async () => {
    const sys = machine({ [VAULTS]: vaults("D:\\工作", "D:\\删掉的", "D:\\b", "D:/b/"), "D:\\工作\\a.md": "", "D:\\b\\x.md": "" });
    const { changes, skipped } = await planRestore(sys, [note()]);
    expect(changes.map((c) => [c.vault, c.path])).toEqual([["工作", "D:\\工作\\.obsidian\\app.json"], ["b", "D:\\b\\.obsidian\\app.json"]]);
    expect(skipped).toEqual([]);
    // 只用到选中的
    expect((await planRestore(sys, [note()], undefined, { use: (path) => path === "D:\\b" })).changes.map((c) => c.vault)).toEqual(["b"]);
    expect(await planRestore(sys, [note()], undefined, { use: () => false })).toEqual({ changes: [], skipped: [] });
  });

  test("还没有仓库、仓库列表写坏了、保存了几份时跳过", async () => {
    expect(reasons(await planRestore(machine(), [note()]))).toEqual(["本机还没有仓库。先在 Obsidian 里打开一个文件夹，再运行 kp sync"]);
    expect(reasons(await planRestore(machine({ [VAULTS]: "{" }), [note()]))).toEqual(["找不到本机 Obsidian 仓库的位置"]);
    expect(await planRestore(machine(), [note(), note()])).toMatchObject({ changes: [], skipped: [{ reason: "保存了几份同名的设置，不知道该用哪份" }] });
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

  describe("只留最近 3 份和最早的一份备份", () => {
    const at = (suffix: string) => `${ZED}.kitport-backup-${suffix}`;
    const names = (sys: ReturnType<typeof machine>) => [...sys.files.keys()].map((k) => k.split("/").at(-1)!).sort();

    test("删掉更早的，同一秒的按编号；名称相似的、文件夹、链接、别的文件的备份都不碰", async () => {
      const others = [`${at("20200101-000000")}.txt`, at("20200101"), at("20200101-000000-x"), `${ZED}.bak`, `${KEYMAP}.kitport-backup-20200101-000000`, `${APPDATA}\\Zed\\my-settings.json.kitport-backup-20200101-000000`, at("20200102-000000")];
      const keep = [at("20261220-000000-10"), at("20261220-000000-9")];
      const drop = [at("20261220-000000-2"), at("20261220-000000")];
      const oldest = at("20250101-000000");
      const folder = `${at("20200103-000000")}\\a.txt`;
      const sys = machine(Object.fromEntries([[ZED, old], ...[...others, ...keep, ...drop, oldest, folder].map((f) => [f, "x"])]), { links: [at("20200102-000000")] });
      const [result] = await applyRestore(sys, await planRestore(sys, [zed({ "settings.json": { theme: "新" } })]), { now });
      expect(result).toMatchObject({ ok: true, backup: BACKUP });
      expect(names(sys)).toEqual([ZED, BACKUP, folder, oldest, ...others, ...keep].map((f) => f.split("\\").at(-1)!).sort());
    });

    test("电脑时间往回调过：这次的备份仍然留下", async () => {
      const later = ["20270101-000000", "20270102-000000", "20270103-000000", "20270104-000000"].map(at);
      const sys = machine(Object.fromEntries([[ZED, old], ...later.map((f) => [f, "x"])]));
      await applyRestore(sys, await planRestore(sys, stored), { now });
      expect(await Promise.all([BACKUP, ...later].map((f) => sys.exists(f)))).toEqual([true, true, false, true, true]);
    });

    test("删不掉、读不了文件夹：仍然算成功", async () => {
      const early = ["20250101-000000", "20250102-000000", "20250103-000000"].map(at);
      for (const broken of ["removeFile", "readDir"] as const) {
        const sys = machine(Object.fromEntries([[ZED, old], ...early.map((f) => [f, "x"])]));
        sys[broken] = async () => {
          throw new Error("EPERM");
        };
        expect((await applyRestore(sys, await planRestore(sys, stored), { now })).map((r) => r.ok)).toEqual([true, true]);
        expect(await sys.exists(early[0]!)).toBe(true);
      }
    });

    test("没有写成功时不删", async () => {
      const early = ["20250101-000000", "20250102-000000", "20250103-000000"].map(at);
      const sys = machine(Object.fromEntries([[ZED, old], ...early.map((f) => [f, "x"])]));
      const plan = await planRestore(sys, stored);
      sys.renameFile = async () => {
        throw new Error("EBUSY");
      };
      await applyRestore(sys, plan, { now });
      for (const f of early) expect(await sys.exists(f)).toBe(true);
    });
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

  test.each(["内容不对", "写到一半出错"])("备份写不成时不动原文件，不留下坏的备份：%s", async (problem) => {
    const sys = machine({ [ZED]: old });
    const plan = await planRestore(sys, stored);
    const { writeFile } = sys;
    sys.writeFile = async (path, content) => {
      await writeFile(path, path.includes("backup") ? content.slice(1) : content);
      if (path.includes("backup") && problem === "写到一半出错") throw new Error("磁盘已满");
    };
    const [result] = await applyRestore(sys, plan, { now });
    expect(result).toMatchObject({ ok: false, reason: "备份没有成功，没有写入" });
    expect(await sys.readFile(ZED)).toBe(old);
    expect([...sys.files.keys()].filter((k) => k.includes("backup"))).toEqual([]);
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

test("hasLocalSettings：有任意一个设置文件、或有仓库才算", async () => {
  const has = (files: Record<string, string>, app: string) => hasLocalSettings(machine(files), app);
  expect(await has({}, "zed")).toBe(false);
  expect(await has({ [`${APPDATA}\\Zed\\other.json`]: "{}" }, "zed")).toBe(false);
  expect(await has({ [KEYMAP]: "[]" }, "zed")).toBe(true);
  expect(await has({}, "obsidian")).toBe(false);
  expect(await has({ [VAULTS]: vaults("D:\\已删除") }, "obsidian")).toBe(false);
  expect(await has({ [VAULTS]: vaults("D:\\n"), "D:\\n\\a.md": "" }, "obsidian")).toBe(true);
  expect(await has({}, "unknown")).toBe(false);
});
