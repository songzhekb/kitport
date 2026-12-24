import { describe, expect, test } from "bun:test";
import { createFakeSys } from "../src/fake-sys.ts";
import { addSyncedSettings, forgetSyncedApps, readSyncedKit, saveSyncedKit, saveSyncedSettings, settingsSyncedWith, readInitChoices, readInitDraft, readLastManifest, saveInitChoices, saveInitDraft, saveLastManifest } from "../src/state.ts";

const DIR = "C:/Users/test/.kitport";
const DRAFT = `${DIR}/init-draft.json`;

describe("kp init 的草稿", () => {
  test("只记选了什么；保存完成后删掉，不动别的文件", async () => {
    const sys = createFakeSys({ files: { [`${DIR}/state.json`]: "{}" } });
    expect(await readInitDraft(sys)).toBeUndefined();
    const draft = { choices: { "app:winget:example.app": true, "settings:zed": false }, addBack: ["app:winget:example.app"] };
    await saveInitDraft(sys, draft);
    expect(await readInitDraft(sys)).toEqual(draft);
    // 新草稿没有这一项时，不能留着旧的
    await saveInitDraft(sys, { choices: draft.choices });
    expect(await readInitDraft(sys)).toEqual({ choices: draft.choices });
    await saveInitDraft(sys, undefined);
    expect(Object.fromEntries(sys.files)).toEqual({ [`${DIR}/state.json`]: "{}" });
  });

  test("看不懂时当作没有；只留下能看懂的", async () => {
    const sys = createFakeSys();
    for (const bad of ["{", "null", "[]", "{}", '{"choices": []}']) {
      await sys.writeFile(DRAFT, bad);
      expect(await readInitDraft(sys)).toBeUndefined();
    }
    await sys.writeFile(DRAFT, '{"choices": {"runtime:node": true, "settings:zed": "yes"}, "addBack": [1, "runtime:node"]}');
    expect(await readInitDraft(sys)).toEqual({ choices: { "runtime:node": true }, addBack: ["runtime:node"] });
  });

  test("旧版本留下的草稿存的是内容：当作没有，全部删掉", async () => {
    const old = ["init-draft.yaml", "init-draft-settings.json", "init-draft-dropped.json", "init-draft-vaults.json", "init-draft-choices.json"];
    const sys = createFakeSys({ files: Object.fromEntries(old.map((n) => [`${DIR}/${n}`, '{"runtime:node": true}'])) });
    expect(await readInitDraft(sys)).toBeUndefined();
    expect(sys.files.size).toBe(0);
  });

  test("记住的选择：没存过、读坏了都当作没有，不影响其他记录", async () => {
    const sys = createFakeSys();
    expect(await readInitChoices(sys)).toBeUndefined();
    await saveLastManifest(sys, "github:example/kit");
    await saveInitChoices(sys, { "tool:npm:pnpm": false });
    expect(await readInitChoices(sys)).toEqual({ "tool:npm:pnpm": false });
    expect(await readLastManifest(sys)).toBe("github:example/kit");
    await sys.writeFile(`${DIR}/state.json`, '{"lastManifest": "github:example/kit", "initChoices": "x"}');
    expect(await readInitChoices(sys)).toBeUndefined();
    expect(await readLastManifest(sys)).toBe("github:example/kit");
  });

  test("写不进去时不报错", async () => {
    const sys = { ...createFakeSys(), writeFile: async () => Promise.reject(new Error("EACCES")) };
    await saveInitDraft(sys, { choices: {} });
    expect(await readInitDraft(sys)).toBeUndefined();
  });
});

test("同步记录：每个地方各一份；读得懂以前只有一份的写法；第一次用的地方不拿别处的来比", async () => {
  const sys = createFakeSys({ platform: "windows", homeDir: "C:\\Users\\demo" });
  const zed = (theme: string) => [{ app: "zed", platform: "windows" as const, files: { "settings.json": { theme } } }];
  const FILE = "C:\\Users\\demo\\.kitport\\synced-kit.json";
  await saveSyncedSettings(sys, zed("以前"));
  // 0.2.1 及以前没有记清单
  expect(await settingsSyncedWith(sys, "github:alice/my-kit")).toEqual(zed("以前"));
  await sys.writeFile(FILE, JSON.stringify({ place: "github:alice/my-kit", kit: "a", synced: true }));
  expect(await settingsSyncedWith(sys, "github:Alice/My-Kit")).toEqual(zed("以前"));
  expect(await settingsSyncedWith(sys, "github:bob/kit")).toEqual([]);

  await saveSyncedKit(sys, { place: "file:1", kit: "b", settings: zed("文件") });
  expect(await settingsSyncedWith(sys, "file:1")).toEqual(zed("文件"));
  expect(await readSyncedKit(sys, "github:alice/my-kit")).toMatchObject({ kit: "a", synced: true });
  await addSyncedSettings(sys, "file:1", [...zed("新"), { app: "x", platform: "windows", files: {} }]);
  expect((await readSyncedKit(sys, "file:1"))!.settings).toEqual([...zed("新"), { app: "x", platform: "windows", files: {} }]);

  for (let i = 2; i < 9; i++) await saveSyncedKit(sys, { place: `file:${i}`, kit: "" });
  expect(JSON.parse(await sys.readFile(FILE)).places.map((p: { place: string }) => p.place)).toEqual(["file:8", "file:7", "file:6", "file:5", "file:4"]);
});

test("同步记录里的版本和没勾的项：存好能读，改其他内容时不丢", async () => {
  const sys = createFakeSys({ homeDir: "C:\\Users\\demo" });
  const FILE = "C:\\Users\\demo\\.kitport\\synced-kit.json";
  const settings = [{ app: "zed", platform: "windows" as const, files: { "settings.json": { theme: "A" } } }];
  const versions = [{ savedAt: "2", kit: "b", settings, history: ["1", "0"] }, { savedAt: "1", kit: "a" }];
  const kept = { versions, later: ["app:winget:git.git"] };
  await saveSyncedKit(sys, { place: "file:1", kit: "b", mine: "b", synced: true, ...kept });
  await saveSyncedKit(sys, { place: "file:2", kit: "x" });
  expect(await readSyncedKit(sys, "file:1")).toEqual({ place: "file:1", kit: "b", mine: "b", synced: true, ...kept });
  expect(await readSyncedKit(sys, "file:2")).toEqual({ place: "file:2", kit: "x" });

  await addSyncedSettings(sys, "file:1", settings);
  expect(await readSyncedKit(sys, "file:1")).toMatchObject({ settings, ...kept });
  await forgetSyncedApps(sys);
  expect(await readSyncedKit(sys, "file:1")).toEqual({ place: "file:1", kit: "b", settings, ...kept });
  expect((await readSyncedKit(sys, "file:2"))!).not.toHaveProperty("versions");

  // 只留 10 个；看不懂的不要
  await saveSyncedKit(sys, { place: "file:1", kit: "b", versions: Array.from({ length: 12 }, (_, i) => ({ savedAt: String(i), kit: "" })) });
  expect((await readSyncedKit(sys, "file:1"))!.versions!.map((v) => v.savedAt)).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  await sys.writeFile(FILE, JSON.stringify({ places: [{ place: "file:1", kit: "b", versions: [null, { savedAt: 1 }, { savedAt: "1", kit: "a", settings: "x", history: [1, "0"] }], later: [1, "k"] }] }));
  expect(await readSyncedKit(sys, "file:1")).toEqual({ place: "file:1", kit: "b", versions: [{ savedAt: "1", kit: "a", history: ["0"] }], later: ["k"] });
});
