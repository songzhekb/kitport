import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyHttpError,
  createFakeSys,
  createRealSys,
  detectPlatform,
  parseRegQueryOutput,
} from "../src/index.ts";
import { REMOVE_USER_ENV_PS } from "../src/sys.ts";

describe("detectPlatform", () => {
  test("映射 Node/Bun 平台名", () => {
    expect(detectPlatform("win32")).toBe("windows");
    expect(detectPlatform("darwin")).toBe("macos");
    expect(detectPlatform("linux")).toBe("linux");
  });
});

describe("parseRegQueryOutput", () => {
  test("解析 REG_DWORD 十六进制与 REG_SZ", () => {
    const out = [
      "",
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
      "    ProxyEnable    REG_DWORD    0x1",
      "    ProxyServer    REG_SZ       http://127.0.0.1:7890",
      "",
    ].join("\r\n");

    expect(parseRegQueryOutput(out, "ProxyEnable")).toBe(1);
    expect(parseRegQueryOutput(out, "proxyenable")).toBe(1);
    expect(parseRegQueryOutput(out, "ProxyServer")).toBe("http://127.0.0.1:7890");
    expect(parseRegQueryOutput(out, "NotExists")).toBeUndefined();
  });

  test("解析含空格的 REG_SZ 值", () => {
    const out = "    DisplayName    REG_SZ    Microsoft Visual C++ 2022 X64 Runtime\r\n";
    expect(parseRegQueryOutput(out, "DisplayName")).toBe("Microsoft Visual C++ 2022 X64 Runtime");
  });

  test("值名含空格（如 Shell Folders 下的 Local AppData）", () => {
    const out = [
      "",
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders",
      "    Local AppData    REG_SZ    C:\\Users\\test\\AppData\\Local",
      "    Desktop    REG_SZ    C:\\Users\\test\\Desktop",
      "",
    ].join("\r\n");
    expect(parseRegQueryOutput(out, "Local AppData")).toBe("C:\\Users\\test\\AppData\\Local");
    expect(parseRegQueryOutput(out, "local appdata")).toBe("C:\\Users\\test\\AppData\\Local");
    expect(parseRegQueryOutput(out, "Desktop")).toBe("C:\\Users\\test\\Desktop");
    expect(parseRegQueryOutput(out, "AppData")).toBeUndefined();
  });

  test("空值返回空字符串", () => {
    expect(parseRegQueryOutput("    Empty    REG_SZ    \r\n", "Empty")).toBe("");
  });
});

