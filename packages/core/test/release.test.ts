import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertTagMatchesVersion, buildReleaseMetadata, parseTagArg, TARGET_BUN_VERSION } from "../../../scripts/build-release.ts";
import { findSha256, sha256 } from "../src/index.ts";

describe("发布产物生成（build-release）", () => {
  test("assertTagMatchesVersion 校验标签与 VERSION 一致", () => {
    expect(() => assertTagMatchesVersion(undefined, "0.1.0")).not.toThrow();
    expect(() => assertTagMatchesVersion("v0.1.0", "0.1.0")).not.toThrow();
    expect(() => assertTagMatchesVersion("refs/tags/v0.1.0", "0.1.0")).not.toThrow();
    expect(() => assertTagMatchesVersion("v0.2.0", "0.1.0")).toThrow("不一致");
  });

  test("--tag 没写值时报错，不会悄悄跳过版本校验", () => {
    expect(parseTagArg([])).toBeUndefined();
    expect(parseTagArg(["--tag", "v0.1.0"])).toBe("v0.1.0");
    expect(() => parseTagArg(["--tag"])).toThrow("--tag 后面要写标签");
    expect(() => parseTagArg(["--tag", ""])).toThrow("--tag 后面要写标签");
  });

  test("各 workflow 用的 Bun 版本和 TARGET_BUN_VERSION 一致", () => {
    const dir = join(import.meta.dir, "../../../.github/workflows");
    const found = readdirSync(dir).flatMap((f) =>
      [...readFileSync(join(dir, f), "utf8").matchAll(/bun-version:\s*"([^"]+)"/g)].map((m) => `${f} ${m[1]}`),
    );
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((x) => !x.endsWith(` ${TARGET_BUN_VERSION}`))).toEqual([]);
  });

  test("buildReleaseMetadata 生成符合约定的 release.json 和 SHASUMS256.txt", () => {
    const content = "console.log('kitport');\n";
    const { releaseJson, shasums } = buildReleaseMetadata("0.1.0", TARGET_BUN_VERSION, new TextEncoder().encode(content));
    expect(JSON.parse(releaseJson)).toEqual({ version: "0.1.0", bun: TARGET_BUN_VERSION });
    expect(findSha256(shasums, "kp.js")).toBe(sha256(content));
  });
});
