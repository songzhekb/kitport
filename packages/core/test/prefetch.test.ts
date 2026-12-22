import { expect, test } from "bun:test";
import type { ApplyPlan } from "../src/apply.ts";
import { createFakeSys } from "../src/fake-sys.ts";
import { executeInstallPlan } from "../src/install.ts";
import { startPrefetch } from "../src/prefetch.ts";

const SHA = "AB".repeat(32);
const yaml = (id: string, version = "1.2.0", sha = SHA) =>
  `PackageIdentifier: ${id}\r\nPackageVersion: ${version}\r\nIcons:\r\n- IconSha256: ${"0".repeat(64)}\r\nInstallers:\r\n- Dependencies:\r\n    PackageDependencies:\r\n    - PackageIdentifier: Other.Dep\r\n- InstallerType: exe\r\n  InstallerSha256: ${sha}\r\n`;

/** 模拟 winget；download 的行为由 onDownload 决定 */
function machine(onDownload: (id: string, dir: string, put: (file: string, text: string) => Promise<void>) => Promise<number>) {
  const calls: string[] = [];
  const sys = createFakeSys({
    platform: "windows",
    commands: async (_cmd, args, options) => {
      const value = (name: string) => args[args.indexOf(name) + 1]!;
      let exitCode = 0;
      if (args[0] === "download" || args[0] === "install") calls.push(`${args[0]} ${value("--id")}`);
      if (args[0] === "download") {
        options.onOutput?.("\x1b]9;4;1;50\x07");
        const dir = value("--download-directory");
        exitCode = await onDownload(value("--id"), dir, (file, text) => sys.writeFile(`${dir}\\${file}`, text));
      }
      return { exitCode, stdout: "", stderr: "" };
    },
  });
  return { sys, calls };
}

const good = async (id: string, _dir: string, put: (file: string, text: string) => Promise<void>) => {
  await put("Setup.exe", "bin");
  await put("Setup.yaml", yaml(id));
  return 0;
};
const none = () => {};
const target = (sys: { tempDir: string }, id: string) => `${sys.tempDir}\\WinGet\\${id}.1.2.0\\${SHA.toLowerCase()}`;

test("下载好的文件放到 winget 会去找的位置，临时目录里不留东西", async () => {
  const { sys } = machine(good);
  const seen: (number | undefined)[] = [];
  expect(await startPrefetch(sys, ["A.B"], 1000).wait("A.B", (f) => seen.push(f))).toBe(target(sys, "A.B"));
  expect(await sys.readFile(target(sys, "A.B"))).toBe("bin");
  expect(await sys.exists(`${sys.tempDir}\\kitport-download`)).toBe(false);
  expect(seen).toContain(0.5);
});

test("下载失败、说明文件看不懂、版本名有特殊字符：都算没有提前下载，也不留文件", async () => {
  const cases = [
    machine(async () => 1),
    machine(async (_id, _dir, put) => (await put("a.exe", "bin"), 0)),
    machine(async (id, _dir, put) => (await put("a.exe", "bin"), await put("a.yaml", yaml(id, "1.0/..\\x")), 0)),
    machine(async (id, _dir, put) => (await put("a.exe", "bin"), await put("a.yaml", yaml(id) + yaml(id)), 0)),
    machine(async () => Promise.reject(new Error("坏了"))),
  ];
  for (const { sys } of cases) {
    expect(await startPrefetch(sys, ["A.B"], 1000).wait("A.B", none)).toBeUndefined();
    expect(await sys.exists(sys.tempDir)).toBe(false);
  }
});

test("最多同时下载 3 个，都会轮到；9 开头的商店软件不提前下载", async () => {
  let running = 0;
  let most = 0;
  const { sys, calls } = machine(async (...args) => {
    most = Math.max(most, ++running);
    await Bun.sleep(1);
    running--;
    return good(...args);
  });
  const ids = ["A.A", "A.B", "A.C", "A.D", "A.E", "XP89DCGQ3K6VLD", "9P1WXPKB68KX"];
  const prefetch = startPrefetch(sys, ids, 1000);
  expect((await Promise.all(ids.map((id) => prefetch.wait(id, none)))).map(Boolean)).toEqual([true, true, true, true, true, true, false]);
  expect(most).toBe(3);
  expect(calls).not.toContain("download 9P1WXPKB68KX");
});

test("安装：每个都等自己下载完，按顺序装；下载失败的照常安装；只有一项时不提前下载", async () => {
  const plan = (...ids: string[]) =>
    ({ platform: "windows", runtimes: [], tools: [], packages: ids.map((name) => ({ id: name, status: "install", installer: { kind: "winget", name } })) }) as unknown as ApplyPlan;
  const { sys, calls } = machine(async (id, dir, put) => (id === "A.B" ? 1 : good(id, dir, put)));
  const result = await executeInstallPlan(plan("A.A", "A.B", "A.C"), sys);
  expect(result.ok).toBe(true);
  expect(calls.filter((c) => c.startsWith("install"))).toEqual(["install A.A", "install A.B", "install A.C"]);
  expect(result.results.every((r) => r.waitMs !== undefined && r.totalMs! >= r.waitMs)).toBe(true);

  // 装好后，winget 没用上的文件也不留下
  expect(await sys.exists(target(sys, "A.A"))).toBe(false);

  const single = machine(good);
  await executeInstallPlan(plan("A.A"), single.sys);
  expect(single.calls).toEqual(["install A.A"]);
});
