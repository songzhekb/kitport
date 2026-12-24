import { expect, test } from "bun:test";
import { pickSync, type SyncPageOptions, type SyncRow } from "../src/sync-page.ts";
import { fakeScreen } from "./fake-screen.ts";

const UP = "\x1b[A";
const DOWN = "\x1b[B";

const row = (side: SyncRow["side"], name: string, more: Partial<SyncRow> = {}): SyncRow => ({ key: `${side}:${name}`, side, section: side, name, on: false, ...more });
const docker = row("restore", "Docker Desktop", { on: true });
const zip = row("restore", "7-Zip", { detail: "本机没装", pair: "7-Zip" });
const zedKit = row("restore", "Zed 的设置", { section: "conflict", detail: "用清单的", pair: "zed" });
const zedLocal = row("save", "Zed 的设置", { section: "conflict", detail: "用本机的", pair: "zed" });
const notion = row("save", "Notion", { on: true });
const snipaste = row("remove", "Snipaste", { detail: "本机已卸载" });
/** 顺序故意打乱：页面自己排 */
const all = [snipaste, zedKit, notion, zedLocal, docker, zip];
const removeZip = row("remove", "7-Zip", { detail: "本机没装", pair: "7-Zip" });
const quip = row("save", "Quip", { detail: "以前没勾过" });

async function run(keys: string, options: Partial<SyncPageOptions> = {}, height = 40) {
  const { screen, frames } = fakeScreen(keys, height);
  const result = await pickSync(screen, { title: "同步", rows: all, enter: "同步", enterEmpty: "这次不同步", notes: () => [], ...options });
  return { result, frames, last: frames.at(-1)! };
}

const cursorLine = (frame: string) => frame.split("\n").find((l) => l.startsWith("❯"));

test("完整画面：组的顺序固定，同一项的两行挨着，名称对齐", async () => {
  const { result, frames } = await run("\r", {
    more: [removeZip, quip],
    notes: (ticked) => [{ text: `还原 ${ticked.filter((r) => r.side === "restore").length} 项，保存 ${ticked.filter((r) => r.side === "save").length} 项` }],
  });
  expect(frames).toEqual([
    [
      "  同步",
      "",
      "  还原到本机",
      "❯ ● Docker Desktop   ",
      "  ○ 7-Zip            本机没装",
      "",
      "  两边都改过，选一个",
      "  ○ Zed 的设置       用清单的",
      "  ○ Zed 的设置       用本机的",
      "",
      "  保存到清单",
      "  ● Notion           ",
      "",
      "  从清单删除",
      "  ○ Snipaste         本机已卸载",
      "",
      "  还有 2 项以前没选的，按 h 显示",
      "",
      "  还原 1 项，保存 1 项",
      "",
      "  回车 同步 2 项   空格 勾选   q 取消",
      "  a 全选",
    ].join("\n"),
  ]);
  // 返回传进来的那几行，按页面上的顺序
  expect(result).toEqual([docker, notion]);
  expect(result![0]).toBe(docker);
});

test("只有一项时画面简短，没有内容的组不显示", async () => {
  const { frames } = await run("\r", { rows: [notion] });
  expect(frames).toEqual([["  同步", "", "  保存到清单", "❯ ● Notion   ", "", "  回车 同步 1 项   空格 勾选   q 取消", "  a 全选"].join("\n")]);
});

test("二选一：勾一边，另一边自动取消；也可以都不勾", async () => {
  const conflict = { rows: [zedKit, zedLocal] };
  expect((await run(" \r", conflict)).result).toEqual([zedKit]);
  expect((await run(` ${DOWN} \r`, conflict)).result).toEqual([zedLocal]);
  expect((await run(` ${DOWN} ${UP} \r`, conflict)).result).toEqual([zedKit]);
  expect((await run("  \r", conflict)).result).toEqual([]);
});

test("同一个 pair、同一边的不互斥，另一边勾上时一起取消", async () => {
  const app = row("restore", "Zed", { pair: "zed" });
  const settings = row("restore", "Zed 的设置", { pair: "zed" });
  const remove = row("remove", "Zed", { pair: "zed" });
  const rows = [app, settings, remove];
  expect((await run(` ${DOWN} \r`, { rows })).result).toEqual([app, settings]);
  expect((await run(` ${DOWN} ${DOWN} \r`, { rows })).result).toEqual([remove]);
  // 全选时补齐已经选了的那一边
  expect((await run(" a\r", { rows })).result).toEqual([app, settings]);
});

