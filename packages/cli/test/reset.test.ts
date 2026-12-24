import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { detectDepsState, createFakeSys } from "@kitport/core";
import { runCli } from "../src/main.ts";
import { fakeScreen } from "./fake-screen.ts";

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
        `想重新安装，直接运行 kp apply ${MANIFEST}`,
        `改动前的 PATH 备份在 ${HOME}\\.kitport\\backups`,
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
      expect(out).toContain("已取消，本机没有改动");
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

const [UP, DOWN, ESC] = ["\x1b[A", "\x1b[B", "\x1b"];

async function runScreen(sys: ReturnType<typeof machine>, input: string, options: { rows?: number; args?: string[] } = {}) {
  const fake = fakeScreen(input, options.rows);
  const out: string[] = [];
  const io = { out: (t: string) => out.push(t), err: (t: string) => out.push(t), isInteractive: () => true, screen: fake.screen };
  const code = await runCli(["reset", ...(options.args ?? [])], sys, io);
  const removed = sys.execCalls
    .filter((c) => c.args.includes("uninstall") || c.args.includes("logout"))
    .map((c) => `${c.command} ${c.args.slice(0, 3).join(" ")}`);
  return { ...fake, code, removed, out: out.join("\n") };
}

describe("kp reset 卸载需要管理员权限的软件", () => {
  /** 静默卸载返回 1603；不静默时弹出授权窗口，结果由 accept 决定 */
  const adminOnly = (accept: boolean) => {
    const sys = machine([RECORDS[1]!]);
    const exec = sys.exec;
    const calls: boolean[] = [];
    sys.exec = async (command, args = [], options) => {
      if (command !== "winget" || args[0] !== "uninstall") return exec(command, args, options);
      const silent = args.includes("--silent");
      calls.push(silent);
      if (!silent && accept) return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 0x30, stdout: `Uninstall failed with exit code: ${silent ? 1603 : 1602}\n`, stderr: "" };
    };
    return { sys, calls };
  };

  test("静默卸载失败后改用会弹窗的方式，并提前说明", async () => {
    const { sys, calls } = adminOnly(true);
    const { code, err } = await run(sys, [], ["--yes"]);
    expect(code).toBe(0);
    expect(calls).toEqual([true, false]);
    expect(err).toContain("授权窗口，请选「是」");
  });

  test("拒绝授权：说明是取消了，记录还在，下次能继续删", async () => {
    const { sys, calls } = adminOnly(false);
    const { code, out } = await run(sys, [], ["--yes"]);
    expect(code).toBe(1);
    expect(calls).toHaveLength(2);
    expect(out).toContain("jq 没有成功：已取消");
    expect(JSON.parse(await sys.readFile(STATE)).installed).toEqual([RECORDS[1]]);
  });
});

