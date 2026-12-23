import { describe, expect, test } from "bun:test";
import { appName } from "../src/apps.ts";
import { createFakeSys } from "../src/fake-sys.ts";
import { parseJsonc, pickKeys, scanSettings, settingsRules, type KeyRule, type SettingsRules, type VaultHistory } from "../src/settings.ts";

const APPDATA = "C:\\Users\\test\\AppData\\Roaming";
const ZED = `${APPDATA}\\Zed\\settings.json`;
const machine = (files: Record<string, string>, platform: "windows" | "macos" = "windows") => createFakeSys({ platform, env: { APPDATA }, files });

const [WORK, HOME, FRESH] = ["D:\\示例\\工作", "D:\\示例\\生活", "D:\\示例\\新的"] as const;
type VaultFiles = Record<string, unknown>;
/** 几个仓库，最近打开的写在前面；内容是文字时原样写入 */
const vaultMachine = (...vaults: [path: string, files: VaultFiles][]) =>
  machine({
    // 列表里反过来排：顺序要看 ts，不能看写在哪
    [`${APPDATA}\\obsidian\\obsidian.json`]: JSON.stringify({ vaults: Object.fromEntries(vaults.map(([path], i) => [`v${i}`, { path, ts: 100 - i }]).reverse()) }),
    ...Object.fromEntries(vaults.flatMap(([path, files]) => Object.entries(files).map(([name, c]) => [`${path}\\.obsidian\\${name}`, typeof c === "string" ? c : JSON.stringify(c)]))),
  });
const scanVaults = async (sys: ReturnType<typeof machine>, history: Partial<VaultHistory> = {}) => {
  const { apps, warnings } = await scanSettings(sys, undefined, { unused: [], seen: {}, latest: {}, ...history });
  expect(apps).toHaveLength(1);
  return { app: apps[0]!, files: Object.fromEntries(apps[0]!.files.map((f) => [f.name, f.content])), warnings };
};

describe("parseJsonc", () => {
  test("注释、多余的逗号、BOM；字符串里的 // 和逗号不动", () => {
    const text = '\uFEFF// 说明\n{\n  "url": "https://a.b/*c*/", /* 块 */\n  "s": ",}\\"//",\n  "list": [1, 2, // 尾\n  ],\n}\n';
    expect(parseJsonc(text)).toEqual({ url: "https://a.b/*c*/", s: ',}"//', list: [1, 2] });
  });
  test("空文件当成没有设置；写坏的报错", () => {
    expect(parseJsonc(" \n// 只有注释\n")).toEqual({});
    expect(() => parseJsonc('{"a": ')).toThrow();
  });
});

describe("pickKeys", () => {
  test("只取列出的；子项、末尾的 *、名称里带点的都认得", () => {
    const value = { theme: "x", "editor.fontSize": 14, "editor.fontFamily": "F", "http.proxy": "p", terminal: { dock: "right", shell: "s" }, agent: "off" };
    const { picked, synced, skipped } = pickKeys(value, ["theme", "editor.*", { terminal: ["dock"] }, { agent: ["enabled"] }]);
    expect(picked).toEqual({ theme: "x", "editor.fontSize": 14, "editor.fontFamily": "F", terminal: { dock: "right" } });
    expect(synced).toEqual(["theme", "editor.fontSize", "editor.fontFamily", "terminal > dock"]);
    // agent 的写法和规则对不上时不取
    expect(skipped).toEqual(["http.proxy", "terminal > shell", "agent"]);
  });
  test("子项都没列出时，不留空的外层", () => {
    expect(pickKeys({ terminal: { env: {} } }, [{ terminal: ["dock"] }]).picked).toEqual({});
  });
  test("名称是 __proto__、constructor 时当成普通的、没列出的设置", () => {
    const { picked, skipped } = pickKeys(JSON.parse('{"__proto__": {"a": 1}, "constructor": 1}'), [{ terminal: ["dock"] }]);
    expect(picked).toEqual({});
    expect(skipped).toEqual(["__proto__", "constructor"]);
  });
});

