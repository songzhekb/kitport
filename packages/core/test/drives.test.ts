import { expect, test } from "bun:test";
import { checkDrive, LIST_DRIVES_PS, listDrives, parseInstallDir } from "../src/drives.ts";
import { createFakeSys } from "../src/fake-sys.ts";
import { createRealSys } from "../src/sys.ts";

const machine = (stdout: string, exitCode = 0) => createFakeSys({ env: { SystemDrive: "C:" }, commands: () => ({ exitCode, stdout, stderr: "" }) });

test("listDrives：认出系统盘；读不出来时为空；macOS 不查", async () => {
  expect(await listDrives(machine("C: 100\r\nD: 200\r\n"))).toEqual([{ name: "C:", freeBytes: 100, system: true }, { name: "D:", freeBytes: 200, system: false }]);
  expect(await listDrives(machine("出错", 1))).toEqual([]);
  expect(await listDrives(createFakeSys({ platform: "macos" }))).toEqual([]);
});

test.skipIf(process.platform !== "win32")("真实的 Windows：至少列出系统盘", async () => {
  const sys = createRealSys();
  expect((await sys.exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", LIST_DRIVES_PS], { timeoutMs: 30000 })).stderr).toBe("");
  expect((await listDrives(sys)).some((d) => d.system)).toBe(true);
}, 40000);

test("parseInstallDir：盘符、文件夹的各种写法", () => {
  const sys = createFakeSys({ env: { SystemDrive: "C:" } });
  for (const [text, dir] of [["d", "D:"], ["D:", "D:"], ["d:\\", "D:"], ["c", "C:"], ["C:\\", "C:"], ["D:\\x\\..", "D:"], ["d:/Tools/", "D:\\Tools"], ["C:\\Tools", "C:\\Tools"], ["D:\\软件", "D:\\软件"]] as const) {
    expect(parseInstallDir(text, sys)).toEqual({ dir });
  }
});

test("parseInstallDir：不能用的位置说明原因", () => {
  const sys = createFakeSys({ env: { SystemDrive: "C:", SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", ProgramData: "C:\\ProgramData", OneDrive: "C:\\Users\\demo\\OneDrive" } });
  for (const text of ["", "Tools", "..\\Tools", "\\\\server\\share", "D:Tools"]) expect(parseInstallDir(text, sys)).toEqual({ error: "请写完整的位置，如 D:\\Tools" });
  for (const text of ["D:\\My Tools", "D:\\a;b", "D:\\%TEMP%", "D:\\a.", "D:\\a?"]) expect(parseInstallDir(text, sys)).toEqual({ error: "文件夹名里不能有空格和特殊符号" });
  for (const text of ["c:\\windows", "C:\\Windows\\x", "C:\\Tools\\..\\ProgramData\\x"]) expect(parseInstallDir(text, sys)).toEqual({ error: "不能放在系统文件夹里" });
  expect(parseInstallDir("C:\\Users\\demo\\OneDrive\\x", sys)).toEqual({ error: "不能放在 OneDrive 里，会一直上传" });
  // 只是名字开头相同
  expect(parseInstallDir("C:\\Windows2", sys)).toEqual({ dir: "C:\\Windows2" });
});

test("checkDrive：盘不在、不是内置硬盘时说明", async () => {
  const sys = createFakeSys({ files: { "D:\\": "", "E:\\": "" } });
  const drives = [{ name: "D:", freeBytes: 1, system: false }];
  expect(await checkDrive("D:\\Tools", drives, sys)).toBeUndefined();
  expect(await checkDrive("E:\\Tools", drives, sys)).toContain("不是电脑内置的硬盘");
  expect(await checkDrive("F:", drives, sys)).toBe("找不到 F: 盘");
  expect(await checkDrive("E:", [], sys)).toBeUndefined();
});