describe("kp reset 的勾选画面", () => {
  test("默认勾选 kitport 装的；回车后输入 yes 才删除；结束后每项留一行结果", async () => {
    const { code, removed, frames, kept, out } = await runScreen(machine(RECORDS), "\ryes\r");
    expect(code).toBe(0);
    expect(frames[0]!.split("\n").map((l) => l.trimEnd())).toEqual([
      "  选择要删除的内容",
      "",
      "  kitport 装的",
      "❯ ● node     22.11.0",
      "  ● jq",
      "  ● mise     版本管理工具",
      "",
      "  其他已有的",
      "  ○ python   3.12.7（由 mise 安装）",
      "  ○ git",
      "  ○ gh       包括 GitHub 登录",
      "",
      "  回车 下一步（已选 3 项）   空格 勾选   q 取消",
    ]);
    expect(frames[1]).toContain("将删除 3 项，不能撤销");
    expect(frames[1]).toContain("同时恢复用户 PATH");
    expect(frames[1]).toContain("它装的 python 也不能用了");
    expect(removed).toEqual(["mise uninstall node@22.11.0", "winget uninstall --id jdx.mise", "winget uninstall --id jqlang.jq"]);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.trim().split("\n").map((l) => l.trim().split(/\s+/).slice(0, 2).join(" "))).toEqual(["✓ node", "✓ mise", "✓ jq"]);
    // 画面上已经有了，不再重复
    expect(out).not.toContain("已删除");
    expect(out).toContain("用户 PATH 已恢复原样");
  });

  test("Esc、Ctrl+C、输入被关闭、没输入完整的 yes：都不删除", async () => {
    for (const input of ["q", ESC, "\x03", "", "\r", "\ry\r", "\r\r", `\ryes${ESC}`, "\ryes\x03", "yes"]) {
      const sys = machine(RECORDS);
      const { code, removed, out } = await runScreen(sys, input);
      expect(code).toBe(0);
      expect(removed).toEqual([]);
      expect(sys.userEnvWrites).toEqual([]);
      expect(out).toContain("已取消，本机没有改动");
    }
  });

  test("空格切换勾选；从确认页返回后勾选还在；↑ 从第一项到最后一项", async () => {
    const onlyJq = await runScreen(machine(RECORDS), ` ${DOWN}${DOWN} \ry${ESC}\ryes\r`);
    expect(onlyJq.removed).toEqual(["winget uninstall --id jqlang.jq"]);
    const withGh = await runScreen(machine([RECORDS[1]!]), `${UP} \ryes\r`);
    expect(withGh.removed).toEqual(["winget uninstall --id jqlang.jq", "gh auth logout --hostname", "winget uninstall --id GitHub.cli"]);
  });

  test("确认页输入 no 返回勾选页，勾选还在；直接回车或输错时提示重新输入", async () => {
    const { removed, frames } = await runScreen(machine(RECORDS), "\rno\r\r\rye\ryes\r");
    expect(frames[1]).toContain("输入 yes 删除，no 返回：");
    expect(frames[4]).toContain("回车 下一步（已选 3 项）");
    expect(frames.filter((f) => f.includes("请输入 yes 或 no")).length).toBeGreaterThanOrEqual(2);
    expect(removed).toHaveLength(3);
  });

  test("没有记录时什么都不勾选，不能直接往下走", async () => {
    const { removed, frames } = await runScreen(machine([]), "\ryes\r");
    expect(removed).toEqual([]);
    // 一项没选时只写动词
    expect(frames[0]).toEndWith("\n\n  回车 下一步   空格 勾选   q 取消");
    expect(frames[1]).toEndWith("\n\n  还没有勾选，按空格勾选\n  回车 下一步   空格 勾选   q 取消");
  });

  test("窗口很矮时光标所在的行始终看得到，画面不超过窗口高度", async () => {
    const { frames } = await runScreen(machine(RECORDS), `${DOWN.repeat(5)}${ESC}`, { rows: 11 });
    for (const f of frames) {
      expect(f).toContain("❯");
      expect(f.split("\n").length).toBeLessThan(11);
    }
  });

  test("退出 GitHub 登录前先擦掉动画，把终端让给 gh", async () => {
    const sys = machine([{ kind: "login" }, { kind: "gh" }]);
    const fake = fakeScreen("");
    let before: string | undefined;
    const original = sys.execInteractive;
    sys.execInteractive = async (...args) => ((before = fake.events.at(-1)), original(...args));
    const io = { out: () => {}, err: () => {}, isInteractive: () => true, screen: fake.screen };
    expect(await runCli(["reset", "--yes"], sys, io)).toBe(0);
    expect(before).toBe("clear");
  });

  test("删除失败的一项标 ✗，原因写在下面", async () => {
    const fake = machine([RECORDS[0]!]);
    const sys = Object.assign(Object.create(fake), {
      writeFile: async (p: string, c: string) => {
        if (p.includes("backups")) throw new Error("磁盘已满");
        return fake.writeFile(p, c);
      },
    });
    const { code, kept, out } = await runScreen(sys, "\ryes\r");
    expect(code).toBe(1);
    expect(kept[0]).toMatch(/✗ node .*没有成功/);
    expect(out).toContain("磁盘已满");
  });
});

