import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { createFakeSys } from "../src/fake-sys.ts";
import { bundlePlace, formatBundle, kitFilePath, parseBundle, pickKitFile, replaceKitFile, writeKitFile, type KitBundle } from "../src/kit-file.ts";
import { createManifestReader } from "../src/manifest-reader.ts";
import { parseManifest } from "../src/manifest.ts";
import { formatStored, parseSettings, type StoredAppSettings } from "../src/settings-file.ts";

const KIT = `# 注释
schema_version: 1

packages:
  git: { winget: Git.Git, brew: git }

runtimes:
  python: ["3.10", "3.12"]

tools:
  "npm:cowsay": "1.20"
`;
const APPS: StoredAppSettings[] = [{ app: "zed", platform: "windows", files: { "settings.json": { theme: "浅色", tab_size: 2 } } }];
const now = new Date("2026-12-23T01:02:03.000Z");
const SAVED = formatBundle({ kit: KIT }, now);
const NEWER = JSON.stringify({ kitport: 2, kit: {} });

describe("formatBundle / parseBundle", () => {
  test("编号原样保存；没有编号的也能用", () => {
    const bundle = parseBundle(formatBundle({ kit: KIT, id: "abc" }, now)) as KitBundle;
    expect(bundle.id).toBe("abc");
    expect([bundlePlace(bundle), bundlePlace(parseBundle(SAVED) as KitBundle)]).toEqual(["file:abc", "file"]);
  });

  test("存好再读，软件清单和设置都不变", () => {
    const bundle = parseBundle(formatBundle({ kit: KIT, settings: formatStored(APPS) }, now)) as KitBundle;
    expect(bundle.savedAt).toBe("2026-12-23T01:02:03.000Z");
    const { manifest, errors } = parseManifest(bundle.kit, "清单");
    expect(errors).toEqual([]);
    expect(manifest).toEqual(parseManifest(KIT, "清单").manifest!);
    expect(manifest!.runtimes).toEqual({ python: ["3.10", "3.12"] });
    expect(parseSettings(bundle.settings!)).toEqual(APPS);
  });

  test("没有设置时不带 settings", () => {
    expect(Object.keys(JSON.parse(SAVED))).toEqual(["kitport", "saved_at", "kit"]);
    expect(parseBundle(SAVED)).not.toHaveProperty("settings");
  });

  test("带 BOM 也能读", () => {
    expect(parseBundle(`\uFEFF${SAVED}`)).toEqual(parseBundle(SAVED)!);
    expect(parseBundle(SAVED)).toBeDefined();
  });

  test.each([
    ["别的 JSON", '{"name": "x", "kit": {}}'],
    ["没有软件清单", '{"kitport": 1}'],
    ["软件清单不是对象", '{"kitport": 1, "kit": []}'],
    ["坏 JSON", SAVED.slice(0, -5)],
    ["数组", `[${SAVED}]`],
    ["null", "null"],
    ["空文件", ""],
  ])("不是 kp 存的：%s", (_, text) => {
    expect(parseBundle(text)).toBeUndefined();
  });

  test("更新版本的 kp 存的返回 newer", () => {
    expect(parseBundle(NEWER)).toBe("newer");
    // 新版可能换了 kit 的写法，仍然要提示升级
    expect(parseBundle(`{"kitport": 2, "kit": "x"}`)).toBe("newer");
  });
});

describe("kitFilePath", () => {
  const DOCS = "D:\\文档";
  const pathWith = (files: Record<string, string>, stdout = `\uFEFF${DOCS}\r\n`) =>
    kitFilePath(createFakeSys({ files, commands: () => ({ exitCode: 0, stdout, stderr: "" }) }));

  test("默认放在「文档」，找不到「文档」时放用户文件夹", async () => {
    expect(await pathWith({})).toBe(`${DOCS}\\kitport.json`);
    expect(await pathWith({}, "\r\n")).toBe("C:\\Users\\test\\kitport.json");
  });

  test("别的同名文件不覆盖，kp 存的（含更新版本）继续用", async () => {
    const [first, second] = [`${DOCS}\\kitport.json`, `${DOCS}\\kitport2.json`];
    expect(await pathWith({ [first]: "{}" })).toBe(second);
    expect(await pathWith({ [first]: "{}", [second]: SAVED })).toBe(second);
    expect(await pathWith({ [first]: "{}", [second]: "" })).toBe(`${DOCS}\\kitport3.json`);
    expect(await pathWith({ [first]: SAVED })).toBe(first);
    expect(await pathWith({ [first]: NEWER })).toBe(first);
  });
});

