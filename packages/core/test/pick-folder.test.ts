import { expect, test } from "bun:test";
import { createFakeSys } from "../src/fake-sys.ts";
import { pickFolder } from "../src/pick-folder.ts";

const picked = (stdout: string, exitCode = 0, env = {}) => pickFolder(createFakeSys({ env, commands: () => ({ exitCode, stdout, stderr: "" }) }), "标题", "D:\\");

test("pickFolder：选好、取消、窗口弹不出来", async () => {
  expect(await picked("\uFEFFD:\\软件 a\r\n")).toBe("D:\\软件 a");
  expect(await picked("\r\n")).toBe("");
  expect(await picked("", 1)).toBeUndefined();
  // 远程登录时窗口会弹在对方电脑上，没人能点
  expect(await picked("D:\\a", 0, { SSH_CONNECTION: "1" })).toBeUndefined();
  expect(await pickFolder(createFakeSys({ platform: "macos" }), "", "")).toBeUndefined();
});
