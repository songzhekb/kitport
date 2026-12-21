// 清单样例测试：每个 fixtures/manifest/<样例>/ 目录里
//   input.yaml     入口清单（可以 extends 同目录的其他文件）
//   expected.json  期望结果：{ "resolved": … } 或 { "errors": [ … ] }
// 样例与实现语言无关，以后换成 Go 也用同一批样例验证行为一致。
// 更新期望结果：UPDATE_FIXTURES=1 bun test
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, posix } from "node:path";
import { loadManifest, type ManifestReader } from "../src/index.ts";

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
      if (process.env.UPDATE_FIXTURES || !existsSync(expectedFile)) {
        writeFileSync(expectedFile, JSON.stringify(actual, null, 2) + "\n");
      }
      expect(actual).toEqual(JSON.parse(readFileSync(expectedFile, "utf8")));
    });
  }
});
