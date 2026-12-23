import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { asciiPowerShell } from "../../../scripts/build-installer.ts";
import {
  compareVersions,
  createFakeSys,
  findSha256,
  formatSelfUpdateResult,
  findNewVersion, selfUpdate,
  sha256,
} from "../src/index.ts";

const HOME = "C:\\Users\\a\\.kitport";
const SCRIPT = `${HOME}\\lib\\kp.js`;
const BASE = "https://example.test/dl";

function installedSys(http: Record<string, { ok: boolean; status?: number; body?: string; error?: string }>) {
  return createFakeSys({
    platform: "windows",
    files: {
      [SCRIPT]: "old kp",
      [`${HOME}\\bin\\kp.cmd`]: "@echo",
      [`${HOME}\\runtime\\bun.exe`]: "bin",
    },
    http,
  });
}

function release(version: string, bun = "1.5.0") {
  return { ok: true, status: 200, body: JSON.stringify({ version, bun }) };
}

describe("compareVersions / findSha256", () => {
  test("按数字比较版本", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.1.0", "0.2.0")).toBeLessThan(0);
  });
  test("从 SHASUMS256.txt 找哈希（兼容 *文件名）", () => {
    expect(findSha256("AAA  release.json\nBBB *kp.js\n", "kp.js")).toBe("bbb");
    expect(findSha256("AAA  other\n", "kp.js")).toBeUndefined();
  });
});

describe("selfUpdate", () => {
  const base = { currentVersion: "0.1.0", runtimeVersion: "1.5.0", scriptPath: SCRIPT, downloadBase: BASE };

  test("不是安装脚本装的（从源码运行）：不能自升级", async () => {
    const sys = installedSys({});
    const r = await selfUpdate(sys, { ...base, scriptPath: "C:\\src\\kitport\\packages\\cli\\src\\main.ts" });
    expect(r.kind).toBe("not-installed");
    expect(formatSelfUpdateResult(r, "windows")).toContain("irm https://kitport.kelvoid.com/install.ps1 | iex");
    expect(sys.httpCalls).toEqual([]);
  });

  test("已经是最新版本", async () => {
    const sys = installedSys({ [`${BASE}/release.json`]: release("0.1.0") });
    const r = await selfUpdate(sys, base);
    expect(formatSelfUpdateResult(r, "windows")).toBe("✓ 已经是最新版本 0.1.0");
  });

  test("新版本要换运行时：不替换，提示重新运行安装命令", async () => {
    const sys = installedSys({ [`${BASE}/release.json`]: release("0.2.0", "1.6.0") });
    const r = await selfUpdate(sys, base);
    expect(r.kind).toBe("needs-runtime");
    expect(formatSelfUpdateResult(r, "macos")).toContain("curl -fsSL https://kitport.kelvoid.com/install.sh | sh");
    expect(await sys.readFile(SCRIPT)).toBe("old kp");
  });

  test("校验通过：先写临时文件再替换 kp.js", async () => {
    const js = "console.log('kp 0.2.0')\n";
    const sys = installedSys({
      [`${BASE}/release.json`]: release("0.2.0"),
      [`${BASE}/SHASUMS256.txt`]: { ok: true, status: 200, body: `${sha256(js)}  kp.js\n` },
      [`${BASE}/kp.js`]: { ok: true, status: 200, body: js },
    });
    const r = await selfUpdate(sys, base);
    expect(formatSelfUpdateResult(r, "windows")).toBe("✓ 已升级：0.1.0 → 0.2.0");
    expect(await sys.readFile(SCRIPT)).toBe(js);
    expect(await sys.exists(`${SCRIPT}.tmp`)).toBe(false);
  });

  test("校验失败或下载失败：不改动现在的 kp.js", async () => {
    const bad = installedSys({
      [`${BASE}/release.json`]: release("0.2.0"),
      [`${BASE}/SHASUMS256.txt`]: { ok: true, status: 200, body: `${"0".repeat(64)}  kp.js\n` },
      [`${BASE}/kp.js`]: { ok: true, status: 200, body: "tampered" },
    });
    const r1 = await selfUpdate(bad, base);
    expect(formatSelfUpdateResult(r1, "windows")).toContain("kp.js 校验失败");
    expect(await bad.readFile(SCRIPT)).toBe("old kp");

    const notFound = installedSys({ [`${BASE}/release.json`]: { ok: true, status: 404, body: "" } });
    const r2 = await selfUpdate(notFound, base);
    expect(formatSelfUpdateResult(r2, "windows")).toContain("下载 release.json 失败（HTTP 404）");
  });
});

describe("发布用的 install.ps1", () => {
  test("中文转成 Base64、去掉整行注释、双引号字符串原样保留", () => {
    const out = asciiPowerShell("# 注释\nSay ('✓ kitport {0} 已安装' -f $v)\n$u = \"$base/kp.js\"\nSay 'It''s ok'\n");
    expect(out).not.toMatch(/[^\x00-\x7f]/);
    expect(out).not.toContain("注释");
    expect(out).toContain('$u = "$base/kp.js"');
    expect(out).toContain("Say 'It''s ok'");
    const b64 = out.match(/\(D '([^']+)'\)/)![1]!;
    expect(Buffer.from(b64, "base64").toString("utf8")).toBe("✓ kitport {0} 已安装");
  });

  test("中文写在双引号或单引号外面时报错", () => {
    expect(() => asciiPowerShell('Say "中文"\n')).toThrow("非 ASCII");
  });

  test("仓库里的 install/install.ps1 能生成纯 ASCII 文件", () => {
    expect(asciiPowerShell(readFileSync("install/uninstall.ps1", "utf8"))).toMatch(/^[\x00-\x7f]+$/);
    const out = asciiPowerShell(readFileSync("install/install.ps1", "utf8"));
    expect(out).not.toMatch(/[^\x00-\x7f]/);
    expect(out).toContain("function D(");
  });
});

test("findNewVersion：满一天才重新检查；查不到时沿用上次的结果；时钟调回过去时重新检查", async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const last = { at: 10 * DAY, latest: "2.0.0" };
  const sys = createFakeSys({ http: () => ({ ok: false, error: "offline", errorKind: "network" }) });
  const at = (now: number) => findNewVersion(sys, last, { currentVersion: "1.0.0", now });
  expect(await at(11 * DAY - 1)).toEqual({ newer: "2.0.0" });
  expect(sys.httpCalls).toHaveLength(0);
  expect(await at(11 * DAY)).toEqual({ newer: "2.0.0", checked: { at: 11 * DAY, latest: "2.0.0" } });
  await at(DAY);
  expect(sys.httpCalls).toHaveLength(2);
});
