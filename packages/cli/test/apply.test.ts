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

describe("CLI kp apply", () => {
  test("不加 --dry-run 时提示安装功能尚未实现", async () => {
    const { err, io } = captureIO();
    const code = await runCli(["apply", "./team.kit.yaml"], createFakeSys(), io);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("安装功能尚未实现");
    expect(err.join("\n")).toContain("--dry-run");
  });

  test("本地清单 --dry-run 输出安装计划并返回 0", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      files: {
        [filePath]: `schema_version: 1
packages:
  git: { winget: Git.Git, brew: git }
  zed: { winget: ZedIndustries.Zed, cask: zed }
runtimes:
  node: "22.11.0"
`,
      },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [{ PackageIdentifier: "Git.Git" }] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, err, io } = captureIO();
    const code = await runCli(["apply", "./team.kit.yaml", "--dry-run"], sys, io);
    expect(code).toBe(0);
    expect(err).toEqual([]);
    const text = out.join("\n");
    expect(text).toContain("✓ git  已安装");
    expect(text).toContain("+ zed  要安装");
    expect(text).toContain("需要先安装 mise");
    expect(text).toContain("+ node 22.11.0  要安装");
  });

  test("github: 清单先检查 GitHub 连通性，不通时立即停止", async () => {
    const sys = createFakeSys({
      http: {
        "https://github.com": { ok: false, error: "timed out", errorKind: "timeout" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://objects.githubusercontent.com": { ok: true, status: 200, body: "" },
      },
    });

    const { err, io } = captureIO();
    const code = await runCli(["apply", "github:acme/team-env", "--dry-run"], sys, io);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("无法访问 GitHub");
    expect(sys.execCalls).toEqual([]);
  });

  test("github: 清单连通时通过 gh 读取并输出计划", async () => {
    const sys = createFakeSys({
      platform: "windows",
      http: {
        "https://github.com": { ok: true, status: 200, body: "" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://objects.githubusercontent.com": { ok: true, status: 200, body: "" },
      },
      commands: async (cmd, args) => {
        if (cmd === "gh" && args[0] === "api") {
          return {
            exitCode: 0,
            stdout: 'schema_version: 1\npackages:\n  git: { winget: Git.Git }\n',
            stderr: "",
          };
        }
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, err, io } = captureIO();
    const code = await runCli(["apply", "github:acme/team-env", "--dry-run"], sys, io);
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out.join("\n")).toContain("github:acme/team-env/kit.yaml");
    expect(out.join("\n")).toContain("+ git  要安装");
  });
});
