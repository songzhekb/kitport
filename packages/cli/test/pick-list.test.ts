import { describe, expect, test } from "bun:test";
import { gray, parseKeys } from "../src/screen.ts";
import { pick as pickPage } from "../src/scan-view.ts";
import { createPickList, keyLines, noteLines, type KeyHint, type PickListOptions, type PickRow } from "../src/views.ts";
import { fakeScreen } from "./fake-screen.ts";

async function pick(keys: string, long = true) {
  const { screen, frames } = fakeScreen(keys);
  const rows = ["Git", "Zed", "Quip"].map((name) => ({ name, group: "软件" }));
  const picked = new Set<(typeof rows)[number]>();
  const list = createPickList(screen, { title: "选择", rows, picked, enter: "下一步", long });
  list.draw();
  const action = await screen.readKeys((key) => {
    const result = list.onKey(key);
    if (!result) list.draw();
    return result;
  });
  return { action, picked: [...picked].map((r) => r.name), frames };
}

test("搜索时 q、a 是普通文字；确定后只对筛选出的勾选", async () => {
  const { action, picked, frames } = await pick("fQ\r \r");
  expect(frames.some((f) => f.endsWith("\n  f Q▏  找到 1 项\n  回车 完成   Esc 清除搜索") && f.includes("Quip") && !f.includes("Zed"))).toBe(true);
  expect(frames.at(-1)).toEndWith("\n  f Q  找到 1 项\n  回车 下一步（已选 1 项）   空格 勾选   Esc 清除搜索");
  expect([action, picked]).toEqual(["next", ["Quip"]]);
  expect((await pick("fa\rq")).action).toBe("cancel");
});

test("筛选不到时按键不出错，Esc 清除后恢复全部", async () => {
  const { picked, frames } = await pick("fxyz\r \x1b[B\x1b[A\x1b \r".replace("\x1b ", "\x1b"));
  expect(frames.some((f) => f.includes("没有找到"))).toBe(true);
  expect(picked).toEqual([]);
});

test("a 全选，再按一次全部取消；long 时可以一项都不选", async () => {
  expect((await pick("a\r")).picked).toEqual(["Git", "Zed", "Quip"]);
  expect(await pick("aa\r")).toMatchObject({ action: "next", picked: [] });
  expect((await pick("a\rq", false)).action).toBe("cancel");
});

test("默认不显示的行按 h 显示后可以勾选，收起后勾选过的还在", async () => {
  const { screen, frames } = fakeScreen("h h\r");
  const rows = [{ name: "Git", group: "软件" }];
  const more = [{ name: "Drive", group: "隐藏的" }, { name: "Teams", group: "隐藏的" }];
  const picked = new Set(rows);
  const list = createPickList(screen, { title: "选择", rows, more, picked, enter: "下一步", long: true });
  list.draw();
  await screen.readKeys((key) => {
    const result = list.onKey(key);
    if (!result) list.draw();
    return result;
  });
  expect(frames[0]).not.toContain("Drive");
  expect(frames[0]).toContain("\n\n  还有 2 项隐藏的，按 h 显示\n\n  回车 ");
  expect(frames[1]).toContain("❯ ○ Drive");
  expect(frames[1]).toContain("\n\n  按 h 收起隐藏的\n\n  回车 ");
  expect(frames.at(-1)).toContain("● Drive");
  expect(frames.at(-1)).not.toContain("Teams");
  // 已经勾上的看得到，不算在里面
  expect(frames.at(-1)).toContain("还有 1 项隐藏的，按 h 显示");
  expect([...picked].map((r) => r.name)).toEqual(["Git", "Drive"]);
});

test("搜索时用方向键选中的一项，回车确定后还是它", async () => {
  expect((await pick("f\x1b[B\x1b[B\r \r")).picked).toEqual(["Quip"]);
});

test("说明分两种：「名称  内容」对齐、内容用正常颜色，和灰色的普通说明隔开", () => {
  const lines = noteLines([{ text: "", label: "软件装到", value: "D:\\Apps" }, { text: "普通说明" }, { text: "", label: "会修改", value: "用户 PATH" }], 80);
  expect(lines).toEqual([`  ${gray("软件装到   ")}D:\\Apps`, `  ${gray("会修改     ")}用户 PATH`, "", `  ${gray("普通说明")}`, ""]);
});

test("搜索只认 f：按 / 没有反应；search 为 false 时 f 也没有反应", async () => {
  const slash = await pick("/ \r");
  expect(slash).toMatchObject({ action: "next", picked: ["Git"] });
  expect(slash.frames.join()).not.toContain("找到");
  // 列表短、没有 long 时不提示，也不能搜索
  const short = await pick("f \r", false);
  expect(short.picked).toEqual(["Git"]);
  expect(short.frames.join()).not.toMatch(/搜索|找到/);
});

