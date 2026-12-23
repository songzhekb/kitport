import { expect, test } from "bun:test";
import { pickOne } from "../src/views.ts";
import { fakeScreen } from "./fake-screen.ts";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const rows = [
  { name: "文件", detail: "存到文档" },
  { name: "GitHub", detail: "需登录" },
  { name: "其他", detail: "自己选" },
];

async function pick(keys: string, selected = rows[0]!) {
  const { screen, frames, events } = fakeScreen(keys);
  const row = await pickOne(screen, {
    title: "保存在哪里？", rows, selected,
    enter: (r) => `用${r.name}`,
    notes: (r) => [{ text: `说明：${r.name}` }],
  });
  return { name: row?.name, frames, events };
}

/** 一帧里带 ● 的行 */
const marked = (frame: string) => frame.split("\n").filter((l) => l.includes("●")).map((l) => l.trim().split(/\s+/).slice(0, 3).join(" "));

test("默认停在 selected，直接回车就选它", async () => {
  const { name, frames } = await pick("\r", rows[1]);
  expect(name).toBe("GitHub");
  expect(frames).toHaveLength(1);
  expect(marked(frames[0]!)).toEqual(["❯ ● GitHub"]);
  for (const text of ["保存在哪里？", "○ 文件", "存到文档", "○ 其他"]) expect(frames[0]).toContain(text);
});

test("↑↓ 移动时 ● 跟着走，首尾相接；说明和回车提示跟着变", async () => {
  const { name, frames } = await pick(`${UP}${DOWN}${DOWN}\r`);
  expect(name).toBe("GitHub");
  const path = ["文件", "其他", "文件", "GitHub"];
  expect(frames.map(marked)).toEqual(path.map((n) => [`❯ ● ${n}`]));
  expect(frames.map((f) => f.match(/说明：\S+/g))).toEqual(path.map((n) => [`说明：${n}`]));
  expect(frames.map((f) => f.match(/回车 \S+/g))).toEqual(path.map((n) => [`回车 用${n}`]));
});

// 后面跟一个回车：没有当场取消的话会选中一行
test.each([["q", "q"], ["Q", "Q"], ["Esc", "\x1b"], ["Ctrl+C", "\x03"]])("%s 取消", async (_, key) => {
  const { name, events } = await pick(`${DOWN}${key}\r`);
  expect(name).toBeUndefined();
  expect(events).toEqual(["draw", "draw", "clear"]);
});

test("空格不影响结果", async () => {
  const { name, frames } = await pick(`${DOWN} \r`);
  expect(name).toBe("GitHub");
  expect(marked(frames.at(-1)!)).toEqual(["❯ ● GitHub"]);
});

test("选好后清掉画面", async () => {
  expect((await pick("\r")).events).toEqual(["draw", "clear"]);
});
