import { describe, expect, test } from "bun:test";
import { createFakeSys } from "../src/fake-sys.ts";
import { readInitDraft, saveInitDraft } from "../src/state.ts";

const DIR = "C:/Users/test/.kitport";
const KIT = `${DIR}/init-draft.yaml`;
const SETTINGS = `${DIR}/init-draft-settings.json`;

describe("kp init 的草稿", () => {
  test("清单和设置一起存、一起读", async () => {
    const sys = createFakeSys();
    expect(await readInitDraft(sys)).toBeUndefined();
    await saveInitDraft(sys, { kit: "清单", settings: "设置" });
    expect(Object.fromEntries(sys.files)).toEqual({ [KIT]: "清单", [SETTINGS]: "设置" });
    expect(await readInitDraft(sys)).toEqual({ kit: "清单", settings: "设置" });
  });

  test("取消勾选的也一起存；看不懂时当作没有，保存完成后删掉", async () => {
    const sys = createFakeSys();
    const dropped = { kit: { packages: { zed: { winget: "Z.Z" } }, runtimes: {}, tools: {} }, settings: [{ app: "zed" }] };
    await saveInitDraft(sys, { kit: "清单", dropped });
    expect(await readInitDraft(sys)).toEqual({ kit: "清单", dropped });
    for (const bad of ["{", "{}", "null"]) {
      await sys.writeFile(`${DIR}/init-draft-dropped.json`, bad);
      expect(await readInitDraft(sys)).toEqual({ kit: "清单" });
    }
    await saveInitDraft(sys, undefined);
    expect(sys.files.size).toBe(0);
  });

  test("旧版本留下的草稿只有清单，照样能读", async () => {
    const draft = await readInitDraft(createFakeSys({ files: { [KIT]: "清单" } }));
    expect(draft).toEqual({ kit: "清单" });
    expect(draft).not.toHaveProperty("settings");
  });

  test("只剩设置没有清单：当作没有草稿", async () => {
    expect(await readInitDraft(createFakeSys({ files: { [SETTINGS]: "设置" } }))).toBeUndefined();
  });

  test("新草稿没有设置时，删掉旧的设置", async () => {
    const sys = createFakeSys({ files: { [KIT]: "旧清单", [SETTINGS]: "旧设置" } });
    await saveInitDraft(sys, { kit: "新清单" });
    expect(Object.fromEntries(sys.files)).toEqual({ [KIT]: "新清单" });
  });

  test("保存完成后两个都删掉，不动别的文件", async () => {
    const sys = createFakeSys({ files: { [KIT]: "清单", [SETTINGS]: "设置", [`${DIR}/state.json`]: "{}" } });
    await saveInitDraft(sys, undefined);
    expect(Object.fromEntries(sys.files)).toEqual({ [`${DIR}/state.json`]: "{}" });
  });

  test("写不进去时不报错，也不会把新旧内容配在一起", async () => {
    for (const broken of ["init-draft.yaml", "init-draft-settings.json"]) {
      const fake = createFakeSys({ files: { [KIT]: "旧清单", [SETTINGS]: "旧设置" } });
      const sys = {
        ...fake,
        writeFile: async (path: string, content: string) => {
          if (path.endsWith(broken)) throw new Error("EACCES");
          await fake.writeFile(path, content);
        },
      };
      await saveInitDraft(sys, { kit: "新清单", settings: "新设置" });
      expect(await readInitDraft(sys)).toBeUndefined();
    }
  });
});
