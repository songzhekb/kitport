import { expect, test } from "bun:test";
import type { Manifest } from "../src/manifest.ts";
import { mergeManifests, mergeSettings, removeFromManifest } from "../src/merge-kit.ts";

const kit = (part: Partial<Manifest>): Manifest => ({ schemaVersion: 1, packages: {}, runtimes: {}, tools: {}, ...part });

test("mergeManifests：同一项用本机的，其他保留；内容一样不算更新", () => {
  const old = kit({
    packages: { git: { winget: "Git.Git" }, editor: { cask: "zed", winget: "ZedIndustries.Zed" } },
    runtimes: { node: ["18", "20"], java: ["17"] },
    tools: { "npm:pnpm": "9.1.0" },
  });
  const mine = kit({ packages: { zed: { winget: "zedindustries.zed" }, git: { winget: "Git.Git" }, jq: { winget: "jqlang.jq" } }, runtimes: { node: ["22"], java: ["17"] }, tools: { "npm:pnpm": "9.2.0" } });
  const merged = mergeManifests(old, mine);
  expect(merged.content.runtimes).toEqual({ node: ["18", "20", "22"], java: ["17"] });
  expect(Object.keys(merged.content.packages)).toEqual(["git", "editor", "jq"]);
  expect(merged.content.packages.editor).toMatchObject({ cask: "zed" });
  expect(merged.added).toEqual(["jq", "node 22"]);
  expect(merged.updated).toEqual(["pnpm 9.1.0 → 9.2.0"]);
  expect(merged.kept).toBe(5);
  const again = mergeManifests({ ...old, ...merged.content }, mine);
  expect([again.added, again.updated]).toEqual([[], []]);
});

test("mergeSettings：按软件和笔记库对应，顺序不变", () => {
  const s = (app: string, value: number, vault?: string) => ({ app, platform: "windows" as const, files: { "a.json": { value } }, ...(vault && { vault }) });
  const merged = mergeSettings([s("zed", 1), s("obsidian", 1, "a")], [s("obsidian", 1, "b"), s("zed", 2)]);
  expect(merged.apps).toEqual([s("zed", 2), s("obsidian", 1, "a"), s("obsidian", 1, "b")]);
  expect(merged).toMatchObject({ added: ["Obsidian（笔记库 b）的设置"], updated: ["Zed 的设置"], kept: 1 });
});

test("mergeSettings：设置项只是顺序不同，不算更新，仓库里的原样不动", () => {
  const s = (content: unknown) => ({ app: "zed", platform: "windows" as const, files: { "a.json": content } });
  const merged = mergeSettings([s({ x: 1, y: { a: 1, b: 2 } })], [s({ y: { b: 2, a: 1 }, x: 1 })]);
  expect(merged).toMatchObject({ added: [], updated: [], kept: 1 });
  expect(Object.keys(merged.apps[0]!.files["a.json"] as object)).toEqual(["x", "y"]);
  // 列表的顺序有意义
  expect(mergeSettings([s(["a", "b"])], [s(["b", "a"])]).updated).toEqual(["Zed 的设置"]);
});

test("运行环境：大版本相同的更新，不同的并存，默认版本不变；可以只删其中一个", () => {
  const merge = (old: Record<string, string[]>, mine: Record<string, string[]>) => mergeManifests(kit({ runtimes: old }), kit({ runtimes: mine }));
  const result = merge(
    { node: ["18.1.0", "20.11.0"], python: ["3.11"], java: ["zulu-17"], go: ["1.22.0"] },
    { node: ["20.12.0"], python: ["3.12"], java: ["temurin-21"], go: ["1.26.0"] },
  );
  expect(result.content.runtimes).toEqual({ node: ["18.1.0", "20.12.0"], python: ["3.11", "3.12"], java: ["zulu-17", "temurin-21"], go: ["1.26.0"] });
  expect(result.added).toEqual(["python 3.12", "java temurin-21"]);
  expect(result.updated).toEqual(["node 20.11.0 → 20.12.0", "go 1.22.0 → 1.26.0"]);
  expect(result.rest.map((i) => i.name)).toEqual(["node 18.1.0", "python 3.11", "java zulu-17"]);
  expect(result.kept).toBe(3);
  expect(removeFromManifest(result.content, [result.rest[0]!]).runtimes.node).toEqual(["20.12.0"]);
  expect(removeFromManifest(kit({ runtimes: { node: ["18"] } }), [{ kind: "runtimes", key: "node@18", name: "" }]).runtimes).toEqual({});
  // 已经有完全相同的版本，不动别的
  expect(merge({ node: ["20.1.0", "20.2.0"] }, { node: ["20.2.0"] })).toMatchObject({ updated: [], added: [], kept: 2 });
});
