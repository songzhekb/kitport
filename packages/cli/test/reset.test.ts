import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { createFakeSys } from "@kitport/core";
import { runCli } from "../src/main.ts";

const HOME = "C:\\Users\\alice";
const SHIMS = `${HOME}\\AppData\\Local\\mise\\shims`;
const STATE = `${HOME}\\.kitport\\state.json`;
const MANIFEST = resolve(process.cwd(), "kit.yaml");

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
  test("输入 yes：只删 kitport 装的；mise 在它装的版本之后删；PATH 其他内容原样保留；改动前都有备份", async () => {
    const sys = machine(RECORDS);
    const { code, removed, out } = await run(sys, ["yes"]);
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
    expect(out).toBe(
      [
        "kitport 装的：",
        "1. node 22.11.0",
        "2. jq",
        "3. mise（版本管理工具）",
        "其他已有的：",
        "4. python 3.12.7（由 mise 安装）",
        "5. git",
        "6. gh（包括 GitHub 登录）",
        "✓ 已删除：node 22.11.0、mise、jq",
        "✓ 用户 PATH 已恢复原样",
        `打开新终端，运行 kp apply ${MANIFEST} 就可以重新测试。`,
        `改动前的设置备份在 ${HOME}\\.kitport\\backups`,
      ].join("\n"),
    );
    expect(JSON.parse(await sys.readFile(STATE))).toEqual({ installed: [] });
  });

  test("没输入完整的 yes、只选了编号、直接回车、看不懂的回答：都不删除", async () => {
    for (const answers of [["y"], ["2"], [""], ["99", "x", "?", "yes"]]) {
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

  test("输入编号只删选中的，kitport 装的其他内容不动；还记得上次的清单", async () => {
    const sys = machine(RECORDS);
    const { removed } = await run(sys, ["2", "yes"]);
    expect(removed).toEqual(["winget uninstall --id jqlang.jq"]);
    expect(sys.userEnvWrites).toEqual([]);
    expect(JSON.parse(await sys.readFile(STATE))).toEqual({ lastManifest: MANIFEST, installed: RECORDS.filter((r) => r !== RECORDS[1]) });
  });

  test("选 mise 会同时恢复用户 PATH；输入 yes 前再说一遍要删什么", async () => {
    const sys = machine(RECORDS);
    const prompts: string[] = [];
    const answers = ["1 3", "yes"];
    const io = { out: () => {}, err: () => {}, ask: async (p: string) => (prompts.push(p), answers.shift() ?? "") };
    expect(await runCli(["reset"], sys, io)).toBe(0);
    expect(prompts).toEqual([
      "yes 删除 kitport 装的，编号只删选中的（如 1 3-5），回车取消：",
      "将删除：node 22.11.0、mise，并恢复用户 PATH\nyes 确认，编号重选，回车取消：",
    ]);
    expect(sys.userEnvWrites).toHaveLength(1);
  });

  test("重新输入编号会替换之前选的；可以同时选两组里的；gh 会先退出登录", async () => {
    const { removed } = await run(machine([RECORDS[1]!]), ["2", "1 6", "yes"]);
    expect(removed).toEqual(["winget uninstall --id jqlang.jq", "gh auth logout --hostname", "winget uninstall --id GitHub.cli"]);
  });

  test("没有记录时：输入 yes 不会删除任何东西，要先选编号", async () => {
    expect((await run(machine([]), ["yes", ""])).removed).toEqual([]);
    const { removed, out } = await run(machine([]), ["2", "yes"]);
    expect(out).toContain("2. python 3.12.7");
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
    const { code, removed, out } = await run(sys, ["yes"]);
    expect(code).toBe(1);
    expect(removed).toEqual([]);
    expect(out).toContain("磁盘已满");
    // 没删掉的继续留着记录，下次还能删
    expect(JSON.parse(await fake.readFile(STATE)).installed).toEqual([RECORDS[0]]);
  });
});
