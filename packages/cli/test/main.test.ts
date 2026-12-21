import { describe, expect, test } from "bun:test";
import { createFakeSys } from "@kitport/core";
import { runCli } from "../src/main.ts";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) } };
}

describe("CLI 命令入口", () => {
  test("help 只把能用的命令放在「用法」里，init / sync 标为开发中", async () => {
    const { out, io } = capture();
    expect(await runCli(["help"], createFakeSys(), io)).toBe(0);
    const text = out.join("\n");
    expect(text.indexOf("kp apply")).toBeLessThan(text.indexOf("开发中"));
    expect(text.indexOf("kp init")).toBeGreaterThan(text.indexOf("开发中"));
  });

  test("kp init / kp sync 说明还在开发中，指向能用的命令，退出码 1", async () => {
    for (const cmd of ["init", "sync"]) {
      const { err, io } = capture();
      expect(await runCli([cmd], createFakeSys(), io)).toBe(1);
      expect(err.join("\n")).toContain(`kp ${cmd} 还在开发中`);
      expect(err.join("\n")).not.toContain("未知命令");
    }
  });

  test("未知命令退出码 1", async () => {
    const { err, io } = capture();
    expect(await runCli(["foo"], createFakeSys(), io)).toBe(1);
    expect(err.join("\n")).toContain("未知命令：foo");
  });
});
