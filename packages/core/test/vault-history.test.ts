import { describe, expect, test } from "bun:test";
import { createFakeSys } from "../src/fake-sys.ts";
import { readVaultChoices, readVaultHistory, saveSyncedSettings, saveVaultChoices, saveVaultsSeen } from "../src/state.ts";

const STATE = "C:/Users/test/.kitport/state.json";
const [WORK, HOME, OLD] = ["D:\\示例\\工作", "D:\\示例\\生活", "D:\\示例\\旧的"] as const;
const SYNCED = { "app.json": { vimMode: true } };
const OWN = { "app.json": { vimMode: false } };

describe("Obsidian 仓库的同步记录", () => {
  test("合并后：选过不用的保留，选过使用的清掉，记下各仓库原来的设置", async () => {
    const sys = createFakeSys();
    await saveVaultChoices(sys, [WORK], true);
    await saveVaultChoices(sys, [OLD], false);
    await saveVaultsSeen(sys, [{ path: WORK, files: OWN }, { path: HOME, files: SYNCED }]);
    expect(await readVaultChoices(sys)).toEqual({ [OLD]: false });
    expect(await readVaultHistory(sys)).toMatchObject({ unused: [OLD], seen: { [WORK]: OWN, [HOME]: SYNCED }, latest: {} });
  });

  test("改为使用清单设置后，按上次同步的那份比较；其他仓库的记录不动", async () => {
    const sys = createFakeSys();
    // 不分仓库的软件排在前面，也不能拿来当仓库的设置
    await saveSyncedSettings(sys, [
      { app: "zed", platform: "windows", files: { "settings.json": { theme: "示例" } } },
      { app: "obsidian", platform: "windows", files: SYNCED },
    ]);
    await saveVaultsSeen(sys, [{ path: WORK, files: OWN }, { path: HOME, files: OWN }]);
    await saveVaultChoices(sys, [WORK], true);
    expect(await readVaultHistory(sys)).toMatchObject({ unused: [], seen: { [WORK]: SYNCED, [HOME]: OWN }, latest: { obsidian: SYNCED } });
  });

  test("vaultsSeen 写坏了：不报错，看得懂的照常用", async () => {
    for (const [bad, seen] of [["坏的", {}], [[OWN], {}], [{ [WORK]: "坏的", [HOME]: OWN }, { [HOME]: OWN }]] as const) {
      const sys = createFakeSys({ files: { [STATE]: JSON.stringify({ vaults: { [OLD]: false }, vaultsSeen: bad, installed: [] }) } });
      expect(await readVaultHistory(sys)).toMatchObject({ unused: [OLD], seen, latest: {} });
    }
  });
});