test("回车写明几项：做的事直接写数量，下一步写在括号里，一项没选时只写动词", async () => {
  const enterOf = async (enter: string, count: number) => {
    const { screen, frames } = fakeScreen("");
    const rows = Array.from({ length: 4 }, (_, i) => ({ name: `软件 ${i}` }));
    createPickList(screen, { title: "选择", rows, picked: new Set(rows.slice(0, count)), enter, long: true }).draw();
    return /回车 (.+?) {3}/.exec(frames[0]!)![1];
  };
  for (const verb of ["同步", "还原", "安装", "删除", "保存"]) expect(await enterOf(verb, 2)).toBe(`${verb} 2 项`);
  expect(await enterOf("下一步", 4)).toBe("下一步（已选 4 项）");
  expect(await enterOf("同步", 0)).toBe("同步");
});

test("隐藏的都勾上、收起以后，不再有那一行", async () => {
  const { screen, frames } = fakeScreen("h h\r");
  const more = [{ name: "Drive" }];
  await pickPage(screen, { title: "选择", rows: [{ name: "Git" }], more, picked: new Set<PickRow>(), enter: "下一步", long: true });
  expect(frames[0]).toContain("还有 1 项隐藏的，按 h 显示");
  expect(frames.at(-1)).toContain("❯ ● Drive");
  expect(frames.at(-1)).not.toContain("按 h");
});

describe("底部操作", () => {
  const main: KeyHint[] = [["回车", "同步 12 项"], ["空格", "勾选"], ["q", "取消"]];
  const others: KeyHint[] = [["a", "全选"], ["f", "搜索"], ["o", "选择文件"], ["c", "切换同步方式"]];
  const plain = (columns: number) => keyLines(main, others, columns).map((l) => Bun.stripANSI(l));

  test("够宽时两行，最前面是回车；没有其他操作时只有一行", () => {
    expect(plain(80)).toEqual(["  回车 同步 12 项   空格 勾选   q 取消", "  a 全选   f 搜索   o 选择文件   c 切换同步方式"]);
    expect(keyLines(main, [], 80)).toHaveLength(1);
  });

  test("窗口窄时换行，每行不超过宽度，一个操作都不少，两组不混在一行", () => {
    for (let columns = 24; columns <= 80; columns++) {
      const lines = plain(columns);
      for (const l of lines) expect(Bun.stringWidth(l, { ambiguousIsNarrow: false })).toBeLessThan(columns);
      expect(lines[0]).toStartWith("  回车 同步 12 项");
      expect(lines.flatMap((l) => l.trim().split("   "))).toEqual([...main, ...others].map((h) => h.join(" ")));
      expect(lines.filter((l) => l.startsWith("  a 全选"))).toHaveLength(1);
    }
    expect(plain(24).length).toBeGreaterThan(plain(80).length);
  });
});

describe("另外的操作", () => {
  async function open(keys: string, run: () => Promise<boolean>) {
    const { screen, frames, events } = fakeScreen("");
    // 离开又回来时接着读后面的按键
    const rest = parseKeys(keys);
    screen.readKeys = async (onKey) => {
      while (rest.length > 0) {
        const result = onKey(rest.shift()!);
        if (result !== undefined) return result;
      }
      throw new Error("没有结束");
    };
    const options: PickListOptions<PickRow> = { title: "选择", rows: [{ name: "Git" }, { name: "Zed" }], picked: new Set(), enter: "同步", long: true, search: false, actions: { c: { label: "切换同步方式", run } } };
    const result = await pickPage(screen, options);
    return { result: result?.map((r) => r.name), frames, events, rest };
  }

  test("run 返回 false：留在原页，勾选和光标都还在，可以接着选", async () => {
    let runs = 0;
    const { result, frames } = await open("\x1b[B c \x1b[A \r", async () => (runs++, false));
    expect(frames[0]).toEndWith("\n  a 全选   c 切换同步方式");
    // 移动、勾选之后按 c，回来重画的和离开前一样
    expect(frames[3]).toBe(frames[2]!);
    expect(frames[3]).toContain("❯ ● Zed");
    expect(runs).toBe(1);
    expect(result).toEqual(["Git"]);
  });

  test("run 返回 true：离开这一页，带着勾选，后面的按键不再读；先擦掉画面再运行", async () => {
    const seen: (string | undefined)[] = [];
    const page = open(" cq", async () => (seen.push("run"), true));
    const { result, events, rest } = await page;
    expect(seen).toEqual(["run"]);
    expect(result).toEqual(["Git"]);
    expect(rest).toEqual(["q"]);
    expect(events).toEqual(["draw", "draw", "clear", "clear"]);
  });

  test("一项没勾也能用", async () => {
    expect((await open("c", async () => true)).result).toEqual([]);
  });
});
