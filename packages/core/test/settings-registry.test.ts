import { describe, expect, test } from "bun:test";
import { applyRestore, createFakeSys, hasLocalSettings, isBlank, planRestore, scanSettings, type StoredAppSettings } from "../src/index.ts";
import { createRealSys } from "../src/sys.ts";

const KEY = "HKCU\\Software\\7-Zip\\Options";
const now = new Date(2026, 11, 21, 9, 30, 5);
const machine = (values: Record<string, number | string> = {}) =>
  createFakeSys({ platform: "windows", homeDir: "C:\\Users\\demo", registry: Object.fromEntries(Object.entries(values).map(([k, v]) => [`${KEY}\\${k}`, v])) });
const stored = (Options: unknown): StoredAppSettings[] => [{ app: "7zip", platform: "windows", files: { Options } }];
const values = async (sys: ReturnType<typeof machine>) =>
  Object.fromEntries((await Promise.all(["ContextMenu", "CascadedMenu", "MenuIcons"].map(async (n) => [n, await sys.readRegistryValue(KEY, n)]))).filter(([, v]) => v !== undefined));

test("读取：只取列出的几项；没改过的没有；类型不对时提醒，不当成没有", async () => {
  const sys = machine({ ContextMenu: 0x80001104, CascadedMenu: 0, Other: 1 });
  expect((await scanSettings(sys)).apps).toMatchObject([{ app: "7zip", files: [{ name: "Options", content: { ContextMenu: 0x80001104, CascadedMenu: 0 } }], synced: ["ContextMenu", "CascadedMenu"], skipped: [] }]);
  expect([await hasLocalSettings(sys, "7zip"), await isBlank(sys, "7zip")]).toEqual([true, false]);
  expect((await scanSettings(machine())).apps).toEqual([]);
  expect([await hasLocalSettings(machine(), "7zip"), await isBlank(machine(), "7zip")]).toEqual([false, true]);
  const bad = machine({ ContextMenu: "文字" });
  expect((await scanSettings(bad)).warnings).toHaveLength(1);
  expect(await planRestore(bad, stored({ ContextMenu: 1 }))).toMatchObject({ changes: [], skipped: [{ reason: "本机的这项设置读不了，没有改动" }] });
});

describe("还原", () => {
  test("只写有变化的，其他保留；备份成双击就能换回去的 .reg，新加的项会删掉", async () => {
    const sys = machine({ ContextMenu: 7, CascadedMenu: 1 });
    const plan = await planRestore(sys, stored({ ContextMenu: 0x80001104, MenuIcons: 1 }));
    expect(plan.changes[0]).toMatchObject({ settings: ["ContextMenu", "MenuIcons"], replaced: ["ContextMenu"] });
    const [result] = await applyRestore(sys, plan, { now });
    expect(result).toMatchObject({ ok: true, backup: "C:\\Users\\demo\\.kitport\\backups\\7zip-20261221-093005.reg" });
    expect(await values(sys)).toEqual({ ContextMenu: 0x80001104, CascadedMenu: 1, MenuIcons: 1 });
    expect(await sys.readFile(result!.backup!)).toBe('Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\7-Zip\\Options]\r\n"ContextMenu"=dword:00000007\r\n"CascadedMenu"=dword:00000001\r\n"MenuIcons"=-\r\n');
    expect((await planRestore(sys, stored({ ContextMenu: 0x80001104, MenuIcons: 1 }))).changes).toEqual([]);
  });

  test("原来没有设置：直接写，不用备份；清单里删掉的跟着删", async () => {
    const sys = machine();
    const [result] = await applyRestore(sys, await planRestore(sys, stored({ ContextMenu: 4 })), { now });
    expect(result).toMatchObject({ ok: true, backup: undefined });
    await applyRestore(sys, await planRestore(sys, stored({ CascadedMenu: 0 }), undefined, { base: stored({ ContextMenu: 4 }) }), { now });
    expect(await values(sys)).toEqual({ CascadedMenu: 0 });
  });

  test("写到一半失败：恢复原状；确认之后又改过的不写", async () => {
    const sys = machine({ ContextMenu: 7 });
    const plan = await planRestore(sys, stored({ ContextMenu: 1, MenuIcons: 1 }));
    const { writeRegistryDword } = sys;
    sys.writeRegistryDword = async (key, name, value) => {
      if (name === "MenuIcons" && value !== undefined) throw new Error("没有权限");
      return writeRegistryDword(key, name, value);
    };
    expect((await applyRestore(sys, plan, { now }))[0]).toMatchObject({ ok: false, reason: "没有写成功，已恢复原状" });
    expect(await values(sys)).toEqual({ ContextMenu: 7 });
    await writeRegistryDword(KEY, "ContextMenu", 9);
    expect((await applyRestore(sys, plan, { now }))[0]).toMatchObject({ ok: false, reason: expect.stringContaining("刚刚被改过") });
    expect(await values(sys)).toEqual({ ContextMenu: 9 });
  });

  test("来历不明的清单：没列出的项不写，不是数字的整个不写", async () => {
    const sys = machine();
    expect((await planRestore(sys, stored({ ContextMenu: 1, Path: 2 }))).changes[0]!.settings).toEqual(["ContextMenu"]);
    for (const bad of ["1", -1, 1.5, 2 ** 32, null, { a: 1 }]) expect(await planRestore(sys, stored({ ContextMenu: bad }))).toMatchObject({ changes: [], skipped: [{ reason: "保存的内容有误" }] });
  });
});

test("注册表只能写当前用户的软件设置，不能写系统和开机启动的位置", async () => {
  for (const key of ["HKLM\\Software\\7-Zip", "HKCU\\Environment", "HKCU\\Software", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "hkcu\\software\\classes\\.zip"]) {
    for (const sys of [machine(), ...(process.platform === "win32" ? [createRealSys()] : [])]) await expect(sys.writeRegistryDword(key, "x", 1), key).rejects.toThrow("不能写这个注册表位置");
  }
});

test.skipIf(process.platform !== "win32")("真实注册表：写入、读出、删除（用临时的项）", async () => {
  const sys = createRealSys();
  const key = `HKCU\\Software\\kitport-test-${process.pid}`;
  try {
    for (const value of [0, 0x80001104, 0xffffffff]) {
      await sys.writeRegistryDword(key, "Menu", value);
      expect(await sys.readRegistryValue(key, "Menu")).toBe(value);
    }
    await sys.writeRegistryDword(key, "Menu", undefined);
    expect(await sys.readRegistryValue(key, "Menu")).toBeUndefined();
    // 已经没有的再删一次不报错
    await sys.writeRegistryDword(key, "Menu", undefined);
  } finally {
    await sys.exec("reg", ["delete", key, "/f"]);
  }
});
