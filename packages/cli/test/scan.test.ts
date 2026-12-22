import { describe, expect, test } from "bun:test";
import { simulatedMachine } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";
import { fakeScreen } from "./fake-screen.ts";

async function run(args: string[], screen?: ReturnType<typeof fakeScreen>, scenario = "new") {
  const sys = simulatedMachine(scenario, 0);
  const before = new Map(sys.files);
  const lines: string[] = [];
  const io = { out: (t: string) => void lines.push(t), err: (t: string) => void lines.push(t), screen: screen?.screen };
  const code = await runCli(["init", ...args], sys, io);
  // 只读：文件和环境变量都没变
  expect(sys.files).toEqual(before);
  expect(sys.userEnvWrites).toEqual([]);
  return { code, text: lines.join("\n") };
}

describe("kp init --dry-run", () => {
  test("先说明是预览，再列出结果", async () => {
    const { code, text } = await run(["--dry-run"]);
    expect(code).toBe(0);
    expect(text).toStartWith("预览，不保存，也不改动本机。");
    expect(text).toContain("工具软件（1）\nSnipaste   微软商店  9P1WXPKB68KX\n\n已隐藏 1 项系统组件、自带应用和厂商工具，加 --all 查看");
  });

  test("--all 列出隐藏的；有画面时缩进两格", async () => {
    const screen = fakeScreen("");
    await run(["--dry-run", "--all"], screen);
    expect(screen.printed[0]).toContain("  工具软件（1）\n  Snipaste");
    expect(screen.printed[0]).toContain("厂商工具：计算器");
  });

  test("列出正在用的运行环境版本", async () => {
    const { text } = await run(["--dry-run"], undefined, "nvm");
    expect(text).toContain("运行环境（1）\nNode 20.11.0");
  });

  test("在终端里选好软件和版本，显示会生成的清单", async () => {
    const screen = fakeScreen("\r\r");
    await run(["--dry-run"], screen, "nvm");
    expect(screen.frames[0]).toContain("❯ ● Snipaste");
    expect(screen.printed[0]).toContain("snipaste: { winget: 9P1WXPKB68KX".replace("9P1WXPKB68KX", '"9P1WXPKB68KX"'));
    expect(screen.printed[0]).toContain('node: "20.11.0"');
  });

  test("列出会同步的软件设置；没列入规则的只写名称", async () => {
    const sys = simulatedMachine("new", 0);
    await sys.writeFile("C:\\Users\\demo\\AppData\\Roaming\\Zed\\settings.json", '{"theme": "One Dark", "buffer_font_family": "JetBrains Mono", "proxy": "SECRET"}');
    const lines: string[] = [];
    const say = (t: string) => void lines.push(t);
    await runCli(["init", "--dry-run"], sys, { out: say, err: say });
    expect(lines.join("\n")).toContain("软件设置  其他电脑还不会还原，正在开发\nZed\n  同步         theme、buffer_font_family\n  不同步       proxy\n  用到的字体   JetBrains Mono");
    expect(lines.join("\n")).not.toContain("SECRET");
    const screen = fakeScreen("\r\r\r");
    await runCli(["init", "--dry-run"], sys, { out: say, err: say, screen: screen.screen });
    expect(screen.printed[0]).toContain("  Zed\n    同步");
  });

  test("按 q 取消", async () => {
    const screen = fakeScreen("q");
    const { text } = await run(["--dry-run"], screen);
    expect(text).toContain("已取消");
    expect(screen.printed).toEqual([]);
  });

  test("不认识的参数报错", async () => {
    expect((await run(["--dry-run", "--foo"])).code).toBe(1);
  });
});
