import { describe, expect, test } from "bun:test";
import type { AppScan, AppSettings, RuntimeScan, ScannedApp, SettingsScan } from "@kitport/core";
import { pickKit, type Choices } from "../src/scan-view.ts";
import { fakeScreen } from "./fake-screen.ts";

const app = (id: string): ScannedApp => ({ source: "winget", id });
const [JQ, ZED, OBSIDIAN, OTHER, HIDDEN] = ["jqlang.jq", "ZedIndustries.Zed", "Obsidian.Obsidian", "Example.Unknown", "Example.Company"].map(app) as [ScannedApp, ScannedApp, ScannedApp, ScannedApp, ScannedApp];
const settingsOf = (name: string, more: Partial<AppSettings> = {}): AppSettings => ({ app: name, files: [], synced: ["theme"], skipped: [], fonts: [], ...more });

const SCAN: AppScan = { apps: [JQ, ZED, OBSIDIAN, OTHER], optional: [HIDDEN], runtimes: [], hidden: [], manual: [], warnings: [] };
const ENV: RuntimeScan = { runtimes: [{ name: "node", version: "22.11.0", label: "Node 22.11.0" }], tools: [{ name: "npm:pnpm", version: "9.1.0" }], warnings: [] };
const SETTINGS: SettingsScan = { apps: [settingsOf("zed"), settingsOf("obsidian")], warnings: [] };

interface Input {
  keys?: string;
  scan?: Partial<AppScan>;
  env?: Partial<RuntimeScan>;
  settings?: Partial<SettingsScan>;
  last?: Choices;
  now?: Choices;
  rows?: number;
}
async function open({ keys = "\r", scan, env, settings, last, now, rows }: Input = {}) {
  const { screen, frames } = fakeScreen(keys, rows);
  const result = await pickKit({ ...SCAN, ...scan }, { ...ENV, ...env }, { ...SETTINGS, ...settings }, screen, last, now);
  const ids = (apps: ScannedApp[]) => apps.map((a) => a.id);
  const names = (apps: AppSettings[]) => apps.map((a) => a.app);
  return {
    frames,
    apps: result && ids(result.apps.chosen),
    settings: result && names(result.environment.settings.chosen),
    dropped: result && { apps: ids(result.apps.dropped), settings: names(result.environment.settings.dropped) },
    versions: result?.environment.versions,
  };
}
const down = (n: number) => "\x1b[B".repeat(n);
/** 一页里从上到下：jq、Zed、Obsidian、其他软件、Node、pnpm、Zed 的设置、Obsidian 的设置 */
const [TO_ZED, TO_SETTINGS] = [down(1), down(5)];

