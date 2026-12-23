import { describe, expect, test } from "bun:test";
import { createFakeSys } from "../src/fake-sys.ts";
import { readInitChoices, readInitDraft, readLastManifest, saveInitChoices, saveInitDraft, saveLastManifest } from "../src/state.ts";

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
