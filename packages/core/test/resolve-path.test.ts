import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { resolvePath, shortSource } from "../src/common.ts";

test("resolvePath：Windows 的绝对路径在任何系统上都认得出；相对路径按所在的文件夹", () => {
  expect(resolvePath("D:\\下载\\kitport.json", "/home/ci")).toBe("D:\\下载\\kitport.json");
  expect(resolvePath("d:/a/../kit.json")).toBe("d:\\kit.json");
  expect(resolvePath("\\\\server\\share\\kit.json")).toBe("\\\\server\\share\\kit.json");
  expect(resolvePath("base.yaml", "D:\\kits\\")).toBe("D:\\kits\\base.yaml");
  expect(resolvePath("a.yaml")).toBe(resolve("a.yaml"));
  expect([shortSource("D:\\x\\a.yaml"), shortSource("/x/a.yaml"), shortSource("a.yaml")]).toEqual(["a.yaml", "a.yaml", "a.yaml"]);
});
