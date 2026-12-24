import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { createFakeSys, type FakeSysOptions } from "../src/fake-sys.ts";
import { addVersion, bundlePlace, cloudFolder, compareBundle, downloadsDir, findDownloadedKits, findKitFiles, formatBundle, kitFilePath, knownVersions, parseBundle, pickKitFile, replaceKitFile, tidyKitBackups, writeKitFile, type KitBundle, type KitVersion } from "../src/kit-file.ts";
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

test("writeKitFile：换不了时报错，原来的不变，不留临时文件", async () => {
  const sys = createFakeSys({ files: { "D:\\kitport.json": "旧" } });
  sys.renameFile = async () => {
    throw new Error("正在使用");
  };
  await expect(writeKitFile(sys, "D:\\kitport.json", "新")).rejects.toThrow("正在使用");
  expect([...sys.files]).toEqual([["D:/kitport.json", "旧"]]);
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

  const BACKUPS = "C:\\Users\\test\\.kitport\\backups";
  const paths = (sys: ReturnType<typeof createFakeSys>) => [...sys.files.keys()].map((f) => f.replaceAll("/", "\\")).sort();
  const sorted = (...files: string[]) => files.sort();

  test.each([FILE, "E:\\U 盘\\我的清单.json"])("只留最近 1 份，放在 ~/.kitport/backups；同一秒内两次、时间往回调过也一样：%s", async (file) => {
    const sys = createFakeSys({ files: { [file]: saved("", "0") } });
    for (const [i, day] of [2, 3, 3, 1].entries()) {
      const backup = await replaceKitFile(sys, file, saved("", String(i + 1)), new Date(2026, 0, day));
      expect(backup).toBe(`${BACKUPS}\\kitport-2026010${day}-000000${i === 2 ? "-2" : ""}.json`);
      expect(paths(sys)).toEqual(sorted(file, backup!));
      expect(await sys.readFile(backup!)).toBe(saved("", String(i)));
    }
  });

  test("先写好新备份、换好清单，再删旧的", async () => {
    const last = `${BACKUPS}\\kitport-20250101-000000.json`;
    const sys = createFakeSys({ files: { [FILE]: saved("", "A"), [last]: saved("", "0") } });
    const { removeFile } = sys;
    const removed: string[] = [];
    sys.removeFile = async (path) => {
      expect(await sys.readFile(`${BACKUPS}\\kitport-20260101-000000.json`)).toBe(saved("", "A"));
      expect(await sys.readFile(FILE)).toBe(saved("", "B"));
      removed.push(path);
      return removeFile(path);
    };
    await replaceKitFile(sys, FILE, saved("", "B"), new Date(2026, 0, 1));
    expect(removed).toEqual([last]);
  });

  test.each(["写不进去", "写坏了", "清单换不了"])("%s：旧清单和旧备份都还在，不多留文件", async (problem) => {
    const files = { [FILE]: saved("", "A"), [`${BACKUPS}\\kitport-20250101-000000.json`]: saved("", "0"), [`${FILE}.kitport-backup-20240101-000000`]: saved("", "1") };
    const sys = createFakeSys({ files });
    const before = new Map(sys.files);
    const { writeFile, renameFile } = sys;
    sys.writeFile = async (path, text) => {
      if (problem === "写不进去" && path.includes("backups")) throw new Error("磁盘已满");
      return writeFile(path, problem === "写坏了" && path.includes("backups") ? text.slice(1) : text);
    };
    sys.renameFile = async (from, to) => {
      if (problem === "清单换不了" && to === FILE) throw new Error("正在使用");
      return renameFile(from, to);
    };
    await expect(replaceKitFile(sys, FILE, saved("", "B"))).rejects.toThrow();
    expect(sys.files).toEqual(before);
  });

  test("原来的不是 UTF-8、备份会丢内容：不换", async () => {
    const sys = createFakeSys({ files: { [FILE]: "\uFFFD\uFFFD" } });
    await expect(replaceKitFile(sys, FILE, saved(""))).rejects.toThrow();
    expect([...sys.files.values()]).toEqual(["\uFFFD\uFFFD"]);
  });

  describe("tidyKitBackups：以前留在清单旁边的", () => {
    const beside = (stamp: string, name = "kitport.json") => `D:\\${name}.kitport-backup-${stamp}`;
    const own = (stamp: string) => `${BACKUPS}\\kitport-${stamp}.json`;
    const all = (...files: string[]) => Object.fromEntries([FILE, ...files].map((f, i) => [f, saved("", String(i))]));

    test("最新的 1 份挪过去，其余删掉；再运行一次不变", async () => {
      const latest = beside("20261224-000000-10");
      const files = all(beside("20261224-000000-9"), latest, beside("20250101-000000"), beside("20261223-000000", "kitport (1).json"), own("20261220-000000"));
      const sys = createFakeSys({ files });
      for (let i = 0; i < 2; i++) {
        await tidyKitBackups(sys, FILE);
        expect(paths(sys)).toEqual(sorted(FILE, own("20261224-000000")));
        expect(await sys.readFile(own("20261224-000000"))).toBe(files[latest]!);
      }
    });

    test("新位置的更新、或已经挪过时，旁边的直接删掉", async () => {
      for (const stamp of ["20261225-000000", "20261224-000000"]) {
        const files = all(beside("20261224-000000"), own(stamp));
        const sys = createFakeSys({ files });
        await tidyKitBackups(sys, FILE);
        expect(paths(sys)).toEqual(sorted(FILE, own(stamp)));
        expect(await sys.readFile(own(stamp))).toBe(files[own(stamp)]!);
      }
    });

    test("换清单时一起处理；不用备份时也处理", async () => {
      const sys = createFakeSys({ files: all(beside("20261224-000000")) });
      const backup = await replaceKitFile(sys, FILE, saved("", "新"), new Date(2026, 0, 1));
      expect(paths(sys)).toEqual(sorted(FILE, backup!));
      await sys.writeFile(beside("20261224-000000"), saved(""));
      expect(await replaceKitFile(sys, FILE, saved("", "新"))).toBeUndefined();
      expect(paths(sys)).toEqual(sorted(FILE, own("20261224-000000")));
    });

    test("名字相近的、链接、文件夹、认不出的都不碰", async () => {
      const link = beside("20270101-000000");
      const ownLink = own("20270102-000000");
      const others = [
        beside("20260101"), beside("20260101-000000-x"), `${beside("20260101-000000")}.txt`, beside("20260101-000000", "my-kitport.json"), beside("20260101-000000", "settings.json"),
        `${beside("20270103-000000")}\\a.txt`, link, ownLink, own("最早的"), `${BACKUPS}\\my-kitport-20260101-000000.json`, `${own("20270104-000000")}\\a.txt`, `${BACKUPS}\\user-path-20260101-000000.txt`,
      ];
      const bad = { [beside("20270105-000000")]: "{}", [beside("20270106-000000")]: NEWER };
      const sys = createFakeSys({ files: { ...all(...others, beside("20261224-000000")), ...bad }, links: [link, ownLink] });
      await tidyKitBackups(sys, FILE);
      expect(paths(sys)).toEqual(sorted(FILE, ...others, ...Object.keys(bad), own("20261224-000000")));
    });

    test("直接拿备份当清单用时，不删它", async () => {
      const kit = own("20260101-000000");
      const sys = createFakeSys({ files: { [kit]: saved(""), [own("20260102-000000")]: saved(""), [own("20260103-000000")]: saved("") } });
      await tidyKitBackups(sys, kit);
      expect(paths(sys)).toEqual([kit, own("20260103-000000")]);
    });

    test("挪不动时一份都不删；删不掉、读不了文件夹时不抛异常", async () => {
      for (const broken of ["writeFile", "removeFile", "readDir"] as const) {
        const files = all(beside("20261224-000000"), beside("20261223-000000"));
        const sys = createFakeSys({ files });
        sys[broken] = async () => {
          throw new Error("EPERM");
        };
        // 多运行几次也不会越来越多
        for (let i = 0; i < 2; i++) await tidyKitBackups(sys, FILE);
        expect(paths(sys)).toEqual(sorted(...Object.keys(files), ...(broken === "removeFile" ? [own("20261224-000000")] : [])));
      }
    });

    test("没有要处理的：不读文件", async () => {
      const sys = createFakeSys({ files: all(own("20261224-000000")) });
      sys.readFile = async () => expect.unreachable();
      sys.isLink = async () => expect.unreachable();
      const before = new Map(sys.files);
      await tidyKitBackups(sys, FILE);
      await tidyKitBackups(createFakeSys(), FILE);
      expect(sys.files).toEqual(before);
    });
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

describe("来源电脑和版本记录", () => {
  test("原样保存；旧版 kp 认识的部分不变", () => {
    const text = formatBundle({ kit: KIT, settings: formatStored(APPS), id: "abc", from: "HOME-PC", history: ["b", "a"] }, now);
    expect(parseBundle(text)).toMatchObject({ from: "HOME-PC", history: ["b", "a"] });
    const { from, history, ...known } = JSON.parse(text);
    expect(`${JSON.stringify(known, null, 2)}\n`).toBe(formatBundle({ kit: KIT, settings: formatStored(APPS), id: "abc" }, now));
    expect(known.kitport).toBe(1);
  });

  test("最多 50 个，留新的；不含自己、不重复；空的也写", () => {
    const history = (list: string[]) => (parseBundle(formatBundle({ kit: KIT, history: list }, now)) as KitBundle).history;
    const many = Array.from({ length: 60 }, (_, i) => `v${60 - i}`);
    expect(history([now.toISOString(), "v60", ...many])).toEqual(many.slice(0, 50));
    expect(history([])).toEqual([]);
  });

  test("写法不对的当作没有", () => {
    const parsed = (extra: object) => parseBundle(JSON.stringify({ kitport: 1, saved_at: "x", kit: {}, ...extra }));
    expect(parsed({ from: 1, history: "a" })).toEqual({ savedAt: "x", kit: "{}" });
    expect(parsed({ from: "\x1b[31mPC", history: ["a", 1] })).toEqual({ savedAt: "x", kit: "{}", history: ["a"] });
  });
});

/** 一台用文件同步的电脑：保存、读对方的文件，都记进 versions */
class Pc {
  versions: KitVersion[] = [];
  /** 时间写成当天几点几分，如 0900 */
  save(hhmm: string, content = "", old = false): KitBundle {
    const time = new Date(`2026-12-23T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00Z`);
    return this.saveAt(time, content, old);
  }
  saveAt(time: Date, content = "", old = false): KitBundle {
    const kit = `schema_version: 1\npackages: { ${content} }\n`;
    const bundle = parseBundle(formatBundle({ kit, id: "1", ...(!old && { history: knownVersions(this.versions) }) }, time)) as KitBundle;
    this.versions = addVersion(this.versions, bundle);
    return bundle;
  }
  read(bundle: KitBundle) {
    this.versions = addVersion(this.versions, bundle);
  }
  compare(bundle: KitBundle) {
    const { isNew, base } = compareBundle(bundle, this.versions);
    return { isNew, base: base?.savedAt };
  }
}

describe("compareBundle", () => {
  test("没有记录时都算新的", () => {
    expect(compareBundle(new Pc().save("0900"), undefined)).toEqual({ isNew: true });
    expect(compareBundle(parseBundle(SAVED) as KitBundle, [])).toEqual({ isNew: true });
  });

  test("一来一回直线传递", () => {
    const [home, work] = [new Pc(), new Pc()];
    const v1 = home.save("0900");
    work.read(v1);
    const v2 = work.save("1000");
    expect(home.compare(v2)).toEqual({ isNew: true, base: v1.savedAt });
    home.read(v2);
    const v3 = home.save("1100");
    // 中间少传一次也接得上
    const v4 = home.save("1200");
    expect(work.compare(v4)).toEqual({ isNew: true, base: v2.savedAt });
    work.read(v4);
    expect(work.compare(v3).isNew).toBe(false);
  });

  // 时钟不准：对方的时间可以比两边都知道的版本还早
  test.each(["1030", "0930", "0100"])("各自存过、没互传（对方的时间 %s）：从分开前的版本比，合并后接着直线传", (workTime) => {
    const [home, work] = [new Pc(), new Pc()];
    const v1 = home.save("0900");
    work.read(v1);
    const mine = home.save("1000", "git: { winget: Git.Git }");
    const theirs = work.save(workTime, "jq: { winget: jqlang.jq }");
    // base 里没有本机后来加的 git，不会被当成对方删掉的
    expect(home.compare(theirs)).toEqual({ isNew: true, base: v1.savedAt });
    expect(work.compare(mine)).toEqual({ isNew: true, base: v1.savedAt });
    home.read(theirs);
    const both = home.save("1100");
    expect(work.compare(both)).toEqual({ isNew: true, base: theirs.savedAt });
    work.read(both);
    // 合并进去的那份再收到，不算新的
    expect(work.compare(mine)).toEqual({ isNew: false, base: v1.savedAt });
    expect(home.compare(both)).toEqual({ isNew: false, base: both.savedAt });
  });

  test("读了对方的、还没再存，对方又存了一次", () => {
    const [home, work] = [new Pc(), new Pc()];
    const v1 = home.save("0900");
    work.read(v1);
    home.save("1000");
    const v2 = work.save("1010");
    home.read(v2);
    expect(home.compare(work.save("1020"))).toEqual({ isNew: true, base: v2.savedAt });
  });

  test("收到旧文件、同一份再下载一次", () => {
    const [home, work] = [new Pc(), new Pc()];
    const [v1, v2] = [home.save("0900"), home.save("1000")];
    // 只读过 v2，v1 是从它的记录里知道的
    work.read(v2);
    expect(work.compare(v2)).toEqual({ isNew: false, base: v2.savedAt });
    expect(work.compare(v1)).toEqual({ isNew: false, base: undefined });
    expect(home.compare(v1)).toEqual({ isNew: false, base: v1.savedAt });
  });

  test("旧版 kp 存的没有记录：比时间，新的从本机最新的比", () => {
    const [home, old] = [new Pc(), new Pc()];
    const [v1, v2] = [home.save("0900"), home.save("1000")];
    expect(home.compare(old.save("1100", "", true))).toEqual({ isNew: true, base: v2.savedAt });
    expect(home.compare(old.save("0930", "", true))).toEqual({ isNew: false, base: v1.savedAt });
    expect(home.compare({ savedAt: v2.savedAt, kit: "" })).toEqual({ isNew: false, base: v2.savedAt });
    expect(home.compare({ savedAt: "", kit: "" })).toEqual({ isNew: false, base: undefined });
    // 对方时钟快：读过的那份比本机后来存的时间晚，仍然认得出来
    const fast = old.save("2000", "", true);
    home.read(fast);
    home.save("1200");
    expect(home.compare(fast)).toEqual({ isNew: false, base: fast.savedAt });
  });

  test("超过 50 个版本：很久以前的文件仍然认得出；太久没互传时没有 base，不猜", () => {
    const [home, work] = [new Pc(), new Pc()];
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
    const v1 = home.saveAt(at(0));
    work.read(v1);
    const mine = work.saveAt(at(1));
    const all = Array.from({ length: 70 }, (_, i) => home.saveAt(at(i + 2)));
    expect(home.versions).toHaveLength(10);
    expect(all.at(-1)!.history).toHaveLength(50);
    expect(home.compare(v1).isNew).toBe(false);
    expect(home.compare(mine).isNew).toBe(true);
    // 每次都收到的一方，记得的比文件里写的多
    for (const v of all) work.read(v);
    expect(work.compare(all[0]!).isNew).toBe(false);
    // 分开后对方又存了 70 次
    const away = new Pc();
    away.read(v1);
    away.saveAt(at(1));
    expect(away.compare(all.at(-1)!)).toEqual({ isNew: true, base: undefined });
  });
});

test("addVersion：设置一起记；重复的只留一份", () => {
  const bundle = parseBundle(formatBundle({ kit: KIT, settings: formatStored(APPS), history: ["a"] }, now)) as KitBundle;
  const once = addVersion([{ savedAt: "b", kit: "{}", history: ["c"] }], bundle);
  expect(once).toEqual([{ savedAt: bundle.savedAt, kit: bundle.kit, settings: APPS, history: ["b", "a", "c"] }, { savedAt: "b", kit: "{}" }]);
  expect(addVersion(once, bundle)).toEqual(once);
});

const FOLDERS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders\\{374DE290-123F-4565-9164-39C4925E467B}";
const DOWN = "C:\\Users\\test\\Downloads";
const pc = (files: Record<string, string>, options: FakeSysOptions = {}) => createFakeSys({ files, registry: { [FOLDERS]: "%USERPROFILE%\\Downloads" }, ...options });

describe("downloadsDir", () => {
  test("先查注册表，不启动 PowerShell", async () => {
    const sys = pc({});
    expect(await downloadsDir(sys)).toBe(DOWN);
    expect(await downloadsDir(pc({}, { registry: { [FOLDERS]: "E:\\Down" } }))).toBe("E:\\Down");
    expect(sys.execCalls).toEqual([]);
  });

  test.each([["没有记录", undefined], ["中文读出来是乱码", "D:\\\uFFFD\uFFFD"], ["变量认不出", "%X%\\Down"]])("%s：改用 PowerShell", async (_, value) => {
    const ask = (stdout: string, exitCode = 0) => downloadsDir(pc({}, { registry: value === undefined ? {} : { [FOLDERS]: value }, commands: () => ({ exitCode, stdout, stderr: "" }) }));
    expect(await ask("\uFEFFD:\\下载\r\n")).toBe("D:\\下载");
    expect(await ask("\r\n")).toBeUndefined();
    expect(await ask("D:\\下载", 1)).toBeUndefined();
  });

  test("不是 Windows 时不找", async () => {
    expect(await downloadsDir(createFakeSys({ platform: "macos" }))).toBeUndefined();
  });
});

describe("找清单文件", () => {
  const saved = (day: number, id?: string) => formatBundle({ kit: KIT, ...(id && { id }), history: [] }, new Date(Date.UTC(2026, 0, day)));
  const paths = (found: { path: string }[]) => found.map((f) => f.path);

  test("「下载」里只读 kp 命名的，新的在前", async () => {
    const names = { "kitport.json": saved(1), "kitport (1).json": saved(3), "kitport(2).json": saved(2), "Kitport2.json": saved(4), "my-kitport.json": saved(9), "kitport.json.bak": saved(9), "kitport-old.json": saved(9), "kitport3.json": "{}", "kitport4.json": NEWER };
    const sys = pc(Object.fromEntries(Object.entries(names).map(([n, text]) => [`${DOWN}\\${n}`, text])));
    const read: string[] = [];
    const { readFile } = sys;
    sys.readFile = (path) => (read.push(path), readFile(path));
    expect(paths(await findDownloadedKits(sys))).toEqual(["Kitport2.json", "kitport (1).json", "kitport(2).json", "kitport.json"].map((n) => `${DOWN}\\${n}`));
    expect(read.filter((p) => /my-|bak|old/.test(p))).toEqual([]);
    expect(await findDownloadedKits(pc({}))).toEqual([]);
  });

  test("上次的位置在前，编号不同的不算；同一个文件只列一次", async () => {
    const files = { "D:\\kitport.json": saved(1, "a"), [`${DOWN}\\kitport.json`]: saved(2, "a"), [`${DOWN}\\kitport (1).json`]: saved(3, "b"), [`${DOWN}\\kitport (2).json`]: saved(4) };
    expect(paths(await findKitFiles(pc(files), "D:\\kitport.json", "a"))).toEqual(["D:\\kitport.json", `${DOWN}\\kitport.json`]);
    expect(paths(await findKitFiles(pc(files), `${DOWN}\\kitport.json`, "a"))).toEqual([`${DOWN}\\kitport.json`]);
  });

  test("U 盘换了盘符：在其他盘的相同位置找，只认编号", async () => {
    const files = { "E:\\kp\\kitport.json": saved(1, "b"), "F:\\kp\\kitport.json": saved(2, "a"), "G:\\kp\\kitport.json": saved(3, "b"), "H:\\kitport.json": saved(4, "a") };
    const sys = pc(files);
    expect(paths(await findKitFiles(sys, "E:\\kp\\kitport.json", "a"))).toEqual(["F:\\kp\\kitport.json"]);
    expect(sys.execCalls).toEqual([]);
    expect(await findKitFiles(pc({}), "E:\\kp\\kitport.json", "a")).toEqual([]);
    // 还在原处就不看别的盘
    expect(paths(await findKitFiles(pc({ ...files, "E:\\kp\\kitport.json": saved(1, "a") }), "E:\\kp\\kitport.json", "a"))).toEqual(["E:\\kp\\kitport.json"]);
  });

  test("没有编号的旧清单：只看上次的位置", async () => {
    const files = { "F:\\kitport.json": saved(1), [`${DOWN}\\kitport.json`]: saved(2) };
    expect(await findKitFiles(pc(files), "E:\\kitport.json", undefined)).toEqual([]);
    expect(paths(await findKitFiles(pc(files), "F:\\kitport.json", undefined))).toEqual(["F:\\kitport.json"]);
  });

  test("断开的网络盘没有回应：不一直等", async () => {
    const sys = pc({ "F:\\kitport.json": saved(1, "a") });
    const { readFile } = sys;
    sys.readFile = (path) => (path.startsWith("Z:") ? new Promise(() => {}) : readFile(path));
    expect(paths(await findKitFiles(sys, "E:\\kitport.json", "a"))).toEqual(["F:\\kitport.json"]);
  });
});

test.each([
  ["D:\\Cloud\\kp\\kitport.json", "OneDrive"],
  ["C:\\Users\\test\\OneDrive - 公司\\kitport.json", "OneDrive"],
  ["C:\\Users\\test\\Dropbox\\a\\kitport.json", "Dropbox"],
  ["G:\\我的云端硬盘\\kitport.json", "Google Drive"],
  ["C:\\Users\\test\\Nutstore\\1\\kitport.json", "坚果云"],
  ["D:\\CloudBackup\\kitport.json", undefined],
  ["D:\\Dropbox-old\\kitport.json", undefined],
  ["E:\\OneDrive", undefined],
])("cloudFolder：%s", (path, name) => {
  expect(cloudFolder(createFakeSys({ env: { OneDrive: "D:\\Cloud", OneDriveConsumer: "" } }), path)).toBe(name as string);
});
