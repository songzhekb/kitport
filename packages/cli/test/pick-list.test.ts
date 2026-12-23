import { expect, test } from "bun:test";
import { gray } from "../src/screen.ts";
import { createPickList, noteLines } from "../src/views.ts";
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
  const { action, picked, frames } = await pick("/Q\r \r");
  expect(frames.some((f) => f.includes("搜索：Q") && f.includes("Quip") && !f.includes("Zed"))).toBe(true);
  expect([action, picked]).toEqual(["next", ["Quip"]]);
  expect((await pick("/a\rq")).action).toBe("cancel");
});

test("筛选不到时按键不出错，Esc 清除后恢复全部", async () => {
  const { picked, frames } = await pick("/xyz\r \x1b[B\x1b[A\x1b \r".replace("\x1b ", "\x1b"));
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
  expect(frames[0]).toContain("h 显示隐藏的 2 项");
  expect(frames[1]).toContain("❯ ○ Drive");
  expect(frames.at(-1)).toContain("● Drive");
  expect(frames.at(-1)).not.toContain("Teams");
  expect([...picked].map((r) => r.name)).toEqual(["Git", "Drive"]);
});

test("搜索时用方向键选中的一项，回车确定后还是它", async () => {
  expect((await pick("/\x1b[B\x1b[B\r \r")).picked).toEqual(["Quip"]);
});

test("说明分两种：「名称  内容」对齐、内容用正常颜色，和灰色的普通说明隔开", () => {
  const lines = noteLines([{ text: "", label: "软件装到", value: "D:\\Apps" }, { text: "普通说明" }, { text: "", label: "会修改", value: "用户 PATH" }], 80);
  expect(lines).toEqual([`  ${gray("软件装到   ")}D:\\Apps`, `  ${gray("会修改     ")}用户 PATH`, "", `  ${gray("普通说明")}`, ""]);
});