describe("scanSettings", () => {
  test("Zed：没列出的只有名称，内容不会出现在结果里", async () => {
    const sys = machine({
      [ZED]: `{
        // 外观
        "theme": { "mode": "dark", "dark": "One Dark" },
        "buffer_font_family": "JetBrains Mono",
        "ui_font_family": ".ZedSans",
        "terminal": { "dock": "right", "font_family": "Cascadia Code", "shell": { "program": "SECRET-PATH" }, "env": { "TOKEN": "SECRET-ENV" } },
        "language_models": { "openai": { "api_url": "SECRET-URL" } },
        "agent_servers": { "x": { "env": { "API_KEY": "SECRET-KEY" } } },
      }`,
      [`${APPDATA}\\Zed\\keymap.json`]: "[]",
    });
    const before = new Map(sys.files);
    const scan = await scanSettings(sys);
    expect(scan.warnings).toEqual([]);
    expect(scan.apps).toHaveLength(1);
    const [zed] = scan.apps;
    expect(zed!.app).toBe("zed");
    expect(zed!.synced).toEqual(["theme", "buffer_font_family", "ui_font_family", "terminal > dock", "terminal > font_family", "快捷键"]);
    expect(zed!.skipped).toEqual(["terminal > shell", "terminal > env", "language_models", "agent_servers"]);
    // Zed 自带的字体不用装
    expect(zed!.fonts).toEqual(["JetBrains Mono", "Cascadia Code"]);
    expect(JSON.stringify(scan)).not.toContain("SECRET");
    expect(sys.files).toEqual(before);
  });

  test("Obsidian：没有设置的仓库不算；只读设置，不读笔记", async () => {
    const sys = machine({
      [`${APPDATA}\\obsidian\\obsidian.json`]: JSON.stringify({ vaults: { a: { path: "D:\\笔记\\工作" }, b: { path: "D:\\空的" } } }),
      "D:\\笔记\\工作\\.obsidian\\appearance.json": '{"baseFontSize": 18, "textFontFamily": "Yu Gothic UI, \\"Noto Sans\\""}',
      "D:\\笔记\\工作\\.obsidian\\app.json": '{"vimMode": true, "attachmentFolderPath": "私人"}',
      "D:\\笔记\\工作\\.obsidian\\workspace.json": '{"lastOpenFiles": ["私人/日记.md"]}',
      "D:\\笔记\\工作\\日记.md": "私人内容",
    });
    const read: string[] = [];
    const { readFile } = sys;
    sys.readFile = (path) => (read.push(path), readFile(path));
    const { apps } = await scanSettings(sys);
    const files = { "appearance.json": { baseFontSize: 18, textFontFamily: 'Yu Gothic UI, "Noto Sans"' }, "app.json": { vimMode: true } };
    expect(apps).toEqual([
      {
        app: "obsidian",
        vaults: [{ path: "D:\\笔记\\工作", files }],
        files: Object.entries(files).map(([name, content]) => ({ name, content })),
        synced: ["baseFontSize", "textFontFamily", "vimMode"],
        skipped: ["attachmentFolderPath"],
        fonts: ["Yu Gothic UI", "Noto Sans"],
      },
    ]);
    expect(JSON.stringify(apps)).not.toContain("私人");
    expect(read.filter((p) => /\.md$|workspace/.test(p))).toEqual([]);
  });

  test("设置文件写坏了：说明是哪个文件，不带文件内容，其他软件照常", async () => {
    const { apps, warnings } = await scanSettings(machine({
      [ZED]: '{"token": SECRET',
      [`${APPDATA}\\obsidian\\obsidian.json`]: JSON.stringify({ vaults: { a: { path: "D:\\v" } } }),
      "D:\\v\\.obsidian\\app.json": '{"vimMode": true}',
    }));
    expect(warnings).toEqual([`settings.json 读不了，可能格式有误：${ZED}`]);
    expect(apps.map((a) => a.app)).toEqual(["obsidian"]);
  });

  test("没有设置文件、这个系统还不支持时，什么都不列", async () => {
    expect(await scanSettings(machine({}))).toEqual({ apps: [], warnings: [] });
    expect(await scanSettings(machine({ [ZED]: '{"theme": "x"}' }, "macos"))).toEqual({ apps: [], warnings: [] });
  });

  test("加一个软件只要加一段规则", async () => {
    const rules: SettingsRules = { vscode: { dir: { windows: "%APPDATA%/Code/User" }, files: { "settings.json": { keys: ["editor.*"], fonts: ["editor.fontFamily"] } } } };
    const { apps } = await scanSettings(machine({ [`${APPDATA}\\Code\\User\\settings.json`]: '{"editor.fontFamily": "Fira Code, monospace", "http.proxy": "x"}' }), rules);
    expect(apps[0]).toMatchObject({ app: "vscode", synced: ["editor.fontFamily"], skipped: ["http.proxy"] });
  });
});