describe("软件、开发环境、软件设置在一页里选", () => {
  test("完整的一页：各组的顺序、默认勾选；隐藏的软件按 h 才显示，在最后", async () => {
    const { frames, apps, settings, versions } = await open({ keys: "h\r" });
    expect(frames[0]).not.toContain("Example.Company");
    expect(frames[0]).toEndWith("\n\n  还有 1 项公司安装的、系统带来的，按 h 显示\n\n  回车 下一步（已选 7 项）   空格 勾选   q 取消\n  a 全选   f 搜索");
    expect(frames[1]).toContain("\n\n  按 h 收起公司安装的、系统带来的\n\n  回车 ");
    const lines = frames[1]!.split("\n").map((l) => l.trimEnd());
    expect(lines[0]).toBe("  选择要保存的软件和设置");
    expect(lines.filter((l) => /^ {2}[^●○❯ ]/.test(l)).slice(1, 8)).toEqual(["  开发工具", "  工具软件", "  其他软件", "  运行环境", "  命令行工具", "  软件设置", "  默认隐藏的（公司安装的、系统带来的）"]);
    expect(apps).toEqual([JQ.id, ZED.id, OBSIDIAN.id]);
    expect(settings).toEqual(["zed", "obsidian"]);
    expect(versions!.chosen).toEqual({ runtimes: ENV.runtimes, tools: ENV.tools });
  });

  test("什么都没扫描到：不出现页面；按 q：什么都不返回", async () => {
    const none = await open({ scan: { apps: [], optional: [] }, env: { runtimes: [], tools: [] }, settings: { apps: [] } });
    expect(none).toMatchObject({ frames: [], apps: [], settings: [] });
    expect((await open({ keys: " q" })).apps).toBeUndefined();
  });

  describe("设置跟着软件", () => {
    test("取消软件，它的设置跟着取消，画面马上变；别的软件不受影响", async () => {
      const { frames, apps, settings, dropped } = await open({ keys: `${TO_ZED} \r` });
      expect(frames.at(-1)).toMatch(/❯ ○ Zed [^]*软件设置\n {2}○ Zed [^\n]*\n {2}● Obsidian /);
      expect(apps).toEqual([JQ.id, OBSIDIAN.id]);
      expect(settings).toEqual(["obsidian"]);
      expect(dropped).toEqual({ apps: [ZED.id], settings: ["zed"] });
    });

    test("重新勾上软件，设置跟着恢复；原来单独取消过的不勾", async () => {
      expect(await open({ keys: `${TO_ZED}  \r` })).toMatchObject({ apps: [JQ.id, ZED.id, OBSIDIAN.id], settings: ["zed", "obsidian"], dropped: { apps: [], settings: [] } });
      const up = "\x1b[A".repeat(5);
      expect((await open({ keys: `${TO_ZED}${TO_SETTINGS} ${up}  \r` })).settings).toEqual(["obsidian"]);
    });

    test("单独改设置不影响软件；软件没勾时也能只勾设置", async () => {
      expect(await open({ keys: `${TO_ZED}${TO_SETTINGS} \r` })).toMatchObject({ apps: [JQ.id, ZED.id, OBSIDIAN.id], settings: ["obsidian"], dropped: { apps: [], settings: ["zed"] } });
      expect(await open({ keys: `${TO_ZED} ${TO_SETTINGS} \r` })).toMatchObject({ apps: [JQ.id, OBSIDIAN.id], settings: ["zed", "obsidian"], dropped: { apps: [ZED.id], settings: [] } });
    });

    test("上次没选的软件：设置默认也不勾，勾上软件时一起勾上", async () => {
      const last = { "app:winget:zedindustries.zed": false };
      expect((await open({ last })).settings).toEqual(["obsidian"]);
      expect((await open({ last, keys: `${TO_ZED} \r` })).settings).toEqual(["zed", "obsidian"]);
    });

    test("隐藏的软件：设置默认不勾，勾上软件时一起勾上", async () => {
      const scan = { apps: [JQ], optional: [ZED] };
      const settings = { apps: [settingsOf("zed")] };
      expect((await open({ scan, settings })).settings).toEqual([]);
      expect(await open({ scan, settings, keys: "h \r" })).toMatchObject({ apps: [JQ.id, ZED.id], settings: ["zed"] });
    });

    test("按 a 全选、全部取消也一样，包括搜索时没显示出设置的", async () => {
      expect(await open({ keys: "aa\r" })).toMatchObject({ apps: [], settings: [] });
      // 只列出 Zed 这个软件，不含它的设置
      const only = "fzedind\r";
      expect(await open({ keys: `${only}a\r` })).toMatchObject({ apps: [JQ.id, OBSIDIAN.id], settings: ["obsidian"] });
      expect((await open({ keys: `${only}aa\r` })).settings).toEqual(["zed", "obsidian"]);
    });
  });

  test("上次之后新出现的标上「新发现」；没检测到软件的设置不标，默认不勾", async () => {
    const last = { "app:winget:jqlang.jq": true, "runtime:node": false };
    const { frames, apps, versions } = await open({ last });
    expect(frames[0]).toMatch(/● jq +winget {2}jqlang\.jq\n/);
    expect(frames[0]).toMatch(/● Zed +winget {2}ZedIndustries\.Zed，新发现\n/);
    expect(frames[0]).toMatch(/○ Node 22\.11\.0 *\n/);
    expect(frames[0]).toMatch(/● pnpm +9\.1\.0，新发现\n/);
    expect(frames[0]).toMatch(/软件设置\n {2}● Zed +1 项，新发现\n/);
    expect(apps).toEqual([JQ.id, ZED.id, OBSIDIAN.id]);
    expect(versions!.chosen.runtimes).toEqual([]);
    const missing = await open({ last, scan: { apps: [JQ] } });
    expect(missing.frames[0]).toMatch(/○ Zed +1 项，本机没有检测到这个软件\n/);
    expect(missing.settings).toEqual([]);
  });

  test("now 决定默认勾选，取消了哪些仍然和 last 比", async () => {
    const all = { "app:winget:jqlang.jq": true, "app:winget:zedindustries.zed": true, "app:winget:obsidian.obsidian": true, "app:winget:example.unknown": false, "runtime:node": true, "tool:npm:pnpm": true, "settings:zed": true, "settings:obsidian": true };
    const { apps, settings, dropped, versions } = await open({ last: all, now: { ...all, "app:winget:zedindustries.zed": false, "settings:zed": false, "runtime:node": false } });
    expect(apps).toEqual([JQ.id, OBSIDIAN.id]);
    expect(settings).toEqual(["obsidian"]);
    expect(dropped).toEqual({ apps: [ZED.id], settings: ["zed"] });
    expect(versions!.dropped).toEqual({ runtimes: ENV.runtimes, tools: [] });
  });

  test("两页原来的说明都在；Obsidian 的只在勾选时出现；窗口矮时留下要留意的", async () => {
    const input: Input = {
      scan: { manual: ["Example App"], warnings: ["软件没有列全"] },
      env: { warnings: ["npm 全局工具没有列入"] },
      settings: { apps: [settingsOf("zed", { skipped: ["proxy"] }), settingsOf("obsidian", { conflicts: ["fontSize"] })], warnings: ["Zed 的快捷键读不了"] },
    };
    const { frames } = await open(input);
    const notes = frames[0]!.split("\n\n").at(-1)!.split("\n").map((l) => l.trim());
    expect(notes.slice(0, 6)).toEqual([
      "• Obsidian 有 1 项各仓库不同，以最近打开的为准",
      "• 不会同步：Zed 的 proxy",
      "! 软件没有列全",
      "! 查不到安装用的 ID，要自己装：Example App",
      "! npm 全局工具没有列入",
      "! Zed 的快捷键读不了",
    ]);
    const off = await open({ ...input, keys: `${TO_ZED}${down(1)} \r` });
    expect(off.frames.at(-1)).not.toContain("各仓库不同");
    const small = (await open({ ...input, rows: 10 })).frames[0]!;
    for (const kept of ["软件没有列全", "Example App", "npm 全局", "快捷键读不了"]) expect(small).toContain(kept);
    expect(small).not.toMatch(/各仓库不同|不会同步/);
  });
});
