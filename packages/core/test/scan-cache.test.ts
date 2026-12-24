import { describe, expect, test } from "bun:test";
import { LIST_DRIVES_PS } from "../src/drives.ts";
import { createFakeSys, type FakeSysOptions } from "../src/fake-sys.ts";
import { LIST_FONTS_PS } from "../src/fonts.ts";
import { downloadsDir } from "../src/kit-file.ts";
import { documentsDir } from "../src/new-vault.ts";
import { PICK_FOLDER_PS } from "../src/pick-folder.ts";
import { cached, cachedExec, clearScanCache, isReadOnlyCommand, startScanCache } from "../src/scan-cache.ts";
import { scanApps } from "../src/scan-apps.ts";
import { scanRuntimes } from "../src/scan-runtimes.ts";
import { scanFor, scanMachine } from "../src/scan.ts";
import { LIST_STORE_PACKAGES_PS } from "../src/store.ts";
import { READ_FULL_PATH_PS, READ_USER_ENV_PS, REMOVE_USER_ENV_PS, WRITE_USER_ENV_PS, type ExecResult } from "../src/sys.ts";

const SNAP = "9P1WXPKB68KX";
const isScript = (args: string[], script: string) => args.at(-1) === script;

/** 装了 Git、Snap（商店软件）、node 的 Windows；installed 可以中途改 */
function pc(options: Partial<FakeSysOptions> & { fail?: (command: string, args: string[]) => Partial<ExecResult> | undefined } = {}) {
  const installed = ["Git.Git"];
  const state = { node: "v22.11.0" };
  const sys = createFakeSys({
    platform: "windows",
    commands: async (command, args) => {
      await Bun.sleep(1);
      const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
      const failed = options.fail?.(command, args);
      if (failed) return { exitCode: 1, stdout: "", stderr: "failed", ...failed };
      if (command === "winget" && args[0] === "export") {
        await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ SourceDetails: { Name: "winget" }, Packages: installed.map((PackageIdentifier) => ({ PackageIdentifier })) }] }));
        return ok();
      }
      if (command === "winget") return ok();
      if (command === "mise" && args[0] === "ls") return ok(JSON.stringify({ "npm:pnpm": [{ version: "9.15.9", installed: true, active: true }] }));
      if (command === "mise") return ok();
      if (command === "powershell" && isScript(args, LIST_STORE_PACKAGES_PS)) return ok(JSON.stringify({ region: "JP", language: "ja-JP", packages: [{ name: "1234.Snap", family: "1234.Snap_abc", title: "Snap" }] }));
      if (command === "powershell") return ok("D:\\文档\r\n");
      if (command === "npm" && args[0] === "config") return ok("C:\\npm\r\n");
      if (command === "npm") return ok();
      if (command === "node") return ok(state.node);
      if (command === "where" && args[0] === "node") return ok("C:\\node\\node.exe");
      return { exitCode: -1, stdout: "", stderr: "", notFound: true };
    },
    http: () => ({ ok: true, status: 200, body: JSON.stringify({ Products: [{ ProductId: SNAP, LocalizedProperties: [{ ProductTitle: "Snap", PublisherName: "S" }], Properties: { PackageFamilyName: "1234.Snap_abc" } }] }) }),
    ...options,
  });
  const count = (command: string, first?: string) => sys.execCalls.filter((c) => c.command === command && (first === undefined || c.args[0] === first)).length;
  return { sys, installed, state, count };
}

const manifest = { packages: { git: { winget: "Git.Git" }, snap: { winget: SNAP } } };
const scanAll = (sys: ReturnType<typeof pc>["sys"]) => Promise.all([scanFor(sys, manifest), scanApps(sys), scanRuntimes(sys), documentsDir(sys)]);

