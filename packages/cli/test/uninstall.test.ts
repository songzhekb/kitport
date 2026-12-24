import { describe, expect, test } from "bun:test";
import { createFakeSys } from "@kitport/core";
import { simulatedMachine } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";
import { fakeScreen } from "./fake-screen.ts";

const KP = "C:\\Users\\demo\\.kitport";
const SCRIPT = `${KP}\\lib\\kp.js`;
type Machine = ReturnType<typeof simulatedMachine>;

/** 装了 kp 的模拟电脑，PATH 里有 kp 和用户自己的内容 */
async function machine(scenario = "new", apply = false) {
  const sys = simulatedMachine(scenario, 0);
  const own = (await sys.readUserEnv("Path")).value;
  await sys.writeUserEnv("Path", [own, `${KP}\\bin`].filter(Boolean).join(";"), "ExpandString");
  for (const f of ["bin\\kp.cmd", "lib\\kp.js", "runtime\\bun.exe", "backups\\user-path-1.txt", "logs\\a.json", "synced-kit.json"]) await sys.writeFile(`${KP}\\${f}`, "x");
  if (apply) await runCli(["apply", "demo.kit.yaml", "--yes"], sys, { out: () => {}, err: () => {} });
  return sys;
}
const userPath = async (sys: Machine) => (await sys.readUserEnv("Path")).value;
const uninstalls = (sys: Machine) => sys.execCalls.filter((c) => c.args[0] === "uninstall").map((c) => c.args.join(" "));

/** keys：每个画面依次按的键 */
async function run(sys: Machine, keys: string[] = [], answers: string[] = [], args: string[] = []) {
  const lines: string[] = [];
  const say = (t: string) => void lines.push(t);
  const { screen, frames } = fakeScreen("");
  screen.readKeys = (onKey) => fakeScreen(keys.shift() ?? "\r").screen.readKeys(onKey);
  const ask = async (p: string) => (say(p), answers.shift() ?? "");
  const code = await runCli(["uninstall", ...args], sys, { out: say, err: say, screen, ask, isInteractive: () => true }, SCRIPT);
  return { code, text: lines.join("\n"), frames };
}

