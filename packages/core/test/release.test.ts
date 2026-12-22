import { describe, expect, test } from "bun:test";
import { assertTagMatchesVersion, buildReleaseMetadata, TARGET_BUN_VERSION } from "../../../scripts/build-release.ts";
import { findSha256, sha256 } from "../src/index.ts";

describe("发布产物生成（build-release）", () => {
  test("assertTagMatchesVersion 校验标签与 VERSION 一致", () => {
    expect(() => assertTagMatchesVersion(undefined, "0.1.0")).not.toThrow();
    expect(() => assertTagMatchesVersion("v0.1.0", "0.1.0")).not.toThrow();
    expect(() => assertTagMatchesVersion("refs/tags/v0.1.0", "0.1.0")).not.toThrow();
    expect(() => assertTagMatchesVersion("v0.2.0", "0.1.0")).toThrow("不一致");
  });

  test("buildReleaseMetadata 生成符合约定的 release.json 和 SHASUMS256.txt", () => {
    const content = "console.log('kitport');\n";
    const { releaseJson, shasums } = buildReleaseMetadata("0.1.0", TARGET_BUN_VERSION, new TextEncoder().encode(content));
    expect(JSON.parse(releaseJson)).toEqual({ version: "0.1.0", bun: TARGET_BUN_VERSION });
    expect(findSha256(shasums, "kp.js")).toBe(sha256(content));
  });
});
