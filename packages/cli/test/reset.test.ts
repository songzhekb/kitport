import { describe, expect, test } from "bun:test";
import { createFakeSys } from "@kitport/core";
import { runCli } from "../src/main.ts";

const HOME = "C:\\Users\\alice";
const SHIMS = `${HOME}\\AppData\\Local\\mise\\shims`;
const STATE = `${HOME}\\.kitport\\state.json`;
const MANIFEST = "C:\\kit\\kit.yaml";

/** kitport 装了 node 22、jq 和 mise；python、git、gh 是用户原来就有的 */
function machine(installed: object[]) {
  const sys = createFakeSys({
    platform: "windows",
    homeDir: HOME,
    env: { LOCALAPPDATA: `${HOME}\\AppData\\Local` },
    registry: { "HKCU\\Environment\\Path": `%NVM_HOME%;${SHIMS};C:\\bin` },
    files: {
      [STATE]: JSON.stringify({ lastManifest: MANIFEST, installed }),
      [MANIFEST]: "schema_version: 1\npackages:\n  git: { winget: Git.Git }\n  jq: { winget: jqlang.jq }\n",
      [`${HOME}\\.config\\mise\\config.toml`]: '[tools]\nnode = "22"\n',
    },
    commands: async (cmd, args) => {
      const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
      if (cmd === "winget" && args[0] === "export") {
        await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [{ PackageIdentifier: "Git.Git" }, { PackageIdentifier: "jqlang.jq" }] }] }));
      }
      if (cmd === "mise" && args[0] === "ls") {
        return ok(
          JSON.stringify({
            node: [{ version: "22.11.0", installed: true, active: true }],
            python: [{ version: "3.12.7", installed: true, active: true }],
          }),
        );
      }
      return ["winget", "mise", "gh"].includes(cmd) ? ok() : { exitCode: -1, stdout: "", stderr: "", notFound: true };
    },
  });
  return sys;
}

const RECORDS = [{ kind: "runtime", name: "node", version: "22" }, { kind: "package", name: "jqlang.jq" }, { kind: "shims" }, { kind: "mise" }];

async function run(sys: ReturnType<typeof machine>, answers: string[], args: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t), ask: async () => answers.shift() ?? "" };
  const code = await runCli(["reset", ...args], sys, io);
  const removed = sys.execCalls
    .filter((c) => c.args.includes("uninstall") || c.args.includes("--remove") || c.args.includes("logout"))
    .map((c) => `${c.command} ${c.args.slice(0, 3).join(" ")}`);
  return { code, removed, out: out.join("\n"), err: err.join("\n") };
}

describe("kp reset", () => {
  test("a + yes：只删 kitport 装的；mise 在它装的版本之后删；PATH 其他内容原样保留；改动前都有备份", async () => {
    const sys = machine(RECORDS);
    const { code, removed, out } = await run(sys, ["a", "yes"]);
    expect(code).toBe(0);
    expect(removed).toEqual([
      "mise uninstall node@22.11.0",
      "mise use --global --remove",
      "winget uninstall --id jdx.mise",
      "winget uninstall --id jqlang.jq",
    ]);
    expect(sys.userEnvWrites).toEqual([{ name: "Path", value: "%NVM_HOME%;C:\\bin", kind: "ExpandString" }]);
    const backups = [...sys.files.keys()].filter((k) => k.includes("/backups/"));
    expect(backups.map((b) => b.split("/").at(-1)!.replace(/-\d.*/, "")).sort()).toEqual(["mise-config", "user-path"]);
    expect(out).toContain("kitport 装的：\n   1  node 22.11.0");
    expect(out).toContain("没有记录是 kitport 装的");
    expect(JSON.parse(await sys.readFile(STATE))).toEqual({ installed: [] });
  });

  test("没输入 yes、直接回车、看不懂的回答：都不删除", async () => {
    for (const answers of [["a", "y"], [""], ["99", "x", "?"]]) {
      const sys = machine(RECORDS);
      const { code, removed, out } = await run(sys, answers);
      expect(code).toBe(0);
      expect(removed).toEqual([]);
      expect(sys.userEnvWrites).toEqual([]);
      expect(out).toContain("已取消，本机没有做任何改动");
    }
  });

  test("--yes 只删有记录的；没有任何记录时拒绝执行", async () => {
    const some = await run(machine([RECORDS[1]!]), [], ["--yes"]);
    expect(some.removed).toEqual(["winget uninstall --id jqlang.jq"]);
    const none = await run(machine([]), [], ["--yes"]);
    expect(none.code).toBe(1);
    expect(none.removed).toEqual([]);
    expect(none.err).toContain("按编号选择");
  });

  test("没有记录时没有 a 选项；按编号可以删指定的一项", async () => {
    const sys = machine([]);
    const { removed, out } = await run(sys, ["a", "2", "yes"]);
    expect(out).toContain("   2  python 3.12.7");
    expect(removed).toEqual(["mise uninstall python@3.12.7", "mise use --global --remove"]);
  });

  test("备份不了 mise 配置时不删它装的版本", async () => {
    const fake = machine([RECORDS[0]!]);
    const sys = Object.assign(Object.create(fake), {
      writeFile: async (p: string, c: string) => {
        if (p.includes("backups")) throw new Error("磁盘已满");
        return fake.writeFile(p, c);
      },
    });
    const { code, removed, out } = await run(sys, ["a", "yes"]);
    expect(code).toBe(1);
    expect(removed).toEqual([]);
    expect(out).toContain("磁盘已满");
    // 没删掉的继续留着记录，下次还能删
    expect(JSON.parse(await fake.readFile(STATE)).installed).toEqual([RECORDS[0]]);
  });
});