describe("classifyHttpError", () => {
  test("区分 timeout、tls 与普通 network 错误", () => {
    const timeoutErr = new Error("The operation timed out.");
    timeoutErr.name = "TimeoutError";
    expect(classifyHttpError(timeoutErr).kind).toBe("timeout");

    const etimedout = Object.assign(new Error("connect failed"), { code: "ETIMEDOUT" });
    expect(classifyHttpError(etimedout).kind).toBe("timeout");

    // 实测 Bun 1.5.0 遇到自签名证书时抛出 TypeError + code=DEPTH_ZERO_SELF_SIGNED_CERT
    const bunTlsErr = Object.assign(new TypeError("self signed certificate"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    expect(classifyHttpError(bunTlsErr)).toEqual({
      kind: "tls",
      message: "self signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT)",
    });

    const nestedTlsErr = new Error("fetch failed");
    (nestedTlsErr as Error & { cause?: unknown }).cause = Object.assign(new Error("bad cert"), {
      code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    });
    expect(classifyHttpError(nestedTlsErr).kind).toBe("tls");

    expect(classifyHttpError(new Error("unable to verify the first certificate")).kind).toBe("tls");
    expect(classifyHttpError(new Error("Failed to connect to github.com")).kind).toBe("network");
  });
});

describe("createFakeSys", () => {
  test("环境变量在 Windows 下不区分大小写，macOS 下区分", () => {
    const win = createFakeSys({ platform: "windows", env: { HTTPS_PROXY: "http://127.0.0.1:7890" } });
    expect(win.env("https_proxy")).toBe("http://127.0.0.1:7890");
    expect(win.env("HTTPS_PROXY")).toBe("http://127.0.0.1:7890");

    const mac = createFakeSys({ platform: "macos", env: { HTTPS_PROXY: "http://127.0.0.1:7890" } });
    expect(mac.env("HTTPS_PROXY")).toBe("http://127.0.0.1:7890");
    expect(mac.env("https_proxy")).toBeUndefined();
  });

  test("内存文件读写、存在检查与目录列举", async () => {
    const sys = createFakeSys({
      files: {
        "C:\\Users\\test\\kit\\a.yaml": "schema_version: 1\n",
        "C:\\Users\\test\\kit\\sub\\b.yaml": "schema_version: 1\n",
      },
    });

    expect(await sys.exists("C:/Users/test/kit/a.yaml")).toBe(true);
    expect(await sys.exists("C:\\Users\\test\\kit")).toBe(true);
    expect(await sys.exists("C:\\Users\\test\\nope.yaml")).toBe(false);
    expect(await sys.readFile("C:/Users/test/kit/a.yaml")).toBe("schema_version: 1\n");
    expect(await sys.readDir("C:\\Users\\test\\kit")).toEqual(["a.yaml", "sub"]);

    await sys.writeFile("C:\\Users\\test\\kit\\c.yaml", "hello");
    expect(await sys.readFile("C:/Users/test/kit/c.yaml")).toBe("hello");
  });

  test("命令模拟与调用记录", async () => {
    const sys = createFakeSys({
      commands: {
        "node -v": { stdout: "v22.11.0\n" },
        "mise --version": { exitCode: 0, stdout: "2026.12.0\n" },
      },
    });

    const nodeRes = await sys.exec("node", ["-v"]);
    expect(nodeRes).toEqual({ exitCode: 0, stdout: "v22.11.0\n", stderr: "", timedOut: undefined, notFound: undefined });

    const missing = await sys.exec("not-a-tool", ["--version"]);
    expect(missing.notFound).toBe(true);
    expect(missing.exitCode).toBe(-1);

    expect(sys.execCalls.map((c) => [c.command, c.args])).toEqual([
      ["node", ["-v"]],
      ["not-a-tool", ["--version"]],
    ]);
  });

  test("注册表仅在 Windows 生效且键名不区分大小写", async () => {
    const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    const win = createFakeSys({
      platform: "windows",
      registry: { [`${key}\\ProxyEnable`]: 1, [`${key}\\ProxyServer`]: "127.0.0.1:7890" },
    });
    expect(await win.readRegistryValue(key, "proxyenable")).toBe(1);
    expect(await win.readRegistryValue(key, "ProxyServer")).toBe("127.0.0.1:7890");
    expect(await win.readRegistryValue(key, "Missing")).toBeUndefined();

    const mac = createFakeSys({
      platform: "macos",
      registry: { [`${key}\\ProxyEnable`]: 1 },
    });
    expect(await mac.readRegistryValue(key, "ProxyEnable")).toBeUndefined();
  });

  test("HTTP 模拟与调用记录", async () => {
    const sys = createFakeSys({
      http: {
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://github.com": { ok: false, error: "timed out", errorKind: "timeout" },
      },
    });

    const ok = await sys.httpRequest("https://api.github.com", { method: "HEAD", timeoutMs: 5000, proxy: "http://127.0.0.1:7890" });
    expect(ok).toEqual({ ok: true, status: 200, body: "" });

    const fail = await sys.httpRequest("https://github.com", { method: "HEAD" });
    expect(fail).toEqual({ ok: false, error: "timed out", errorKind: "timeout" });

    expect(sys.httpCalls[0]?.options.proxy).toBe("http://127.0.0.1:7890");
  });
});

describe("createRealSys", () => {
  test("在临时目录读写文件与列目录", async () => {
    const sys = createRealSys();
    const dir = await mkdtemp(join(tmpdir(), "kitport-sys-"));
    try {
      const nested = join(dir, "a", "b.txt");
      expect(await sys.exists(nested)).toBe(false);
      await sys.writeFile(nested, "kitport");
      expect(await sys.exists(nested)).toBe(true);
      expect(await sys.readFile(nested)).toBe("kitport");
      expect(await sys.readDir(join(dir, "a"))).toEqual(["b.txt"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("renameFile：目标文件夹不存在时先建好，已有的文件换掉", async () => {
    const sys = createRealSys();
    const dir = await mkdtemp(join(tmpdir(), "kitport-sys-"));
    try {
      const [from, to] = [join(dir, "a.exe"), join(dir, "WinGet", "Git.Git.1.0", "abc")];
      for (const text of ["旧", "新"]) {
        await sys.writeFile(from, text);
        await sys.renameFile(from, to);
        expect([await sys.readFile(to), await sys.exists(from)]).toEqual([text, false]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("不存在的命令返回 notFound 而不抛异常", async () => {
    const sys = createRealSys();
    const res = await sys.exec("kitport-definitely-not-installed-cmd-xyz");
    expect(res.notFound).toBe(true);
    expect(res.exitCode).toBe(-1);
  });

  test("execInteractive 返回退出码，命令不存在时为 -1", async () => {
    const sys = createRealSys();
    expect(await sys.execInteractive(process.execPath, ["-e", "process.exit(7)"])).toBe(7);
    expect(await sys.execInteractive("kitport-definitely-not-installed-cmd-xyz")).toBe(-1);
  });

  test("命令执行超时返回 timedOut", async () => {
    const sys = createRealSys();
    const res = await sys.exec(process.execPath, ["-e", "await Bun.sleep(2000)"], { timeoutMs: 80 });
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(-1);
  });

  test("超时时连同子进程一起结束，并按时返回", async () => {
    const sys = createRealSys();
    // shell 启动的子进程（ping / sleep）继承输出管道：只结束 shell 的话，管道要等子进程自己退出才关闭
    const [cmd, args] =
      process.platform === "win32"
        ? ["cmd", ["/c", "echo started & ping -n 8 127.0.0.1 >nul"]]
        : ["sh", ["-c", "echo started; sleep 8"]];
    const start = performance.now();
    const res = await sys.exec(cmd, args, { timeoutMs: 500 });
    const elapsed = performance.now() - start;
    expect(res.timedOut).toBe(true);
    expect(res.stdout).toContain("started");
    expect(elapsed).toBeLessThan(3000);
  });

  test("进程运行中修改 PATH 后，exec 能找到新目录里的命令（刚装好的 mise）", async () => {
    const sys = createRealSys();
    const dir = await mkdtemp(join(tmpdir(), "kitport-path-"));
    const win = process.platform === "win32";
    const key = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
    const before = process.env[key];
    try {
      const file = join(dir, win ? "kitport-fresh-cmd.cmd" : "kitport-fresh-cmd");
      await writeFile(file, win ? "@echo fresh\r\n" : "#!/bin/sh\necho fresh\n");
      await chmod(file, 0o755);
      expect((await sys.exec("kitport-fresh-cmd")).notFound).toBe(true);
      process.env[key] = `${before}${win ? ";" : ":"}${dir}`;
      const res = await sys.exec("kitport-fresh-cmd", [], { timeoutMs: 10000 });
      expect({ exitCode: res.exitCode, stdout: res.stdout.trim() }).toEqual({ exitCode: 0, stdout: "fresh" });
    } finally {
      process.env[key] = before;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("命令已退出、它启动的程序还占着输出管道时，不会一直等", async () => {
    const sys = createRealSys();
    const [cmd, args] =
      process.platform === "win32"
        ? ["cmd", ["/c", "start /b ping -n 7 127.0.0.1 & echo done"]]
        : ["sh", ["-c", "sleep 6 & echo done"]];
    const start = performance.now();
    const res = await sys.exec(cmd, args, { timeoutMs: 20000 });
    expect(res.timedOut).toBeUndefined();
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("done");
    expect(performance.now() - start).toBeLessThan(4500);
  });

  test.if(process.platform === "win32")("读取含空格的注册表值名", async () => {
    const sys = createRealSys();
    const value = await sys.readRegistryValue(
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders",
      "Local AppData",
    );
    expect(typeof value).toBe("string");
    expect(String(value).toLowerCase()).toContain("appdata");
  });
});

describe("exec 的实时输出", () => {
  const sys = createRealSys();
  test("普通方式和伪终端方式都能边运行边收到输出，退出码正确", async () => {
    for (const pty of [false, true]) {
      const chunks: string[] = [];
      const res = await sys.exec(process.execPath, ["-e", 'console.log("第一行"); setTimeout(() => { console.log("第二行"); process.exit(3); }, 400)'], {
        pty,
        onOutput: (c) => chunks.push(c),
      });
      expect(res.exitCode).toBe(3);
      expect(res.stdout).toContain("第一行");
      expect(res.stdout).toContain("第二行");
      expect(chunks.length).toBeGreaterThanOrEqual(2);
    }
  });

  test("伪终端方式：超时和找不到命令的结果与普通方式一致", async () => {
    const slow = await sys.exec(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { pty: true, timeoutMs: 700 });
    expect(slow.timedOut).toBe(true);
    expect((await sys.exec("no-such-command-kitport", [], { pty: true })).notFound).toBe(true);
  });
});

describe("setEnv / removeUserEnv", () => {
  test("setEnv 只改当前进程，env() 和启动的程序都能看到；undefined 为删除", async () => {
    const sys = createRealSys();
    const print = async () => (await sys.exec(process.execPath, ["-e", 'console.log(process.env.KITPORT_TEST_SETENV ?? "空")'])).stdout.trim();
    try {
      sys.setEnv("KITPORT_TEST_SETENV", "D:\\开发");
      expect(sys.env("KITPORT_TEST_SETENV")).toBe("D:\\开发");
      expect(await print()).toBe("D:\\开发");
      // Windows 上大小写不同也是同一个变量
      if (process.platform === "win32") sys.setEnv("kitport_test_setenv", undefined);
      else sys.setEnv("KITPORT_TEST_SETENV", undefined);
      expect(sys.env("KITPORT_TEST_SETENV")).toBeUndefined();
      expect(await print()).toBe("空");
    } finally {
      delete process.env.KITPORT_TEST_SETENV;
    }
  });

  test("FakeSys：setEnv 在 Windows 上不区分大小写；removeUserEnv 有记录，变量不存在时不报错", async () => {
    const sys = createFakeSys({ env: { Mise_Data_Dir: "C:\\a" }, registry: { "HKCU\\Environment\\MISE_DATA_DIR": "C:\\a" } });
    sys.setEnv("MISE_DATA_DIR", "D:\\b");
    expect(sys.env("mise_data_dir")).toBe("D:\\b");
    sys.setEnv("mise_data_dir", undefined);
    expect(sys.env("MISE_DATA_DIR")).toBeUndefined();
    await sys.removeUserEnv("MISE_DATA_DIR");
    await sys.removeUserEnv("MISE_DATA_DIR");
    expect(await sys.readUserEnv("MISE_DATA_DIR")).toEqual({ value: "", kind: undefined });
    expect(sys.userEnvRemovals).toEqual(["MISE_DATA_DIR", "MISE_DATA_DIR"]);
  });

  // 只对临时键运行，不碰真实的 HKCU\Environment
  test.if(process.platform === "win32")("删除脚本：只删指定的变量；变量或键不存在时不报错", async () => {
    const sys = createRealSys();
    const subkey = `Software\\kitport-test-${process.pid}-${Date.now()}`;
    const key = `HKCU\\${subkey}`;
    const remove = async () =>
      (await sys.exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", REMOVE_USER_ENV_PS], {
        env: { KITPORT_REG_SUBKEY: subkey, KITPORT_ENV_NAME: "MISE_DATA_DIR" },
        timeoutMs: 15000,
      })).exitCode;
    try {
      expect(await remove()).toBe(0);
      for (const name of ["MISE_DATA_DIR", "Other"]) await sys.exec("reg", ["add", key, "/v", name, "/d", "D:\\x", "/f"]);
      expect(await sys.readRegistryValue(key, "MISE_DATA_DIR")).toBe("D:\\x");
      expect(await remove()).toBe(0);
      expect(await sys.readRegistryValue(key, "MISE_DATA_DIR")).toBeUndefined();
      expect(await sys.readRegistryValue(key, "Other")).toBe("D:\\x");
      expect(await remove()).toBe(0);
    } finally {
      await sys.exec("reg", ["delete", key, "/f"]);
    }
  }, 30000);
});