describe("没有开始时", () => {
  test("每次都重新运行，sys 不变", async () => {
    const { sys, count } = pc();
    const { exec } = sys;
    let runs = 0;
    const value = { a: 1 };
    const run = async () => (runs++, value);
    expect(await cached(sys, "k", run)).toBe(value);
    expect(await cached(sys, "k", run)).toBe(value);
    expect(runs).toBe(2);
    clearScanCache(sys);
    await scanMachine(sys);
    await scanMachine(sys);
    expect(count("winget", "export")).toBe(2);
    expect(count("mise", "ls")).toBe(2);
    expect(sys.exec).toBe(exec);
  });
});

describe("开始以后", () => {
  test("同时扫描和先后扫描，每个查询只运行一次，结果和不开时一样", async () => {
    const plain = await scanAll(pc().sys);
    const { sys, count } = pc();
    startScanCache(sys);
    const first = await scanAll(sys);
    const calls = sys.execCalls.length;
    const second = await scanAll(sys);
    expect(first).toEqual(plain);
    expect(second).toEqual(plain);
    expect(first[0].wingetIds).toEqual(new Set(["git.git", SNAP.toLowerCase()]));
    expect(count("winget", "export")).toBe(1);
    expect(count("mise", "ls")).toBe(1);
    expect(count("node")).toBe(1);
    expect(count("npm")).toBe(1);
    // 商店软件、「文档」各一次
    expect(count("powershell")).toBe(2);
    // 按 ID 查、按包名查各一次
    expect(sys.httpCalls).toHaveLength(2);
    // 没装的命令算失败，会再查；其他的都不再运行
    const again = sys.execCalls.slice(calls).map((c) => c.command);
    expect(again.filter((c) => ["winget", "mise", "node", "npm", "powershell"].includes(c))).toEqual([]);
  });

  test("改了返回的数据不影响下一次，包括同时在等的", async () => {
    const { sys } = pc();
    startScanCache(sys);
    const run = async () => ({ list: [1], ids: new Set(["a"]) });
    const [a, b] = await Promise.all([cached(sys, "k", run), cached(sys, "k", run)]);
    a.list.push(2);
    a.ids.clear();
    expect(b).toEqual({ list: [1], ids: new Set(["a"]) });
    expect(await cached(sys, "k", run)).toEqual({ list: [1], ids: new Set(["a"]) });
    (await scanMachine(sys)).wingetIds.clear();
    expect((await scanMachine(sys)).wingetIds).toEqual(new Set(["git.git"]));
  });

  test("失败、超时的不留", async () => {
    let broken = true;
    const { sys, count } = pc({ fail: (command, args) => (broken && (command === "mise" || command === "node" || isScript(args, LIST_STORE_PACKAGES_PS) || args[0] === "export") ? { exitCode: -1, timedOut: true } : undefined) });
    startScanCache(sys);
    const bad = await scanFor(sys, manifest);
    expect(bad.warnings).toHaveLength(3);
    // 版本检查超时会马上再试一次，不能拿到同一个结果
    await scanRuntimes(sys);
    expect(count("node")).toBe(2);
    broken = false;
    const good = await scanFor(sys, manifest);
    expect(good.warnings).toEqual([]);
    expect(good.wingetIds.size).toBe(2);
    expect((await scanRuntimes(sys)).runtimes.map((r) => r.version)).toEqual(["22.11.0"]);

    let runs = 0;
    const run = async () => {
      if (++runs === 1) throw new Error("x");
      return runs;
    };
    expect(cached(sys, "throws", run)).rejects.toThrow("x");
    await Bun.sleep(1);
    expect(await cached(sys, "throws", run)).toBe(2);
    expect(await cached(sys, "throws", run)).toBe(2);
  });

  const changes: [string, (sys: ReturnType<typeof pc>["sys"]) => unknown][] = [
    ["winget install", (sys) => sys.exec("winget", ["install", "--id", "a.b"])],
    ["winget uninstall", (sys) => sys.exec("winget", ["uninstall", "--id", "a.b"])],
    ["mise use", (sys) => sys.exec("mise", ["use", "--global", "node@22"])],
    ["mise install", (sys) => sys.exec("mise", ["install", "node@22"])],
    ["mise uninstall", (sys) => sys.exec("mise", ["uninstall", "node@22"])],
    ["npm install -g", (sys) => sys.exec("npm", ["install", "-g", "pnpm"])],
    ["brew install", (sys) => sys.exec("brew", ["install", "jq"])],
    ["认不出的命令", (sys) => sys.exec("C:\\Setup.exe", ["/S"])],
    ["在终端里运行的命令", (sys) => sys.execInteractive("winget", ["install", "a.b"])],
    ["refreshPath", (sys) => sys.refreshPath()],
    ["writeUserEnv", (sys) => sys.writeUserEnv("Path", "C:\\x", "String")],
    ["removeUserEnv", (sys) => sys.removeUserEnv("X")],
    ["removeDir", (sys) => sys.removeDir("C:\\x")],
    ["改当前进程的 PATH", (sys) => sys.setEnv("PATH", "C:\\new")],
    ["clearScanCache", (sys) => clearScanCache(sys)],
  ];
  test.each(changes)("%s 之后重新查", async (_, change) => {
    const { sys, installed, state } = pc();
    startScanCache(sys);
    await scanAll(sys);
    await change(sys);
    installed.push("New.App");
    state.node = "v24.0.0";
    expect((await scanMachine(sys)).wingetIds.has("new.app")).toBe(true);
    expect((await scanRuntimes(sys)).runtimes[0]!.version).toBe("24.0.0");
  });

  test("安装失败也重新查；环境变量没有变时不用", async () => {
    const { sys, count } = pc({ env: { MISE_DATA_DIR: "D:\\mise" }, fail: (_, args) => (args[0] === "install" ? {} : undefined) });
    startScanCache(sys);
    await scanMachine(sys);
    sys.setEnv("MISE_DATA_DIR", "D:\\mise");
    await scanMachine(sys);
    expect(count("winget", "export")).toBe(1);
    await sys.exec("winget", ["install", "--id", "a.b"]);
    await scanMachine(sys);
    expect(count("winget", "export")).toBe(2);
  });

  test("查到一半、或安装进行中查到的都不留", async () => {
    const { sys } = pc();
    startScanCache(sys);
    let version = "旧";
    const slow = async () => {
      const seen = version;
      await Bun.sleep(20);
      return seen;
    };
    const before = cached(sys, "k", slow);
    const install = sys.exec("winget", ["install", "--id", "a.b"]);
    const during = cached(sys, "k", slow);
    await install;
    version = "新";
    expect(await cached(sys, "k", slow)).toBe("新");
    expect(await Promise.all([before, during])).toEqual(["旧", "旧"]);
    // 旧的查询后来才结束，也不会盖掉新的
    expect(await cached(sys, "k", async () => "没有用缓存")).toBe("新");
  });

  test("两个 sys 互不影响", async () => {
    const [a, b] = [pc(), pc()];
    startScanCache(a.sys);
    startScanCache(b.sys);
    b.installed.push("Only.B");
    expect((await scanMachine(a.sys)).wingetIds.size).toBe(1);
    expect((await scanMachine(b.sys)).wingetIds.size).toBe(2);
    await b.sys.refreshPath();
    await scanMachine(a.sys);
    await scanMachine(b.sys);
    expect([a.count("winget", "export"), b.count("winget", "export")]).toEqual([1, 2]);
  });

  test("结束后恢复原样；嵌套时最外层结束才算，重复结束没有影响", async () => {
    const { sys, count } = pc();
    const names = ["exec", "execInteractive", "refreshPath", "writeUserEnv", "removeUserEnv", "removeDir", "setEnv"] as const;
    const before = names.map((n) => sys[n]);
    const end = startScanCache(sys);
    const inner = startScanCache(sys);
    await scanMachine(sys);
    inner();
    inner();
    await scanMachine(sys);
    expect(count("winget", "export")).toBe(1);
    end();
    expect(names.map((n) => sys[n])).toEqual(before);
    await scanMachine(sys);
    await scanMachine(sys);
    expect(count("winget", "export")).toBe(3);
    // 新的一轮不用上一轮的结果
    startScanCache(sys);
    await scanMachine(sys);
    expect(count("winget", "export")).toBe(4);
  });

  test("参数、目录不同的命令分开存", async () => {
    const { sys, count } = pc();
    startScanCache(sys);
    await cachedExec(sys, "mise", ["ls", "--json"], { cwd: "C:\\a" });
    await cachedExec(sys, "mise", ["ls", "--json"], { cwd: "C:\\b" });
    await cachedExec(sys, "mise", ["ls"], { cwd: "C:\\b" });
    await cachedExec(sys, "mise", ["ls"], { cwd: "C:\\b" });
    expect(count("mise")).toBe(3);
  });

  test("「下载」的位置要用 PowerShell 查时，也只查一次", async () => {
    const sys = createFakeSys({ commands: () => ({ exitCode: 0, stdout: "D:\\下载\r\n", stderr: "" }) });
    startScanCache(sys);
    for (let i = 0; i < 2; i++) expect(await downloadsDir(sys)).toBe("D:\\下载");
    expect(sys.execCalls).toHaveLength(1);
  });

  test("其他只读的操作不清空", async () => {
    const { sys, count } = pc();
    startScanCache(sys);
    await scanMachine(sys);
    await downloadsDir(sys);
    await sys.exec("winget", ["--version"]);
    await sys.exec("gh", ["auth", "status"]);
    await sys.execInteractive("gh", ["auth", "login"]);
    await sys.writeFile("C:\\Users\\test\\.kitport\\state.json", "{}");
    await scanMachine(sys);
    expect(count("winget", "export")).toBe(1);
  });
});

