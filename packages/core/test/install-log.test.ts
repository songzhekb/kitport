import { describe, expect, test } from "bun:test";
import { createFakeSys } from "../src/fake-sys.ts";
import { saveInstallLog, type InstallLog } from "../src/install-log.ts";

const DIR = "C:/Users/test/.kitport/logs";

// 文件名用本地时间，这里也按本地时间构造，测试结果不受时区影响
const LOG: InstallLog = {
  version: "0.1.0",
  startedAt: new Date(2026, 11, 22, 9, 30, 5).toISOString(),
  totalMs: 136000,
  items: [
    { name: "Snipaste", kind: "package", ok: true, totalMs: 90000, waitMs: 60000 },
    { name: "node", kind: "runtime", ok: false, totalMs: 46000 },
  ],
};

describe("saveInstallLog", () => {
  test("写入内容并返回路径", async () => {
    const sys = createFakeSys();
    expect(await saveInstallLog(sys, LOG)).toBe("C:\\Users\\test\\.kitport\\logs\\install-20261222-093005.json");
    expect(JSON.parse(sys.files.get(`${DIR}/install-20261222-093005.json`)!)).toEqual(LOG);
  });

  test("只保留最近 10 份，不动其他文件", async () => {
    const old = Array.from({ length: 11 }, (_, i) => `install-202612${String(i + 1).padStart(2, "0")}-080000.json`);
    const others = ["install-20200101-080000.json.bak", "install-notes.json", "my-install-20200101-080000.json", "a.txt"];
    const sys = createFakeSys({ files: Object.fromEntries([...old, ...others].map((n) => [`${DIR}/${n}`, "x"])) });
    // 真实系统的 readDir 不保证顺序
    const readDir = sys.readDir;
    sys.readDir = async (path) => (await readDir(path)).reverse();
    await saveInstallLog(sys, LOG);
    const expected = [...old.slice(2), "install-20261222-093005.json", ...others].sort();
    expect((await readDir(DIR)).sort()).toEqual(expected);
  });

  test("写入失败时返回 undefined", async () => {
    const sys = createFakeSys();
    sys.writeFile = async () => {
      throw new Error("EACCES");
    };
    expect(await saveInstallLog(sys, LOG)).toBeUndefined();
  });

  test("清理失败不影响结果", async () => {
    const sys = createFakeSys();
    sys.readDir = async () => {
      throw new Error("EPERM");
    };
    expect(await saveInstallLog(sys, LOG)).toBeDefined();
  });
});
