import { describe, expect, test } from "bun:test";
import { simulatedMachine } from "../../../scripts/demo.ts";
import { showInstallProgress } from "../src/apply-view.ts";
import { fakeScreen } from "./fake-screen.ts";

const DIR = "C:\\Temp\\kitport-download";
const AGREE = ["--accept-package-agreements", "--accept-source-agreements"];

function machine(scenario = "new") {
  const sys = simulatedMachine(scenario, 0);
  /** 运行 winget，返回结果和它报告过的下载进度 */
  const winget = async (...args: string[]) => {
    let output = "";
    const result = await sys.exec("winget", args, { pty: true, onOutput: (chunk) => void (output += chunk) });
    return { ...result, progress: [...output.matchAll(/\x1b\]9;4;1;(\d+)/g)].map((m) => Number(m[1])) };
  };
  const download = (id: string, source = "winget") =>
    winget("download", "--id", id, "-e", "--source", source, "--skip-dependencies", "--download-directory", DIR, ...AGREE);
  const install = (id: string) => winget("install", "--id", id, "-e", "--source", "winget", ...AGREE);
  /** 把下好的安装文件移到 winget 的临时文件夹，返回新位置 */
  const putInPlace = async (id: string) => {
    const sha = (await sys.readFile(`${DIR}\\${id}.yaml`)).match(/^\s*InstallerSha256: (\S+)$/m)![1]!;
    const target = `${sys.tempDir}\\WinGet\\${id}.1.0.0\\${sha}`;
    await sys.renameFile(`${DIR}\\${id}.exe`, target);
    return target;
  };
  return { sys, download, install, putInPlace };
}

const ALL = [0, 20, 40, 60, 80, 100];

describe("模拟电脑的提前下载", () => {
  test("下载时报告进度，并写出安装文件和说明文件", async () => {
    const { sys, download } = machine();
    const result = await download("jqlang.jq");
    expect(result.exitCode).toBe(0);
    expect(result.progress).toEqual(ALL);
    expect(await sys.readDir(DIR)).toHaveLength(2);
    expect(await sys.exists(`${DIR}\\jqlang.jq.exe`)).toBe(true);
    const yaml = await sys.readFile(`${DIR}\\jqlang.jq.yaml`);
    expect(yaml).toMatch(/^PackageIdentifier: jqlang\.jq$/m);
    expect(yaml).toMatch(/^PackageVersion: 1\.0\.0$/m);
    expect(yaml).toMatch(/^  InstallerSha256: [0-9a-f]{64}$/m);
    // 哈希由 ID 固定算出：再下载一次内容不变，换一个软件就不同
    await download("jqlang.jq");
    expect(await sys.readFile(`${DIR}\\jqlang.jq.yaml`)).toBe(yaml);
    await download("ZedIndustries.Zed");
    const sha = (text: string) => text.match(/InstallerSha256: (\S+)/)![1]!;
    expect(sha(await sys.readFile(`${DIR}\\ZedIndustries.Zed.yaml`))).not.toBe(sha(yaml));
  });

  test("安装文件就位后，安装时不再下载，装完删掉文件；没有就位时照常下载", async () => {
    const { sys, download, install, putInPlace } = machine();
    await download("jqlang.jq");
    const target = await putInPlace("jqlang.jq");
    expect(await install("jqlang.jq")).toMatchObject({ exitCode: 0, progress: [] });
    expect(await sys.exists(target)).toBe(false);
    expect(await install("jqlang.jq")).toMatchObject({ exitCode: 0, progress: ALL });
    expect(await install("ZedIndustries.Zed")).toMatchObject({ exitCode: 0, progress: ALL });
  });

  test("会安装失败的软件，提前下载好了也一样失败", async () => {
    const { download, install, putInPlace } = machine("fail");
    expect((await download("jqlang.jq")).exitCode).toBe(0);
    await putInPlace("jqlang.jq");
    expect(await install("jqlang.jq")).toMatchObject({ exitCode: 1, progress: [] });
  });

  test("微软商店的软件不能提前下载，也不留下文件", async () => {
    const { sys, download } = machine();
    const result = await download("9P1WXPKB68KX", "msstore");
    expect(result.exitCode).not.toBe(0);
    expect(result.progress).toEqual([]);
    expect(await sys.exists(DIR)).toBe(false);
  });
});

test("画面：等下载时别的先好了，原来那项放回等待，之后还能再开始", () => {
  const { screen, frames, printed } = fakeScreen("");
  const step = (name: string) => ({ kind: "package" as const, name, detail: "" });
  const view = showInstallProgress([], [step("big"), step("small")], screen);
  view.begin("big");
  view.update(0.4);
  view.putBack();
  view.begin("small");
  expect(frames.at(-1)).toMatch(/· big\s*\n.*small\s+正在安装/);
  view.end();
  view.begin("big");
  expect(frames.at(-1)).toMatch(/big\s+正在安装\s*\n\s+✓ small/);
  view.end();
  view.finish();
  expect([...frames, ...printed].at(-1)).toMatch(/✓ big\s*\n\s+✓ small/);
});