describe("scanSettings：合并 Obsidian 仓库", () => {
  test("各仓库独有的都保留，名称不重复；字体只算最后采用的", async () => {
    const work = { "appearance.json": { textFontFamily: "Font A", baseFontSize: 18 }, "app.json": { vimMode: true, attachmentFolderPath: "x" } };
    const home = { "appearance.json": { textFontFamily: "Font B", monospaceFontFamily: "Font C" }, "app.json": { vimMode: true, tabSize: 2, attachmentFolderPath: "y" } };
    // 只有不同步的设置项
    const other = { "app.json": { userIgnoreFilters: ["z"] } };
    const { app, files } = await scanVaults(vaultMachine([FRESH, other], [WORK, work], [HOME, home]));
    expect(files).toEqual({ "appearance.json": { textFontFamily: "Font A", baseFontSize: 18, monospaceFontFamily: "Font C" }, "app.json": { vimMode: true, tabSize: 2 } });
    expect(app.vaults).toEqual([
      { path: WORK, files: { "appearance.json": work["appearance.json"], "app.json": { vimMode: true } } },
      { path: HOME, files: { "appearance.json": home["appearance.json"], "app.json": { vimMode: true, tabSize: 2 } } },
    ]);
    expect([...app.synced].sort()).toEqual(["baseFontSize", "monospaceFontFamily", "tabSize", "textFontFamily", "vimMode"]);
    expect([...app.skipped].sort()).toEqual(["attachmentFolderPath", "userIgnoreFilters"]);
    expect([...app.fonts].sort()).toEqual(["Font A", "Font C"]);
    expect(app.conflicts).toEqual(["textFontFamily"]);
  });

  test("值不同时：同步后改过的 > 和上次同步一样的 > 最近打开的；只有最后一种算冲突", async () => {
    const recent = { "app.json": { tabSize: 8 } };
    const older = { "app.json": { tabSize: 2 } };
    const merge = async (history: Partial<VaultHistory>) => {
      const { app, files } = await scanVaults(vaultMachine([WORK, recent], [HOME, older]), history);
      return { value: files["app.json"], conflicts: app.conflicts, hasField: "conflicts" in app };
    };
    const seen4 = { "app.json": { tabSize: 4 } };
    // 较早打开的改过，最近打开的没改，而且和上次同步的一样
    expect(await merge({ seen: { [WORK]: recent, [HOME]: seen4 }, latest: { obsidian: recent } })).toEqual({ value: { tabSize: 2 }, conflicts: undefined, hasField: false });
    // 都没改过
    expect(await merge({ seen: { [WORK]: recent, [HOME]: older }, latest: { obsidian: older } })).toEqual({ value: { tabSize: 2 }, conflicts: undefined, hasField: false });
    // 上次同步的值现在哪里都没有
    expect(await merge({ seen: { [WORK]: recent, [HOME]: older }, latest: { obsidian: seen4 } })).toEqual({ value: { tabSize: 8 }, conflicts: ["tabSize"], hasField: true });
  });

  test("两个仓库都在同步后改过、改得不一样：用最近打开的，算冲突", async () => {
    const seen = { "app.json": { tabSize: 4 } };
    const { app, files } = await scanVaults(vaultMachine([WORK, { "app.json": { tabSize: 8 } }], [HOME, { "app.json": { tabSize: 2 } }]), { seen: { [WORK]: seen, [HOME]: seen }, latest: { obsidian: seen } });
    expect(files["app.json"]).toEqual({ tabSize: 8 });
    expect(app.conflicts).toEqual(["tabSize"]);
  });

  test("整份的文件也逐项合并，冲突只写一次文件的名称", async () => {
    const { app, files } = await scanVaults(
      vaultMachine(
        [WORK, { "core-plugins.json": { graph: true, canvas: true, backlink: true }, "hotkeys.json": { "app:a": [{ key: "A" }] } }],
        [HOME, { "core-plugins.json": { graph: false, canvas: false, outline: true }, "hotkeys.json": { "app:a": [{ key: "A" }], "app:b": [] } }],
      ),
    );
    expect(files).toEqual({ "core-plugins.json": { graph: true, canvas: true, backlink: true, outline: true }, "hotkeys.json": { "app:a": [{ key: "A" }], "app:b": [] } });
    expect(app.conflicts).toEqual(["核心插件开关"]);
    expect(app.synced).toEqual(["核心插件开关", "快捷键"]);
  });

  test("选了不用的仓库完全不读", async () => {
    const sys = vaultMachine([HOME, { "app.json": "{写坏了" }], [WORK, { "app.json": { tabSize: 2 } }]);
    const read: string[] = [];
    const { readFile } = sys;
    sys.readFile = (path) => (read.push(path), readFile(path));
    const { app, files, warnings } = await scanVaults(sys, { unused: [HOME] });
    expect(files).toEqual({ "app.json": { tabSize: 2 } });
    expect(app.vaults!.map((v) => v.path)).toEqual([WORK]);
    expect(warnings).toEqual([]);
    expect(read.filter((p) => p.startsWith(HOME))).toEqual([]);
  });

  test("刚建的仓库带着默认值、又是最近打开的：不盖掉同步过的值，新的设置项照样加入", async () => {
    const synced = { "app.json": { tabSize: 2 }, "core-plugins.json": { graph: false } };
    const fresh = { "app.json": { tabSize: 4, vimMode: false }, "core-plugins.json": { graph: true } };
    const { app, files } = await scanVaults(vaultMachine([FRESH, fresh], [WORK, synced]), { seen: { [WORK]: synced }, latest: { obsidian: synced } });
    expect(files).toEqual({ "app.json": { tabSize: 2, vimMode: false }, "core-plugins.json": { graph: false } });
    expect(app).not.toHaveProperty("conflicts");
  });

  test("一个仓库的文件写坏了：说明是哪个，不带内容，其他仓库照常合并", async () => {
    const { app, files, warnings } = await scanVaults(vaultMachine([WORK, { "app.json": '{"tabSize": SECRET', "appearance.json": { baseFontSize: 18 } }], [HOME, { "app.json": { tabSize: 2 } }]));
    expect(files).toEqual({ "appearance.json": { baseFontSize: 18 }, "app.json": { tabSize: 2 } });
    expect(app.vaults!.map((v) => v.path)).toEqual([WORK, HOME]);
    expect(warnings).toEqual([`app.json 读不了，可能格式有误：${WORK}\\.obsidian\\app.json`]);
  });
});

