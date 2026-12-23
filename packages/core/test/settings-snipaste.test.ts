import { describe, expect, test } from "bun:test";
import { applyRestore, createFakeSys, hasNoPlace, planRestore, scanSettings, type StoredAppSettings } from "../src/index.ts";

const LOCAL = "C:\\Users\\demo\\AppData\\Local";
const STORE = `${LOCAL}\\Packages\\45479liulios.17062D84F7C46_p7pnf6hceqser\\LocalState`;
const PORTABLE = `${LOCAL}\\Microsoft\\WinGet\\Packages\\liule.Snipaste_Microsoft.Winget.Source_8wekyb3d8bbwe`;
const machine = (files: Record<string, string>) => createFakeSys({ platform: "windows", homeDir: "C:\\Users\\demo", env: { LOCALAPPDATA: LOCAL }, files });
const stored = (content: unknown): StoredAppSettings[] => [{ app: "snipaste", platform: "windows", files: { "config.ini": content } }];

test("只存允许的选项：密钥、命令、本机路径都不存，只说名称；运行记录不提", async () => {
  const sys = machine({
    [`${STORE}\\config.ini`]: '[General]\nlanguage=zh-CN\nfirst_run=false\nas_admin=true\n[Hotkey]\nsnip="1, 1"\nwhiteboard=5\n[Snip]\ndouble_click_output=exec(calc)\nmax_records=20\n[OCR]\nbaidu_api_key=KEY\n[Output]\nauto_save_path=D:/me\n[Update]\nserver_password=PW\n',
  });
  const [app] = (await scanSettings(sys)).apps;
  expect(app!.files).toEqual([{ name: "config.ini", content: { General: { language: "zh-CN" }, Hotkey: { snip: '"1, 1"' }, Snip: { max_records: "20" } } }]);
  expect(app!.skipped).toEqual(["General > as_admin", "Hotkey > whiteboard", "Snip > double_click_output", "OCR", "Output > auto_save_path", "Update"]);
});

describe("设置在哪", () => {
  test("商店版、官网版、kp 装到其他盘的都找得到；几个都有时用已经有设置的", async () => {
    const at = async (files: Record<string, string>) => (await planRestore(machine(files), stored({ Snip: { max_areas: "3" } }))).changes[0]!.path;
    expect(await at({ [STORE]: "" })).toBe(`${STORE}\\config.ini`);
    expect(await at({ [PORTABLE]: "" })).toBe(`${PORTABLE}\\config.ini`);
    expect(await at({ [STORE]: "", [`${PORTABLE}\\config.ini`]: "" })).toBe(`${PORTABLE}\\config.ini`);
    expect(await at({ "D:\\Apps\\snipaste\\Snipaste.exe": "", "C:\\Users\\demo\\.kitport\\state.json": '{"installDir":"D:\\\\"}' })).toBe("D:\\Apps\\snipaste\\config.ini");
  });

  test("没装时没有地方放：不替它建文件夹", async () => {
    const sys = machine({});
    expect(await hasNoPlace(sys, "snipaste")).toBe(true);
    expect(await hasNoPlace(machine({ [STORE]: "" }), "snipaste")).toBe(false);
    expect(await hasNoPlace(sys, "zed")).toBe(false);
    const [result] = await applyRestore(sys, await planRestore(sys, stored({ Snip: { max_areas: "3" } })));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("还没有它的设置文件夹") });
    expect(sys.files.size).toBe(0);
  });
});

test("还原：只改清单里的几项，其他保留，先备份；清单里删掉的跟着删", async () => {
  const old = '[General]\nas_admin=true\n\n[Hotkey]\nsnip="1, 1"\n\n[Snip]\nmax_records=20\n';
  const sys = machine({ [`${STORE}\\config.ini`]: old });
  const plan = await planRestore(sys, stored({ Hotkey: { snip: '"2, 2"', paste: "3" } }), undefined, { base: stored({ Snip: { max_records: "20" } }) });
  expect(plan.changes[0]).toMatchObject({ settings: ["Hotkey > snip", "Hotkey > paste", "Snip > max_records"], replaced: ["Hotkey > snip"] });
  const [result] = await applyRestore(sys, plan);
  expect(await sys.readFile(`${STORE}\\config.ini`)).toBe('[General]\nas_admin=true\n\n[Hotkey]\nsnip="2, 2"\npaste=3\n\n[Snip]\n');
  expect(await sys.readFile(result!.backup!)).toBe(old);
});

test("来历不明的清单：不允许的选项不写，想夹带别的选项的整个不写", async () => {
  const sys = machine({ [STORE]: "" });
  const mixed = await planRestore(sys, stored({ Snip: { max_areas: "3", enter_key_output: "exec(calc)" }, Control: { hot_corner_top_left_command: "calc" } }));
  expect(mixed.changes[0]!.after).toBe("[Snip]\nmax_areas=3\n");
  for (const bad of [{ Snip: { max_areas: "3\n[Control]\ntray_left_click=calc" } }, { Snip: { max_areas: 3 } }, { Snip: "3" }]) {
    expect(await planRestore(sys, stored(bad))).toMatchObject({ changes: [], skipped: [{ reason: "保存的内容有误" }] });
  }
});