test("a 全选：二选一的保留原来勾着的，都没勾时不勾；从清单删除的不勾；再按一次全部取消", async () => {
  expect((await run("a\r")).result).toEqual([docker, zip, notion]);
  expect((await run("aa\r")).result).toEqual([]);
  // 光标先移到「用本机的」勾上
  expect((await run(`${DOWN.repeat(3)} a\r`)).result).toEqual([docker, zip, zedLocal, notion]);
  expect((await run(`${DOWN.repeat(3)} aa\r`)).result).toEqual([]);
  // 从清单删除的只能逐个勾；已经勾上的，全选时保留，全部取消时一起取消
  const onRemove = DOWN.repeat(all.length - 1);
  expect((await run(`${onRemove} a\r`)).result).toEqual([docker, zip, notion, snipaste]);
  expect((await run(`${onRemove} aa\r`)).result).toEqual([]);
  expect((await run("a\r", { rows: [snipaste] })).result).toEqual([]);
  // 只有二选一、都没勾：没有可以全选的
  expect((await run("a\r", { rows: [zedKit, zedLocal] })).result).toEqual([]);
});

test("隐藏行和显示的行二选一：勾其中一个，另一个取消", async () => {
  const options = { rows: [zip, notion], more: [removeZip] };
  // 按 h 后光标在隐藏行上
  expect((await run("h \r", options)).result).toEqual([notion, removeZip]);
  expect((await run(` h \r`, options)).result).toEqual([notion, removeZip]);
  expect((await run(`h ${UP}${UP} \r`, options)).result).toEqual([zip, notion]);
});

test("收起时，勾着的隐藏行被取消后不见了，光标还在刚按的那一行", async () => {
  const hidden = row("restore", "Zed", { pair: "zed", on: true });
  const shown = row("remove", "Zed", { pair: "zed" });
  const { result, last } = await run(`${UP} \r`, { rows: [notion, shown], more: [hidden] });
  expect(result).toEqual([notion, shown]);
  expect(cursorLine(last)).toStartWith("❯ ● Zed");
  expect(last).not.toContain("还原到本机");
});

test("全选时看不到另一边、另一边也没勾，照常勾上；另一边显示出来后不替用户选", async () => {
  const options = { rows: [zip], more: [removeZip] };
  expect((await run("a\r", options)).result).toEqual([zip]);
  expect((await run("ha\r", options)).result).toEqual([]);
});

test("按 h：隐藏行排在自己的组里，光标到第一个新出现的；收起后勾选过的还在", async () => {
  const { result, frames, last } = await run("h h\r", { rows: [notion, snipaste], more: [removeZip, quip] });
  expect(frames[0]).not.toContain("Quip");
  expect(frames[1]!.split("\n").slice(1, 9)).toEqual(["", "  保存到清单", "  ● Notion     ", "❯ ○ Quip       以前没勾过", "", "  从清单删除", "  ○ Snipaste   本机已卸载", "  ○ 7-Zip      本机没装"]);
  expect(frames[1]).toContain("\n\n  按 h 收起以前没选的\n\n  回车 ");
  expect(cursorLine(last)).toStartWith("❯ ● Quip");
  expect(last).not.toContain("7-Zip");
  // Quip 勾上了，只剩 7-Zip
  expect(last).toContain("还有 1 项以前没选的，按 h 显示");
  expect(result).toEqual([notion, quip]);
});

test("设置跟着软件：取消、重新勾上时一起变，单独改设置不影响软件", async () => {
  const app = row("save", "Zed", { on: true });
  const settings = row("save", "Zed 的设置", { on: true, parent: app.key });
  const rows = [app, settings, notion];
  expect((await run(" \r", { rows })).result).toEqual([notion]);
  expect((await run("  \r", { rows })).result).toEqual([app, settings, notion]);
  expect((await run(`${DOWN} \r`, { rows })).result).toEqual([app, notion]);
  // 一开始就按传进来的，不替上级改
  expect((await run("\r", { rows: [app, { ...settings, on: false }] })).result).toEqual([app]);
});

