import { describe, expect, test } from "bun:test";
import { simulatedMachine } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";

type Machine = ReturnType<typeof simulatedMachine>;
const DATA = "D:\\Dev\\mise";

async function run(sys: Machine, args: string[], answers: string[] = []) {
  const lines: string[] = [];
  const say = (t: string) => void lines.push(t);
  const code = await runCli(args, sys, { out: say, err: say, ask: async (p) => (say(p), answers.shift() ?? ""), isInteractive: () => true });
  return { code, text: lines.join("\n") };
}
const locations = (sys: Machine) => sys.execCalls.flatMap((c) => (c.command === "winget" && c.args[0] === "install" && c.args.includes("--location") ? [c.args[c.args.indexOf("--location") + 1]!] : []));
const savedDir = async (sys: Machine) => JSON.parse(await sys.readFile("C:\\Users\\demo\\.kitport\\state.json")).installDir;
const reads = (sys: Machine) => sys.execCalls.filter((c) => c.args.join(" ").includes("Win32_LogicalDisk")).length;

describe("软件装到哪个盘", () => {
  test("有 D 盘：回车选 D，软件和开发环境都装过去；不支持的说明；以后不再问", async () => {
    const sys = simulatedMachine("two-drives", 0);
    const { code, text } = await run(sys, ["apply"], ["", ""]);
    expect(text).toContain("请在弹出的窗口里选择安装位置。\n等待选择…\n窗口没有弹出，请输入安装位置，回车选 D:\\：");
    expect(text).toContain("软件装到 D:\\Apps，开发环境装到 D:\\Dev\n");
    expect(text.match(/装到 D:\\Apps/g)).toHaveLength(1);
    expect(code).toBe(0);
    expect(locations(sys).sort()).toEqual(["D:\\Apps\\jq", "D:\\Apps\\zed"]);
    expect(text).toContain("这些软件没能换盘，装在默认位置：Zed");
    expect((await sys.readUserEnv("MISE_DATA_DIR")).value).toBe(DATA);
    expect((await sys.readUserEnv("Path")).value).toContain(`${DATA}\\shims`);
    expect(await savedDir(sys)).toBe("D:");
    // 装好的版本认得出来，再运行不重装
    expect((await run(sys, ["apply"])).text).toContain("软件和开发环境都和清单一致");
    expect((await run(sys, ["check"])).code).toBe(0);
    expect(reads(sys)).toBe(1);
  });

  test("选 C 盘：文件夹和 D 盘一样，也不再问", async () => {
    const sys = simulatedMachine("two-drives", 0);
    const { text } = await run(sys, ["apply"], ["", "C:\\"]);
    expect(text).toContain("\n软件装到 C:\\Apps，开发环境装到 C:\\Dev\n");
    expect(locations(sys).sort()).toEqual(["C:\\Apps\\jq", "C:\\Apps\\zed"]);
    expect((await sys.readUserEnv("MISE_DATA_DIR")).value).toBe("C:\\Dev\\mise");
    expect(await savedDir(sys)).toBe("C:");
    expect((await run(sys, ["apply"], [""])).text).not.toContain("选择安装位置");
  });

  test("只有 C 盘、--yes、--dry-run：不问", async () => {
    expect((await run(simulatedMachine("new", 0), ["apply"], [""])).text).not.toContain("选择安装位置");
    const sys = simulatedMachine("two-drives", 0);
    for (const flag of ["--dry-run", "--yes"]) expect((await run(sys, ["apply", flag])).text).not.toContain("选择安装位置");
    expect(locations(sys)).toEqual([]);
  });

  test("--dir D 配合 --yes；没写、写错、没有这个盘时说明原因，不安装", async () => {
    for (const [args, reason] of [
      [["--dir"], "请写完整的位置，如 D:\\Tools"],
      [["--dir", "--yes"], "请写完整的位置"],
      [["--dir=Tools"], "请写完整的位置"],
      [["--dir", "E:\\Tools"], "找不到 E: 盘"],
    ] as const) {
      const sys = simulatedMachine("two-drives", 0);
      const { code, text } = await run(sys, ["apply", ...args]);
      expect(code).toBe(1);
      expect(text).toContain(`✗ --dir：${reason}`);
      expect(sys.execCalls.some((c) => c.args[0] === "install")).toBe(false);
    }
    const sys = simulatedMachine("two-drives", 0);
    expect((await run(sys, ["apply", "--yes", "--dir", "d"])).code).toBe(0);
    expect(locations(sys)).toHaveLength(2);
  });

  test("在弹出的窗口里选：默认停在最空的非系统盘；选的不能用时说明并重新弹出", async () => {
    const sys = simulatedMachine("many-drives", 0);
    const { code, text } = await run(sys, ["apply"], [""]);
    expect(code).toBe(0);
    expect(text).toContain("✗ 文件夹名里不能有空格和特殊符号。\n等待选择…\n");
    expect(text).not.toContain("窗口没有弹出");
    const windows = sys.execCalls.filter((c) => c.args.join(" ").includes("FolderPicker")).map((c) => c.options?.env);
    expect(windows).toEqual([
      { KITPORT_PICK_TITLE: "选择安装位置", KITPORT_PICK_START: "E:\\" },
      { KITPORT_PICK_TITLE: "文件夹名里不能有空格和特殊符号，请重新选择", KITPORT_PICK_START: "E:\\" },
    ]);
    expect(locations(sys).sort()).toEqual(["D:\\Tools\\Apps\\jq", "D:\\Tools\\Apps\\zed"]);
  });

  test("先勾选再选位置：不安装时不弹窗口；只装的内容决定说明里写什么", async () => {
    const sys = simulatedMachine("two-drives", 0);
    expect((await run(sys, ["apply"], ["n"])).text).not.toContain("选择安装位置");
    expect(reads(sys)).toBe(0);
    // 跳过全部开发工具
    const { text } = await run(sys, ["apply"], ["1-3", ""]);
    expect(text).toContain("\n软件装到 D:\\Apps\n");
    expect(text).not.toContain("开发环境装到");
  });

  test("在窗口里点取消：不安装，下次再选", async () => {
    const sys = simulatedMachine("pick-cancel", 0);
    const { code, text } = await run(sys, ["apply"]);
    expect(code).toBe(1);
    expect(text).toContain("已取消，本机没有改动。");
    expect(sys.execCalls.some((c) => c.args[0] === "install")).toBe(false);
    expect(await savedDir(sys)).toBeUndefined();
  });

  test("窗口弹不出来时改成输入：写错时说明并重新问，软件和开发环境都装到里面", async () => {
    const sys = simulatedMachine("two-drives", 0);
    const { code, text } = await run(sys, ["apply"], ["", "Tools", "D:\\My Tools", "d:/Tools/"]);
    expect(code).toBe(0);
    expect(text).toContain("✗ 请写完整的位置，如 D:\\Tools。");
    expect(text).toContain("✗ 文件夹名里不能有空格和特殊符号。");
    expect(text).toContain("软件装到 D:\\Tools\\Apps，开发环境装到 D:\\Tools\\Dev\n");
    expect(locations(sys).sort()).toEqual(["D:\\Tools\\Apps\\jq", "D:\\Tools\\Apps\\zed"]);
    expect((await sys.readUserEnv("MISE_DATA_DIR")).value).toBe("D:\\Tools\\Dev\\mise");
    expect(await savedDir(sys)).toBe("D:\\Tools");
    expect((await run(sys, ["check"])).code).toBe(0);
  });

  test("三次都写错：取消，不安装，下次再问", async () => {
    const sys = simulatedMachine("two-drives", 0);
    const { code, text } = await run(sys, ["apply"], ["", "x", "x", "x"]);
    expect(code).toBe(1);
    expect(text).toContain("已取消，本机没有改动。");
    expect(sys.execCalls.some((c) => c.args[0] === "install")).toBe(false);
    expect((await run(sys, ["apply"], ["", "C:"])).text).toContain("选择安装位置");
  });

  test("只有 C 盘也能用 --dir 换文件夹；都装好以后再写，只记住位置", async () => {
    const sys = simulatedMachine("new", 0);
    await run(sys, ["apply", "--yes", "--dir", "C:\\Tools"]);
    expect(locations(sys)).toContain("C:\\Tools\\Apps\\jq");
    const count = locations(sys).length;
    expect((await run(sys, ["apply", "--dir", "C"])).code).toBe(0);
    expect(locations(sys)).toHaveLength(count);
    expect(await savedDir(sys)).toBe("C:");
  });

  test("已经装过 mise：开发环境留在原来的位置，说明里不提", async () => {
    const sys = simulatedMachine("two-drives", 0);
    await sys.exec("winget", ["install", "--id", "jdx.mise"]);
    const { text } = await run(sys, ["apply"], ["", ""]);
    expect(text).toContain("\n软件装到 D:\\Apps\n");
    expect(text).not.toContain("开发环境装到");
    expect((await sys.readUserEnv("MISE_DATA_DIR")).value).toBe("");
  });

  test("kp reset 删除 mise 时，位置设置一起去掉", async () => {
    const sys = simulatedMachine("two-drives", 0);
    await run(sys, ["apply", "--yes", "--dir", "D"]);
    const { code, text } = await run(sys, ["reset", "--yes"]);
    expect(text).not.toContain("MISE_DATA_DIR");
    expect(code).toBe(0);
    expect((await sys.readUserEnv("MISE_DATA_DIR")).value).toBe("");
    expect((await sys.readUserEnv("Path")).value).not.toContain("mise");
  });
});
