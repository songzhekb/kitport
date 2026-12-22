import { describe, expect, test } from "bun:test";
import { createFakeSys, VERSION, type FakeSysOptions } from "@kitport/core";
import { resolve } from "node:path";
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

  test("kp update（或 upgrade）升级 kp 本身", async () => {
    for (const cmd of ["update", "upgrade"]) {
      const { err, io } = capture();
      expect(await runCli([cmd], createFakeSys(), io)).toBe(1);
      expect(err.join("\n")).toContain("这个 kp 不是用安装脚本装的");
    }
  });
});

describe("新版本提示", () => {
  const HOME = "C:\\Users\\a\\.kitport";
  const MANIFEST = resolve(process.cwd(), "team.kit.yaml");
  const pc = (http: FakeSysOptions["http"]) =>
    createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\a",
      files: { [`${HOME}\\bin\\kp.cmd`]: "", [`${HOME}\\runtime\\bun.exe`]: "", [MANIFEST]: "schema_version: 1\n" },
      http,
    });
  const release = (version: string) => () => ({ ok: true, status: 200, body: JSON.stringify({ version, bun: "1.5.0" }) });
  const check = async (sys: ReturnType<typeof pc>, options: { interactive?: boolean; script?: string } = {}) => {
    const { err, io } = capture();
    const code = await runCli(["check", MANIFEST], sys, { ...io, isInteractive: () => options.interactive ?? true }, options.script ?? `${HOME}\\lib\\kp.js`);
    return { code, text: err.join("\n") };
  };

  test("有新版本时在最后提示一行；一天内不重复联网，但继续提示；清单地址不会被覆盖", async () => {
    const sys = pc(release("99.0.0"));
    for (let i = 0; i < 2; i++) {
      const { code, text } = await check(sys);
      expect(code).toBe(0);
      expect(text).toEndWith(`kp 有新版本 99.0.0（当前 ${VERSION}），运行 kp update 升级`);
    }
    expect(sys.httpCalls).toHaveLength(1);
    expect(JSON.parse(await sys.readFile(`${HOME}\\state.json`)).lastManifest).toBe(MANIFEST);
  });

  test("已是最新、断网、返回内容不对：不提示也不影响命令，断网时一天内不再试", async () => {
    const offline = () => ({ ok: false, error: "timed out", errorKind: "timeout" as const });
    for (const http of [release(VERSION), offline, release("99\u001b[31m"), () => ({ ok: true, status: 200, body: "<html>" })]) {
      const sys = pc(http);
      for (let i = 0; i < 2; i++) {
        const { code, text } = await check(sys);
        expect(code).toBe(0);
        expect(text).not.toContain("新版本");
      }
      expect(sys.httpCalls).toHaveLength(1);
    }
  });

  test("脚本里运行，或不是用安装脚本装的：不联网检查", async () => {
    for (const options of [{ interactive: false }, { script: "C:\\src\\main.ts" }]) {
      const sys = pc(release("99.0.0"));
      expect((await check(sys, options)).text).not.toContain("新版本");
      expect(sys.httpCalls).toEqual([]);
    }
  });
});