test.each([
  ["商店 ID", { snap: { winget: SNAP } }, true],
  ["另有商店版的 winget ID", { firefox: { winget: "Mozilla.Firefox" } }, true],
  ["没有商店版的", { git: { winget: "Git.Git" } }, false],
])("清单里是%s：要用商店列表时，和 winget export 同时读", async (_, packages, reads) => {
  const { sys } = pc();
  const order: string[] = [];
  const { exec } = sys;
  sys.exec = async (command, args = [], options) => {
    order.push(`开始 ${command} ${args[0]}`);
    const res = await exec(command, args, options);
    order.push(`结束 ${command} ${args[0]}`);
    return res;
  };
  await scanFor(sys, { packages });
  const start = order.indexOf("开始 powershell -NoProfile");
  expect(start >= 0).toBe(reads);
  expect(start).toBeLessThan(order.indexOf("结束 winget export"));
});

test("isReadOnlyCommand：自己的脚本分得清，认不出的当作会改变本机", () => {
  const ps = (script: string) => isReadOnlyCommand("powershell", ["-NoProfile", "-Command", script]);
  for (const script of [LIST_DRIVES_PS, LIST_FONTS_PS, LIST_STORE_PACKAGES_PS, PICK_FOLDER_PS, READ_USER_ENV_PS, READ_FULL_PATH_PS]) expect(ps(script), script).toBe(true);
  for (const script of [WRITE_USER_ENV_PS, REMOVE_USER_ENV_PS, "Remove-AppxPackage x", "Start-Process a.exe", "winget install x"]) expect(ps(script), script).toBe(false);
  for (const [command, args] of [["node", ["-v"]], ["java", ["-XshowSettings:properties", "-version"]], ["go", ["version"]], ["winget", ["export", "-o", "x"]], ["npm", ["config", "get", "prefix"]]] as const) {
    expect(isReadOnlyCommand(command, [...args]), command).toBe(true);
  }
  for (const [command, args] of [["node", []], ["npm", ["config", "set", "prefix", "x"]], ["mise", ["use", "--version"]], ["constructor", ["x"]], ["powershell", ["-File", "a.ps1"]], ["/bin/bash", ["-c", "x"]]] as const) {
    expect(isReadOnlyCommand(command, [...args]), command).toBe(false);
  }
});