describe("kp reset：开发环境装在其他盘", () => {
  const DIR = "D:\\Dev\\mise";
  const DIR_RECORDS = [...RECORDS, { kind: "mise-dir" }];

  async function onOtherDrive(installed: object[]) {
    const sys = machine(installed);
    sys.setEnv("MISE_DATA_DIR", DIR);
    await sys.writeUserEnv("MISE_DATA_DIR", DIR, "String");
    await sys.writeUserEnv("Path", `C:\\bin;${DIR}\\shims`, "ExpandString");
    sys.userEnvWrites.length = 0;
    return sys;
  }

  test("和 mise 合成一行；最后才删位置设置，PATH 里去掉的是新位置", async () => {
    const sys = await onOtherDrive(DIR_RECORDS);
    const { code, out } = await run(sys, ["yes"]);
    expect(code).toBe(0);
    expect(out).toContain("3. mise（版本管理工具）\n其他已有的：");
    expect(out).toContain("✓ 已删除：node 22.11.0、mise、jq\n✓ 用户 PATH 已恢复原样");
    expect(sys.userEnvWrites.map((w) => w.value)).toEqual(["C:\\bin"]);
    expect(sys.userEnvRemovals).toEqual(["MISE_DATA_DIR"]);
    expect(sys.env("MISE_DATA_DIR")).toBeUndefined();
    expect(JSON.parse(await sys.readFile(STATE))).toEqual({ installed: [], removedMiseDir: DIR });

    // 同一个终端里再运行 kp：终端还留着删掉的位置，不能再用；用户自己设的不动
    sys.setEnv("MISE_DATA_DIR", DIR);
    expect((await detectDepsState(sys)).miseDirCustomized).toBe(false);
    expect(sys.env("MISE_DATA_DIR")).toBeUndefined();
    sys.setEnv("MISE_DATA_DIR", "E:\\mine");
    expect((await detectDepsState(sys)).miseDirCustomized).toBe(true);
    // 重新设成同一个位置后照常使用
    await sys.writeUserEnv("MISE_DATA_DIR", DIR, "String");
    sys.setEnv("MISE_DATA_DIR", DIR);
    expect((await detectDepsState(sys)).miseDirCustomized).toBe(true);
  });

  test("勾选画面里也只有一行 mise", async () => {
    const sys = await onOtherDrive(DIR_RECORDS);
    const { code, frames, kept } = await runScreen(sys, "\ryes\r");
    expect(code).toBe(0);
    expect(frames[0]).toContain("回车 下一步（已选 3 项）");
    expect(kept[0]!.trim().split("\n")).toHaveLength(3);
    expect(sys.userEnvRemovals).toEqual(["MISE_DATA_DIR"]);
  });

  test("没有记录（用户自己设的）、或没有选 mise：不动位置设置", async () => {
    const own = await onOtherDrive(RECORDS);
    await run(own, ["yes"]);
    expect(own.userEnvRemovals).toEqual([]);
    const onlyJq = await onOtherDrive(DIR_RECORDS);
    await run(onlyJq, ["2", "yes"]);
    expect(onlyJq.userEnvRemovals).toEqual([]);
    expect(JSON.parse(await onlyJq.readFile(STATE)).installed).toContainEqual({ kind: "mise-dir" });
  });

  test("mise 没删掉时保留位置设置和记录", async () => {
    const sys = await onOtherDrive(DIR_RECORDS);
    const exec = sys.exec;
    sys.exec = async (command, args = [], options) =>
      command === "winget" && args.includes("jdx.mise") ? { exitCode: 1, stdout: "", stderr: "出错了" } : exec(command, args, options);
    const { code, out } = await run(sys, ["yes"]);
    expect(code).toBe(1);
    expect(sys.userEnvRemovals).toEqual([]);
    expect(out).toContain("开发环境的位置设置 没有成功：mise 还在，先保留");
    expect(JSON.parse(await sys.readFile(STATE)).installed).toEqual([{ kind: "mise" }, { kind: "mise-dir" }]);
  });

  test("mise 已经被用户自己删掉时，位置设置单独一行", async () => {
    const sys = await onOtherDrive([{ kind: "mise-dir" }]);
    const exec = sys.exec;
    sys.exec = async (command, args = [], options) =>
      command === "mise" ? { exitCode: -1, stdout: "", stderr: "", notFound: true } : exec(command, args, options);
    const { code, out } = await run(sys, ["1", "yes"]);
    expect(code).toBe(0);
    expect(out).toContain("1. 开发环境的位置设置");
    expect(out).toContain("✓ 已删除：开发环境的位置设置");
    expect(sys.userEnvRemovals).toEqual(["MISE_DATA_DIR"]);
  });
});
