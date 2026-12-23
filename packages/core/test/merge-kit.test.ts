import { describe, expect, test } from "bun:test";
import type { Manifest } from "../src/manifest.ts";
import type { StoredAppSettings } from "../src/settings-file.ts";
import { mergeManifests, mergeSettings, ownershipOf, removeFromManifest } from "../src/merge-kit.ts";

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

test("mergeSettings：按软件对应，顺序不变", () => {
  const s = (app: string, value: number) => ({ app, platform: "windows" as const, files: { "a.json": { value } } });
  const merged = mergeSettings([s("zed", 1), s("a", 1)], [s("obsidian", 1), s("zed", 2)], { base: [s("zed", 1)] });
  expect(merged.apps).toEqual([s("zed", 2), s("a", 1), s("obsidian", 1)]);
  expect(merged).toMatchObject({ added: ["Obsidian 的设置"], updated: ["Zed 的设置"], kept: 1 });
});

test("mergeSettings：设置项只是顺序不同，不算更新，仓库里的原样不动", () => {
  const s = (content: unknown) => ({ app: "zed", platform: "windows" as const, files: { "a.json": content } });
  const merged = mergeSettings([s({ x: 1, y: { a: 1, b: 2 } })], [s({ y: { b: 2, a: 1 }, x: 1 })]);
  expect(merged).toMatchObject({ added: [], updated: [], kept: 1 });
  expect(Object.keys(merged.apps[0]!.files["a.json"] as object)).toEqual(["x", "y"]);
  // 列表的顺序有意义
  expect(mergeSettings([s(["a", "b"])], [s(["b", "a"])], { base: [s(["a", "b"])] }).updated).toEqual(["Zed 的设置"]);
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

describe("软件设置：和上次同步时的比较", () => {
  const zed = (settings: object | undefined, keymap?: unknown[]): StoredAppSettings => ({ app: "zed", platform: "windows", files: { ...(settings && { "settings.json": settings }), ...(keymap && { "keymap.json": keymap }) } });
  const merge = (base: StoredAppSettings | undefined, mine: StoredAppSettings, inKit: StoredAppSettings, options = {}) => mergeSettings([inKit], [mine], { base: base && [base], ...options });

  test("只有清单改了：保留清单的，不记成已经同步", () => {
    const [old, next] = [zed({ theme: "A" }), zed({ theme: "B" })];
    expect(merge(old, old, next)).toMatchObject({ apps: [next], updated: [], newer: ["zed"], conflicts: [], synced: [old] });
  });

  test("只有本机改了：更新清单", () => {
    const [old, next] = [zed({ theme: "A" }), zed({ theme: "B" })];
    expect(merge(old, next, old)).toMatchObject({ apps: [next], updatedApps: ["zed"], newer: [], conflicts: [], synced: [next] });
  });

  test("两边改了不同的项：都要，包括下一层和删除", () => {
    const base = zed({ theme: "A", tab_size: 2, vim_mode: true, terminal: { dock: "left", button: true } });
    const mine = zed({ theme: "B", tab_size: 2, terminal: { dock: "right", button: true } });
    const inKit = zed({ theme: "A", vim_mode: true, terminal: { dock: "left", button: false } });
    const result = merge(base, mine, inKit);
    expect(result.apps).toEqual([zed({ theme: "B", terminal: { dock: "right", button: false } })]);
    // 清单里的改动本机还没有：记本机的，以后 kp sync 才会取回
    expect(result).toMatchObject({ conflicts: [], newer: ["zed"], synced: [mine] });
  });

  test("同一项、整份的快捷键两边都改过：保留清单的；选了用本机的才换", () => {
    const base = zed({ theme: "A", tab_size: 2 }, [1]);
    const mine = zed({ theme: "B", tab_size: 4 }, [2]);
    const inKit = zed({ theme: "C", tab_size: 2 }, [3]);
    const result = merge(base, mine, inKit);
    expect(result.apps).toEqual([zed({ theme: "C", tab_size: 4 }, [3])]);
    expect(result.conflicts).toEqual([{ app: "zed", items: ["theme", "快捷键"] }]);
    // 冲突的仍然记上次的，下次还认得出是冲突
    expect(result.synced).toEqual([zed({ theme: "A", tab_size: 4 }, [1])]);
    expect(merge(result.synced[0], mine, result.apps[0]!).conflicts).toEqual(result.conflicts);
    expect(merge(base, mine, inKit, { useMine: ["zed"] })).toMatchObject({ apps: [mine], synced: [mine] });
  });

  test("本机没同步过、内容不同：保留清单的，不记；一样时记下", () => {
    const [mine, inKit] = [zed({ theme: "A" }), zed({ theme: "B" })];
    expect(merge(undefined, mine, inKit)).toMatchObject({ apps: [inKit], updated: [], conflicts: [{ app: "zed", items: [] }], synced: [] });
    expect(merge(undefined, mine, mine)).toMatchObject({ conflicts: [], synced: [mine] });
    expect(merge(undefined, mine, inKit, { useMine: ["zed"] })).toMatchObject({ apps: [mine], synced: [mine] });
  });

  test("本机的文件读不了：不当成删除", () => {
    const base = zed({ theme: "A" }, [1]);
    expect(merge(base, zed({ theme: "B" }), base, { partial: true }).apps).toEqual([zed({ theme: "B" }, [1])]);
    expect(merge(base, zed({ theme: "B" }), base).apps).toEqual([zed({ theme: "B" })]);
  });

  test("清单里已经删掉的不加回；换了清单时算新增", () => {
    const a = zed({ theme: "A" });
    expect(mergeSettings([], [a], { base: [a], sameKit: true })).toMatchObject({ apps: [], added: [], deleted: [{ key: "zed" }] });
    expect(mergeSettings([], [a], { base: [a], sameKit: true, addBack: () => true }).apps).toEqual([a]);
    expect(mergeSettings([], [a], { base: [a] }).added).toEqual(["Zed 的设置"]);
  });
});

describe("版本：和上次同步时的比较", () => {
  const node = (...versions: string[]) => kit({ runtimes: { node: versions } });
  const merge = (inKit: Manifest, mine: Manifest, prior?: Manifest, base = prior) => mergeManifests(inKit, mine, { base, prior });

  test("本机没有变：不改清单里的，也不降级", () => {
    expect(merge(node("20.12.0"), node("20.11.0"), node("20.11.0"))).toMatchObject({ content: { runtimes: { node: ["20.12.0"] } }, updated: [], added: [] });
    // 别的电脑降级了也不改回去
    expect(merge(node("20.10.0"), node("20.11.0"), node("20.11.0")).updated).toEqual([]);
    expect(merge(node("20.12.0"), node("20.11.0")).updated).toEqual([]);
    const pnpm = (v: string) => kit({ tools: { "npm:pnpm": v } });
    expect(merge(pnpm("9.0.0"), pnpm("9.1.0"), pnpm("9.1.0")).updated).toEqual([]);
    expect(merge(pnpm("9.2.0"), pnpm("9.1.0"), pnpm("9.0.0")).updated).toEqual([]);
    expect(merge(pnpm("9.0.0"), pnpm("9.1.0"), pnpm("9.0.0")).updated).toEqual(["pnpm 9.0.0 → 9.1.0"]);
  });

  test("本机升级到新的大版本：换掉自己存的，放第一位；其他电脑的留在后面", () => {
    const result = merge(node("18.1.0", "20.11.0"), node("22.11.0"), node("20.11.0"), node("18.1.0", "20.11.0"));
    expect(result).toMatchObject({ content: { runtimes: { node: ["22.11.0", "18.1.0"] } }, updated: ["node 20.11.0 → 22.11.0"], added: [], kept: 1 });
    // 清单里已经有 22：只去掉 20，较新的 22 不降级
    expect(merge(node("20.11.0", "22.12.0"), node("22.11.0"), node("20.11.0")).content.runtimes.node).toEqual(["22.12.0"]);
    // 没有本机存过的记录：并存，默认版本不变
    expect(merge(node("20.11.0"), node("22.11.0")).content.runtimes.node).toEqual(["20.11.0", "22.11.0"]);
    // 同一个大版本里被别的电脑更新过：它还在用，不去掉
    expect(merge(node("20.12.0"), node("22.11.0"), node("20.11.0")).content.runtimes.node).toEqual(["20.12.0", "22.11.0"]);
  });

  test("其他电脑换成 22，本机还是 20：不加回，写明是换了版本；要加回时放后面", () => {
    const [inKit, mine] = [node("22.11.0"), node("20.11.0")];
    expect(merge(inKit, mine, mine)).toMatchObject({ content: { runtimes: { node: ["22.11.0"] } }, deleted: [{ kind: "runtimes", key: "node", name: "node 20.11.0", replaced: true }] });
    expect(mergeManifests(inKit, mine, { base: mine, addBack: () => true }).content.runtimes.node).toEqual(["22.11.0", "20.11.0"]);
  });
});

test("其他电脑删掉的软件不加回；换过安装 ID 的不改回去", () => {
  const app = (winget: string) => kit({ packages: { editor: { winget } } });
  expect(mergeManifests(kit({}), app("A.A"), { base: app("a.a") })).toMatchObject({ added: [], deleted: [{ kind: "packages", key: "editor" }] });
  expect(mergeManifests(app("A.New"), app("A.Old"), { base: app("A.Old") })).toMatchObject({ content: { packages: app("A.New").packages }, updated: [] });
  expect(mergeManifests(app("A.Old"), app("A.New"), { base: app("A.Old") }).content.packages).toEqual(app("A.New").packages);
});

test("ownershipOf：分清卸载了、取消勾选、其他电脑存的", () => {
  const old = kit({ packages: { a: { winget: "A.A" }, b: { winget: "B.B" }, c: { winget: "C.C" } }, runtimes: { node: ["18.1.0", "20.12.0"], go: ["1.22.0"] } });
  const prior = kit({ packages: { a2: { winget: "a.a" }, b: { winget: "B.B" } }, runtimes: { node: ["20.11.0"], go: ["1.22.0"] } });
  const present = kit({ packages: { b: { winget: "B.B" }, c: { winget: "C.C" } }, runtimes: { node: ["20.11.0"] } });
  const of = (kind: "packages" | "runtimes", key: string, mine = kit({}), p: Manifest | undefined = prior) => ownershipOf({ kind, key, name: "" }, old, { prior: p, present, mine });
  expect(["a", "b", "c"].map((key) => of("packages", key))).toEqual(["gone", "dropped", "other"]);
  expect(["node@18.1.0", "node@20.12.0", "go@1.22.0"].map((key) => of("runtimes", key))).toEqual(["other", "dropped", "gone"]);
  // 换到别的大版本不算取消勾选
  expect(of("runtimes", "node@20.12.0", kit({ runtimes: { node: ["22.1.0"] } }))).toBe("other");
  expect(ownershipOf({ kind: "packages", key: "b", name: "" }, old, { present, mine: kit({}) })).toBe("other");
});