test("软件在隐藏行里，设置一样跟着变；设置在隐藏行里、全选时也是", async () => {
  const app = row("save", "Zed");
  const settings = row("save", "Zed 的设置", { parent: app.key });
  const hiddenApp = { rows: [settings], more: [app] };
  expect((await run("h \r", hiddenApp)).result).toEqual([settings, app]);
  // 收起后还看得到勾着的软件，取消时设置也取消
  expect((await run("h h \r", hiddenApp)).result).toEqual([]);
  const hiddenSettings = { rows: [app], more: [settings] };
  expect((await run("a\r", hiddenSettings)).result).toEqual([app, settings]);
  expect((await run("aa\r", hiddenSettings)).result).toEqual([]);
});

test("跟着软件变时也遵守二选一；两边都改过的设置仍由用户选", async () => {
  const restore = row("restore", "Zed", { pair: "zed" });
  const restoreSettings = row("restore", "Zed 的设置", { pair: "zed-settings", parent: restore.key });
  const remove = row("remove", "Zed", { pair: "zed" });
  const removeSettings = row("remove", "Zed 的设置", { pair: "zed-settings", parent: remove.key });
  const rows = [restore, restoreSettings, remove, removeSettings];
  expect((await run(" \r", { rows })).result).toEqual([restore, restoreSettings]);
  expect((await run(` ${DOWN}${DOWN} \r`, { rows })).result).toEqual([remove, removeSettings]);

  const app = row("restore", "Zed");
  const conflict = [app, { ...zedKit, parent: app.key }, { ...zedLocal, parent: app.key }];
  expect((await run(" \r", { rows: conflict })).result).toEqual([app]);
  expect((await run(` ${DOWN} ${UP} \r`, { rows: conflict })).result).toEqual([]);
});

test("回车的文字跟着有没有勾选变，都没勾也能回车；按 q 是 undefined", async () => {
  const { result, frames, last } = await run(" \r", { rows: [notion] });
  expect(frames[0]).toContain("回车 同步 1 项   ");
  expect(last).toContain("回车 这次不同步   ");
  expect(result).toEqual([]);
  expect((await run(" q")).result).toBeUndefined();
});

test("自己写了组标题的用自己的，同一组不拆开", async () => {
  const [a, b, c] = [row("save", "A", { group: "软件" }), row("save", "B"), row("save", "C", { group: "软件" })];
  const { frames } = await run("\r", { rows: [a, b, c] });
  expect(frames[0]!.split("\n").slice(1, 8).map((l) => l.trim())).toEqual(["", "软件", "❯ ○ A", "○ C", "", "保存到清单", "○ B"]);
});

test("行很多、窗口很矮：能滚动和搜索，当前组的标题和操作提示一直看得到", async () => {
  const many = [
    ...Array.from({ length: 30 }, (_, i) => row("restore", `软件 ${i + 1}`)),
    ...Array.from({ length: 30 }, (_, i) => row("save", `工具 ${i + 1}`)),
  ];
  const notes = () => [{ text: "说明一" }, { text: "说明二" }];
  for (const height of [6, 8, 12]) {
    const { frames } = await run(`${DOWN.repeat(59)}\r`, { rows: many, more: [quip], notes }, height);
    expect(frames).toHaveLength(60);
    for (const [i, frame] of frames.entries()) {
      const lines = frame.split("\n");
      expect(lines.length).toBeLessThan(height);
      expect(cursorLine(frame)?.trimEnd()).toBe(`❯ ○ ${many[i]!.name}`);
      expect(lines).toContain(i < 30 ? "  还原到本机" : "  保存到清单");
      expect(lines.slice(-2)).toEqual(["  回车 这次不同步   空格 勾选   q 取消", "  a 全选   f 搜索"]);
      expect(Math.max(...lines.map((l) => Bun.stringWidth(l, { ambiguousIsNarrow: false })))).toBeLessThan(80);
    }
  }
  const { result, frames } = await run("f工具 30\r \r", { rows: many }, 12);
  expect(frames[0]).toContain("f 搜索");
  expect(result?.map((r) => r.name)).toEqual(["工具 30"]);
});

test("项数少时没有搜索，按 f 没有反应；/ 一直没有反应", async () => {
  const { result, frames } = await run("f/ \r", { rows: [notion] });
  expect(result).toEqual([]);
  expect(frames.join()).not.toMatch(/搜索|找到/);
});

test("另外的操作写在第二行；返回 true 时带着勾选离开，包括隐藏行里勾的", async () => {
  const { result, frames } = await run("h c", { rows: [notion], more: [quip], actions: { c: { label: "切换同步方式", run: async () => true } } });
  expect(frames[0]).toEndWith("\n  a 全选   c 切换同步方式");
  expect(result).toEqual([notion, quip]);
});
