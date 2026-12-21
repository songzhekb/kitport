// 清单样例测试：每个 fixtures/manifest/<样例>/ 目录里
//   input.yaml     入口清单（可以 extends 同目录的其他文件）
//   expected.json  期望结果：{ "resolved": … } 或 { "errors": [ … ] }
// 样例与实现语言无关，以后换成 Go 也用同一批样例验证行为一致。
// 更新期望结果：UPDATE_FIXTURES=1 bun test
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, posix } from "node:path";
import { formatError, loadManifest, parseManifest, type ManifestReader } from "../src/index.ts";

const ROOT = join(import.meta.dir, "fixtures", "manifest");

function readerFor(dir: string): ManifestReader {
  return async (ref, from) => {
    if (!ref.startsWith("./") && !ref.startsWith("../") && from !== undefined)
      throw new Error("测试只支持相对路径");
    const source = posix.normalize(from ? posix.join(posix.dirname(from), ref) : ref);
    const file = join(dir, source);
    if (!existsSync(file)) throw new Error("文件不存在");
    return { text: readFileSync(file, "utf8"), source };
  };
}

describe("清单样例", () => {
  for (const name of readdirSync(ROOT).sort()) {
    test(name, async () => {
      const dir = join(ROOT, name);
      const result = await loadManifest("input.yaml", readerFor(dir));
      const actual = result.errors.length ? { errors: result.errors } : { resolved: result.resolved };
      const expectedFile = join(dir, "expected.json");
      if (process.env.UPDATE_FIXTURES) {
        writeFileSync(expectedFile, JSON.stringify(actual, null, 2) + "\n");
      } else if (!existsSync(expectedFile)) {
        throw new Error(`缺少期望结果文件：${expectedFile}（运行 UPDATE_FIXTURES=1 bun test 生成）`);
      }
      expect(actual).toEqual(JSON.parse(readFileSync(expectedFile, "utf8")));
    });
  }
});

describe("extends 远程引用（github:）", () => {
  test("支持 github:<owner>/<repo> 与带子路径写法", async () => {
    const files: Record<string, string> = {
      "my.kit.yaml": `schema_version: 1\nextends: github:acme/team-env/profiles/base.kit.yaml\npackages:\n  obsidian: { winget: Obsidian.Obsidian }\n`,
      "github:acme/team-env/profiles/base.kit.yaml": `schema_version: 1\nextends: github:acme/org-base\npackages:\n  git: { winget: Git.Git, brew: git }\n`,
      "github:acme/org-base": `schema_version: 1\nruntimes:\n  node: "22.11.0"\n`,
    };
    const reader: ManifestReader = async (ref) => {
      const text = files[ref];
      if (text === undefined) throw new Error("文件不存在");
      return { text, source: ref };
    };
    const result = await loadManifest("my.kit.yaml", reader);
    expect(result.errors).toEqual([]);
    expect(result.resolved).toEqual({
      sources: ["github:acme/org-base", "github:acme/team-env/profiles/base.kit.yaml", "my.kit.yaml"],
      packages: {
        git: { winget: "Git.Git", brew: "git", from: "github:acme/team-env/profiles/base.kit.yaml" },
        obsidian: { winget: "Obsidian.Obsidian", from: "my.kit.yaml" },
      },
      runtimes: {
        node: { versions: ["22.11.0"], from: "github:acme/org-base" },
      },
      tools: {},
    });
  });
});

describe("formatError", () => {
  test("带行列号和字段路径", () => {
    expect(
      formatError({
        source: "team.kit.yaml",
        line: 5,
        column: 10,
        path: "packages.zed.wingt",
        message: "不认识的字段「wingt」（是不是「winget」？）",
      }),
    ).toBe("team.kit.yaml:5:10  packages.zed.wingt：不认识的字段「wingt」（是不是「winget」？）");
  });

  test("无字段路径时省略冒号", () => {
    expect(
      formatError({
        source: "input.yaml",
        line: 4,
        column: 1,
        path: "",
        message: "字段重复出现",
      }),
    ).toBe("input.yaml:4:1  字段重复出现");
  });

  test("无法定位行号时只显示来源名", () => {
    expect(
      formatError({
        source: "input.yaml",
        line: 0,
        column: 0,
        path: "",
        message: "读取「input.yaml」失败：文件不存在",
      }),
    ).toBe("input.yaml  读取「input.yaml」失败：文件不存在");
  });
});

describe("packages 非法值不触发二次报错", () => {
  test("packages.<id> 为标量或字段类型错误时只报一条对应错误", () => {
    const res1 = parseManifest('schema_version: 1\npackages:\n  zed: "ZedIndustries.Zed"\n', "input.yaml");
    expect(res1.errors).toHaveLength(1);
    expect(res1.errors[0]?.path).toBe("packages.zed");

    const res2 = parseManifest("schema_version: 1\npackages:\n  zed: { winget: 123 }\n", "input.yaml");
    expect(res2.errors).toHaveLength(1);
    expect(res2.errors[0]?.path).toBe("packages.zed.winget");
  });
});

describe("版本不能用别名", () => {
  test("lts、stable、prefix: 报错；具体版本号、前缀、发行版前缀和 latest 可以", () => {
    for (const bad of ["lts", "stable", "prefix:22", "lts/iron"]) {
      const res = parseManifest(`schema_version: 1\nruntimes:\n  node: "${bad}"\n`, "input.yaml");
      expect(res.errors.length).toBe(1);
      expect(res.errors[0]!.message).toContain(`版本「${bad}」不是具体的版本号`);
    }
    const tool = parseManifest('schema_version: 1\ntools:\n  "npm:pnpm": "lts"\n', "input.yaml");
    expect(tool.errors.length).toBe(1);
    const ok = parseManifest(
      'schema_version: 1\nruntimes:\n  node: "22"\n  java: ["zulu-21", "temurin-17.0.5", "graalvm-community-21"]\n  python: "3.12.7"\n  go: "latest"\ntools:\n  "npm:pnpm": "9.15.0"\n',
      "input.yaml",
    );
    expect(ok.errors).toEqual([]);
  });
});
