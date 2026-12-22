import { describe, expect, test } from "bun:test";
import { createFakeSys } from "@kitport/core";
import { resolve } from "node:path";
import { runCli } from "../src/main.ts";

function captureIO() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (text: string) => out.push(text),
      err: (text: string) => err.push(text),
    },
  };
}

describe("CLI kp check", () => {
  test("缺少清单地址时返回 1", async () => {
    const { err, io } = captureIO();
    const code = await runCli(["check"], createFakeSys(), io);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("请写上清单，例如 kp check owner/repo");
  });

  test("全部一致时退出码为 0", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      files: {
        [filePath]: `schema_version: 1
packages:
  git: { winget: Git.Git }
runtimes:
  node: "22.11.0"
`,
      },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [{ PackageIdentifier: "Git.Git" }] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "mise" && args[0] === "ls") {
          return { exitCode: 0, stdout: JSON.stringify({ node: [{ version: "22.11.0", installed: true, active: true }] }), stderr: "" };
        }
        if (cmd === "node" && args[0] === "-v") return { exitCode: 0, stdout: "v22.11.0\n", stderr: "" };
        if (cmd === "where" && args[0] === "node") {
          return { exitCode: 0, stdout: "C:\\Users\\test\\AppData\\Local\\mise\\shims\\node.exe\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, io } = captureIO();
    const code = await runCli(["check", "./team.kit.yaml"], sys, io);
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("✓ 和清单一致（2 项）");
  });

  test("存在不一致时退出码为 1", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      files: {
        [filePath]: `schema_version: 1
runtimes:
  node: "22.11.0"
`,
      },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "node" && args[0] === "-v") return { exitCode: 0, stdout: "v24.22.1\n", stderr: "" };
        if (cmd === "where" && args[0] === "node") {
          return { exitCode: 0, stdout: "C:\\Program Files\\nodejs\\node.exe\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, io } = captureIO();
    const code = await runCli(["check", "./team.kit.yaml"], sys, io);
    expect(code).toBe(1);
    const text = out.join("\n");
    expect(text).toContain("· node：要求 22.11.0，现在用的是 24.22.1（C:\\Program Files\\nodejs\\node.exe）");
    // kp check 读到清单就会记住地址，修法里不用再写
    expect(text).toContain("1. 运行 kp apply，处理 node\n");
  });

  test("记住上次的清单：不写地址时用它，换个目录也能找到", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({ platform: "windows", files: { [filePath]: "schema_version: 1\n" } });
    expect(await runCli(["check", "./team.kit.yaml"], sys, captureIO().io)).toBe(0);
    expect(JSON.parse(await sys.readFile("C:\\Users\\test\\.kitport\\state.json"))).toMatchObject({ lastManifest: filePath });
    const { out, err, io } = captureIO();
    expect(await runCli(["check"], sys, io)).toBe(0);
    expect(err).toEqual(["正在检查本机环境…"]);
    expect(out.join("\n")).toContain("清单：team.kit.yaml");
  });

  test("读取失败的地址不会被记住；记录损坏时当作没有", async () => {
    const sys = createFakeSys({ platform: "windows", files: { "C:\\Users\\test\\.kitport\\state.json": "{oops" } });
    expect(await runCli(["check", "nofile.yaml"], sys, captureIO().io)).toBe(1);
    const { err, io } = captureIO();
    expect(await runCli(["check"], sys, io)).toBe(1);
    expect(err.join("\n")).toContain("还没有清单？运行 kp init 生成一份");
  });
});
