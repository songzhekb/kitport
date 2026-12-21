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
    expect(err.join("\n")).toContain("请指定清单路径");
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
    expect(out.join("\n")).toContain("✓ 全部一致");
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
          return { exitCode: 0, stdout: "C:\\nvm4w\\nodejs\\node.exe\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, io } = captureIO();
    const code = await runCli(["check", "./team.kit.yaml"], sys, io);
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("实际版本为 24.22.1，来自 nvm");
  });
});
