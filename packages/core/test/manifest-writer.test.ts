import { describe, expect, test } from "bun:test";
import { parseManifest } from "../src/manifest.ts";
import { formatManifest, type ManifestContent } from "../src/manifest-writer.ts";

function readBack(content: ManifestContent) {
  const { manifest, errors } = parseManifest(formatManifest(content), "kit.yaml");
  expect(errors).toEqual([]);
  return { packages: manifest!.packages, runtimes: manifest!.runtimes, tools: manifest!.tools };
}

describe("formatManifest", () => {
  test("写出的格式", () => {
    const text = formatManifest({
      packages: { zed: { cask: "zed", winget: "ZedIndustries.Zed" }, git: { winget: "Git.Git", brew: "git" } },
      runtimes: { python: ["3.10"], java: ["zulu-21", "zulu-17"] },
      tools: { "npm:pnpm": "9", "npm:@acme/cli": "2" },
    });
    expect(text).toBe(`schema_version: 1

packages:
  git: { winget: Git.Git, brew: git }
  zed: { winget: ZedIndustries.Zed, cask: zed }

runtimes:
  java: ["zulu-21", "zulu-17"]
  python: "3.10"

tools:
  "npm:@acme/cli": "2"
  "npm:pnpm": "9"
`);
  });

  test("空的段落不写", () => {
    expect(formatManifest({ packages: {}, runtimes: {}, tools: {} })).toBe("schema_version: 1\n");
    expect(formatManifest({ packages: {}, runtimes: { node: ["22"] }, tools: {} })).toBe('schema_version: 1\n\nruntimes:\n  node: "22"\n');
  });

  test("顺序和传入顺序无关", () => {
    const a = formatManifest({ packages: { a: { brew: "a" }, b: { brew: "b" } }, runtimes: {}, tools: {} });
    const b = formatManifest({ packages: { b: { brew: "b" }, a: { brew: "a" } }, runtimes: {}, tools: {} });
    expect(a).toBe(b);
  });

  test("容易被 YAML 读错的内容能原样读回", () => {
    const content: ManifestContent = {
      packages: {
        "7zip": { winget: "7zip.7zip" },
        "1e5": { winget: "1e5" },
        "0123": { winget: "0123" },
        true: { winget: "true" },
        null: { cask: "null" },
        store: { winget: "9NBLGGH4NNS1" },
        plus: { winget: "Notepad++.Notepad++", brew: "acme/tap/plus@2" },
        odd: { winget: 'a, b}: "c" # d\\e' },
      },
      runtimes: { node: ["22.10", "20"], ruby: ["latest"] },
      tools: { "npm:@acme/cli": "1.0", 'cargo:a"b # c': "2" },
    };
    expect(readBack(content)).toEqual(content);
  });

  test("不符合清单规则的内容抛出异常", () => {
    expect(() => formatManifest({ packages: {}, runtimes: { node: ["lts"] }, tools: {} })).toThrow("清单内容有问题");
    expect(() => formatManifest({ packages: { zed: {} }, runtimes: {}, tools: {} })).toThrow("至少要写一种安装方式");
    expect(() => formatManifest({ packages: {}, runtimes: { node: [] }, tools: {} })).toThrow("版本列表不能为空");
  });
});