describe("settings.yaml 数据", () => {
  const names = (rules: KeyRule[]): string[] => rules.flatMap((r) => (typeof r === "string" ? [r] : Object.entries(r).flatMap(([k, v]) => [k, ...names(v)])));
  const files = Object.entries(settingsRules).flatMap(([app, r]) => Object.entries(r.files).map(([name, f]) => ({ at: `${app} ${name}`, f })));

  test("软件都在 apps.yaml 里", () => {
    for (const app of Object.keys(settingsRules)) expect(appName(app), app).not.toBe(app);
  });
  test("每个文件写了 keys 或 whole；没有重复；* 只在末尾；字体项都允许同步", () => {
    for (const { at, f } of files) {
      expect(Boolean(f.keys) !== Boolean(f.whole), at).toBe(true);
      const top = (f.keys ?? []).filter((r) => typeof r === "string");
      expect(new Set(top).size, at).toBe(top.length);
      for (const n of names(f.keys ?? [])) expect(n.slice(0, -1), `${at} ${n}`).not.toContain("*");
      const sample = (rules: KeyRule[]): Record<string, unknown> =>
        Object.assign({}, ...rules.map((r) => (typeof r === "string" ? { [r]: "F" } : Object.fromEntries(Object.entries(r).map(([k, v]) => [k, sample(v)])))));
      expect(pickKeys(sample(f.fonts ?? []), f.keys ?? []).skipped, at).toEqual([]);
    }
  });
  test("没有列入可能放密钥、环境变量、命令的设置项", () => {
    const risky = /token|secret|passw|credential|proxy|api_?key|(^|_)env$|^shell$|_servers$|^language_models$|^lsp$|^ssh/i;
    expect(files.flatMap(({ f }) => names(f.keys ?? [])).filter((n) => risky.test(n))).toEqual([]);
  });
});