test("writeKitFile：换掉原来的内容，不留临时文件", async () => {
  const sys = createFakeSys({ files: { "D:\\kitport.json": "旧" } });
  await writeKitFile(sys, "D:\\kitport.json", "新");
  expect([...sys.files]).toEqual([["D:/kitport.json", "新"]]);
});

describe("replaceKitFile", () => {
  const FILE = "D:\\kitport.json";
  const saved = (kit: string, theme?: string) =>
    formatBundle({ kit: `schema_version: 1\n${kit}`, ...(theme && { settings: formatStored([{ app: "zed", platform: "windows", files: { "settings.json": { theme } } }]) }) }, now);

  test.each([
    ["内容相同，只是版本写法不同", saved('runtimes:\n  node: "20"\n'), saved('runtimes:\n  node: ["20", "22"]\n'), false],
    ["新文件多了设置", saved(""), saved("", "A"), false],
    ["少了一个版本", saved('runtimes:\n  node: ["20", "22"]\n'), saved('runtimes:\n  node: "22"\n'), true],
    ["设置的值不同", saved("", "A"), saved("", "B"), true],
    ["少了设置", saved("", "A"), saved(""), true],
  ])("%s", async (_, before, after, kept) => {
    const sys = createFakeSys({ files: { [FILE]: before } });
    const backup = await replaceKitFile(sys, FILE, after);
    expect(await sys.readFile(FILE)).toBe(after);
    expect(backup === undefined ? undefined : await sys.readFile(backup)).toBe(kept ? before : undefined);
  });

  test("只留最近 3 份和最早的一份", async () => {
    const sys = createFakeSys({ files: { [FILE]: saved("", "0") } });
    for (let i = 1; i <= 6; i++) await replaceKitFile(sys, FILE, saved("", String(i)), new Date(2026, 0, i));
    expect([...sys.files.keys()].flatMap((f) => f.split("kitport-backup-")[1] ?? [])).toEqual(["20260101-000000", "20260104-000000", "20260105-000000", "20260106-000000"]);
  });

  test("备份写不进去：不换", async () => {
    const sys = createFakeSys({ files: { [FILE]: saved("", "A") } });
    const { writeFile } = sys;
    sys.writeFile = async (path, text) => {
      if (path.includes("backup")) throw new Error("磁盘已满");
      return writeFile(path, text);
    };
    await expect(replaceKitFile(sys, FILE, saved("", "B"))).rejects.toThrow();
    expect(await sys.readFile(FILE)).toBe(saved("", "A"));
  });
});

describe("pickKitFile", () => {
  const pick = async (stdout: string, exitCode = 0, options: Parameters<typeof createFakeSys>[0] = {}) => {
    const sys = createFakeSys({ commands: () => ({ exitCode, stdout, stderr: "" }), ...options });
    return { path: await pickKitFile(sys, "选择 '清单'", "D:\\我的 文件"), calls: sys.execCalls };
  };

  test("选好、取消、窗口弹不出来", async () => {
    expect((await pick("\uFEFFD:\\软件 a\\kitport.json\r\n")).path).toBe("D:\\软件 a\\kitport.json");
    expect((await pick("\r\n")).path).toBe("");
    expect((await pick("", 1)).path).toBeUndefined();
  });

  test("远程连接、不是 Windows 时不弹窗", async () => {
    const none = { path: undefined, calls: [] };
    expect(await pick("D:\\a.json", 0, { env: { SSH_CONNECTION: "1" } })).toEqual(none);
    expect(await pick("/a.json", 0, { platform: "macos" })).toEqual(none);
  });

  test("标题和开始位置经环境变量传入，不拼进脚本", async () => {
    const { calls } = await pick("");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.env).toEqual({ KITPORT_PICK_TITLE: "选择 '清单'", KITPORT_PICK_START: "D:\\我的 文件" });
    expect(calls[0]!.args.join(" ")).not.toMatch(/清单|我的 文件/);
  });
});

describe("createManifestReader 读本机文件", () => {
  const read = (name: string, text: string) => createManifestReader(createFakeSys({ files: { [resolve(name)]: text } }))(name);

  test("kitport.json 返回其中的软件清单", async () => {
    const { text, source } = await read("kitport.json", formatBundle({ kit: KIT, settings: formatStored(APPS) }, now));
    expect(source).toBe(resolve("kitport.json"));
    expect(parseManifest(text, source)).toEqual({ errors: [], manifest: parseManifest(KIT, source).manifest! });
  });

  test("更新版本存的说明要升级", async () => {
    await expect(read("kitport.json", NEWER)).rejects.toThrow("kp update");
  });

  test("普通 kit.yaml 原样返回", async () => {
    expect((await read("kit.yaml", KIT)).text).toBe(KIT);
  });
});
