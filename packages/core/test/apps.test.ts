import { describe, expect, test } from "bun:test";
import rawApps from "../../../catalog/apps.yaml";
import { categoryOf, findApp, packageKeyFor, sameAppIds } from "../src/apps.ts";
import { classifyBrew, classifyWindows } from "../src/filters.ts";
import { parseManifest } from "../src/manifest.ts";

type Entry = { name: string; winget?: string[]; brew?: string; cask?: string };
const { schema_version, ...groups } = rawApps as { schema_version: number } & Record<string, Record<string, Entry>>;
const entries = Object.values(groups).flatMap((g) => Object.entries(g));

const duplicates = (list: string[]) => list.filter((x, i) => list.indexOf(x) !== i);
/** 用清单的校验规则检查 */
const manifestErrors = (key: string, spec: object) =>
  parseManifest(JSON.stringify({ schema_version: 1, packages: { [key]: spec } }), "test").errors.map((e) => e.message);

describe("findApp", () => {
  test("用任意一个系统的 ID 都能查到，不区分大小写", () => {
    const git = { key: "git", name: "Git", category: "dev", winget: "Git.Git", brew: "git" } as const;
    expect(findApp("winget", "git.GIT")).toEqual(git);
    expect(findApp("brew", "Git")).toEqual(git);
    expect(findApp("cask", "obsidian")?.winget).toBe("Obsidian.Obsidian");
  });

  test("微软商店 ID 对应到同一个软件", () => {
    expect(findApp("msstore", "9p1wxpkb68kx")).toEqual(findApp("winget", "liule.Snipaste"));
    expect(findApp("msstore", "9P1WXPKB68KX")?.key).toBe("snipaste");
  });

  test("通配写法能匹配，但不会当成安装用的 ID", () => {
    const pg = findApp("winget", "PostgreSQL.PostgreSQL.17");
    expect(pg?.key).toBe("postgresql");
    expect(pg?.winget).toBeUndefined();
    expect(findApp("winget", "PostgreSQL.pgAdmin")?.key).toBe("pgadmin");
  });

  test("brew 和 cask 不混用，没收录的查不到", () => {
    expect(findApp("cask", "git")).toBeUndefined();
    expect(findApp("winget", "Git.Git.Extra")).toBeUndefined();
    expect(findApp("winget", "")).toBeUndefined();
  });
});

test.each([
  ["winget", "Microsoft.VisualStudioCode", "dev"],
  ["winget", "7zip.7zip", "utility"],
  ["cask", "slack", "other"],
  ["winget", "Example.Unknown", "other"],
] as const)("categoryOf %s %s → %s", (source, id, want) => {
  expect(categoryOf(source, id)).toBe(want);
});

describe("packageKeyFor", () => {
  test.each([
    // 收录的用数据里的 key
    ["winget", "Microsoft.VisualStudioCode", undefined, "vscode"],
    ["msstore", "9P1WXPKB68KX", "随便什么名称", "snipaste"],
    // 没收录的从 ID 生成
    ["winget", "Example.Some_App++", "名称不用", "example-some-app"],
    ["brew", "openssl@3", undefined, "openssl-3"],
    // 商店 ID 用名称生成；名称没有可用字符时用 ID
    ["msstore", "9ABCDEFGHIJK", "My App: Notes & Tasks", "my-app-notes-tasks"],
    ["msstore", "9ABCDEFGHIJK", "記事本", "9abcdefghijk"],
    ["msstore", "9ABCDEFGHIJK", undefined, "9abcdefghijk"],
  ] as const)("%s %s %s → %s", (source, id, name, want) => {
    const key = packageKeyFor(source, id, name);
    expect(key).toBe(want);
    expect(manifestErrors(key, { winget: "A.B" })).toEqual([]);
  });
});

describe("apps.yaml 数据", () => {
  test("版本和分类正确", () => {
    expect(schema_version).toBe(1);
    expect(Object.keys(groups)).toEqual(["dev", "utility", "other"]);
  });

  test("每条都能写进清单：key 合法、至少一种安装方式、brew 和 cask 不同时有", () => {
    for (const [key, { name, winget, brew, cask }] of entries) {
      expect(name, key).toBeTruthy();
      expect(manifestErrors(key, { ...(winget && { winget: winget[0] }), ...(brew && { brew }), ...(cask && { cask }) }), key).toEqual([]);
    }
  });

  test("key 和各来源的 ID 都不重复", () => {
    expect(duplicates(entries.map(([key]) => key))).toEqual([]);
    expect(duplicates(entries.flatMap(([, e]) => (e.winget ?? []).map((id) => id.toLowerCase())))).toEqual([]);
    expect(duplicates(entries.flatMap(([, e]) => e.brew ?? []))).toEqual([]);
    expect(duplicates(entries.flatMap(([, e]) => e.cask ?? []))).toEqual([]);
  });

  test("* 只写在末尾", () => {
    for (const id of entries.flatMap(([, e]) => e.winget ?? [])) expect(id.slice(0, -1)).not.toContain("*");
  });

  test("不收录会被隐藏或算作运行环境的软件", () => {
    for (const [, { winget = [], brew, cask }] of entries) {
      for (const wingetId of winget) expect(classifyWindows({ wingetId }), wingetId).not.toMatch(/hide|runtime/);
      if (brew) expect(classifyBrew("brew", brew), brew).not.toMatch(/hide|runtime/);
      if (cask) expect(classifyBrew("cask", cask), cask).not.toMatch(/hide|runtime/);
    }
  });
});

test("sameAppIds：同一个软件的不同 ID 可以互相代替；社区版和专业版这类不同的版本不行，只认另一个来源的", () => {
  expect(sameAppIds("google.chrome.exe")).toEqual(["google.chrome"]);
  expect(sameAppIds("Mozilla.Firefox")).toContain("mozilla.firefox.zh-cn");
  expect(sameAppIds("JetBrains.PyCharm.Community")).toEqual([]);
  expect(sameAppIds("Microsoft.VisualStudio.2022.Community")).toEqual(["xpdcfjdklzjlp8"]);
  expect(sameAppIds("Example.Unknown")).toEqual([]);
});