describe("kp uninstall", () => {
  test("默认只卸载 kp：软件、mise 和它的 PATH、开发环境的位置、用户的清单都不动", async () => {
    const sys = await machine("two-drives", true);
    const before = await userPath(sys);
    expect(before.toLowerCase()).toContain("mise\\shims");
    const doc = "C:\\Users\\demo\\Documents\\kitport.json";
    await sys.writeFile(doc, "{}");
    const { code, text, frames } = await run(sys);
    expect(code).toBe(0);
    expect(frames[0]).toMatch(/❯ ● 只卸载 kp +装过的软件和开发环境可以照常使用\n  ○ 连同 kp 装的软件 +有 5 项/);
    expect(text).toBe("✓ 已卸载 kp");
    expect(await userPath(sys)).toBe(before.replace(`;${KP}\\bin`, ""));
    expect(await sys.exists(KP)).toBe(false);
    expect([...sys.files.keys()].filter((f) => f.includes("kitport-uninstall"))).toEqual([]);
    expect(await sys.exists(doc)).toBe(true);
    expect(uninstalls(sys)).toEqual([]);
    expect(sys.userEnvRemovals).toEqual([]);
  });

  test("连同软件：选好后先删软件，再删 kp；在勾选页取消时什么都不动", async () => {
    const quit = await machine("new", true);
    const before = await userPath(quit);
    expect((await run(quit, ["\x1b[B\r", "q"])).text).toContain("已取消");
    expect([await userPath(quit), await quit.exists(SCRIPT), uninstalls(quit).length]).toEqual([before, true, 0]);

    const sys = await machine("new", true);
    const { code, text } = await run(sys, ["\x1b[B\r", "\ryes\r"]);
    expect(code).toBe(0);
    expect(uninstalls(sys).join("\n")).toContain("jqlang.jq");
    expect(text).toEndWith("✓ 已卸载 kp");
    expect(text).not.toContain("kp sync");
    expect(await sys.exists(KP)).toBe(false);
  });

  test("有软件没删掉：保留 kp 和记录，可以再运行", async () => {
    const sys = await machine("new", true);
    const { exec } = sys;
    sys.exec = async (c, a = [], o) => (a[0] === "uninstall" && a.includes("jqlang.jq") ? { exitCode: 1, stdout: "", stderr: "正在使用" } : exec(c, a, o));
    const { code, text } = await run(sys, ["\x1b[B\r", "\ryes\r"]);
    expect(code).toBe(1);
    expect(text).toContain("kp 还没有卸载。处理好后重新运行 kp uninstall。");
    expect(await sys.exists(SCRIPT)).toBe(true);
    expect(await sys.readFile(`${KP}\\state.json`)).toContain("jqlang.jq");
  });

  test("没装过软件时只问一次；--yes 不问；用户放在里面的文件留着并说明", async () => {
    const no = await machine();
    expect((await run(no, [], ["n"])).text).toContain("已取消");
    expect(await no.exists(SCRIPT)).toBe(true);
    expect((await run(no, [], [""])).text).toBe("卸载 kp？[Y/n] \n✓ 已卸载 kp");

    const sys = await machine("new", true);
    await sys.writeFile(`${KP}\\我的.txt`, "x");
    const { code, text } = await run(sys, [], [], ["--yes"]);
    expect(code).toBe(0);
    expect(text).toContain(`还有文件留在 ${KP}`);
    expect([...sys.files.keys()].filter((f) => f.includes(".kitport"))).toHaveLength(1);
    expect(uninstalls(sys)).toEqual([]);
  });

  test("软件设置和清单的备份留着；装在别的文件夹时，只删 kp 自己的文件", async () => {
    const sys = await machine();
    for (const f of ["7zip-20261223-100000.reg", "kitport-20261224-100000.json", "kitport-20261224-100000-2.json", "kitport-20261224-100000.json.kitport-tmp"]) await sys.writeFile(`${KP}\\backups\\${f}`, "x");
    const { text } = await run(sys, [], [], ["--yes"]);
    expect(text).toContain(`还有文件留在 ${KP}`);
    expect([...sys.files.keys()].filter((f) => f.includes(".kitport")).map((f) => f.split("/").at(-1))).toEqual(["7zip-20261223-100000.reg", "kitport-20261224-100000.json", "kitport-20261224-100000-2.json"]);

    const other = simulatedMachine("new", 0);
    const TOOLS = "D:\\Tools";
    for (const f of ["bin\\kp.cmd", "bin\\mine.exe", "lib\\kp.js", "lib\\mine.dll", "runtime\\bun.exe", "logs\\mine.txt"]) await other.writeFile(`${TOOLS}\\${f}`, "x");
    await other.writeFile(`${KP}\\state.json`, "{}");
    const lines: string[] = [];
    expect(await runCli(["uninstall", "--yes"], other, { out: (t) => void lines.push(t), err: () => {} }, `${TOOLS}\\lib\\kp.js`)).toBe(0);
    expect(lines).toEqual(["✓ 已卸载 kp"]);
    const kept = await Promise.all(["bin\\mine.exe", "lib\\mine.dll", "logs\\mine.txt", "bin\\kp.cmd", "lib\\kp.js", "runtime"].map((f) => other.exists(`${TOOLS}\\${f}`)));
    expect(kept).toEqual([true, true, true, false, false, false]);
    expect(await other.exists(KP)).toBe(false);
  });

  test("PATH 改不了：停下，kp 还能用；不是安装的 kp 不动", async () => {
    const sys = await machine();
    sys.writeUserEnv = async () => {
      throw new Error("拒绝访问");
    };
    const { code, text } = await run(sys);
    expect(code).toBe(1);
    expect(text).toContain("✗ 没有卸载：写入用户 PATH 失败：拒绝访问");
    expect(await sys.exists(`${KP}\\runtime\\bun.exe`)).toBe(true);

    const lines: string[] = [];
    expect(await runCli(["uninstall", "--yes"], sys, { out: () => {}, err: (t) => void lines.push(t) }, "D:\\src\\main.ts")).toBe(1);
    expect(lines[0]).toContain("不是用安装命令装的");
  });

  test("macOS：只去掉 kp 那一行，运行环境那一行保留", async () => {
    const home = "/Users/demo/.kitport";
    const mise = 'export PATH="/Users/demo/.local/share/mise/shims:$PATH" # added by kitport';
    const files = { [`${home}/bin/kp`]: "", [`${home}/runtime/bun`]: "", [`${home}/lib/kp.js`]: "", "/Users/demo/.zshrc": `a\nexport PATH="${home}/bin:$PATH" # added by kitport\n${mise}\n`, "/Users/demo/.config/fish/conf.d/kitport.fish": "" };
    const sys = createFakeSys({ platform: "macos", homeDir: "/Users/demo", files });
    expect(await runCli(["uninstall", "--yes"], sys, { out: () => {}, err: () => {} }, `${home}/lib/kp.js`)).toBe(0);
    expect(await sys.readFile("/Users/demo/.zshrc")).toBe(`a\n${mise}\n`);
    expect([...sys.files.keys()]).toHaveLength(1);
  });
});
