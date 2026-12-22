import { describe, expect, test } from "bun:test";
import { simulatedMachine } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";
import { fakeScreen } from "./fake-screen.ts";

const DRAFT = "C:\\Users\\demo\\.kitport\\init-draft.yaml";

/** answers：依次回答提问；keys：勾选画面里的按键（默认两页都直接回车） */
async function init(sys: ReturnType<typeof simulatedMachine>, answers: string[], keys = "\r\r") {
  const lines: string[] = [];
  const say = (t: string) => void lines.push(t);
  // 每个画面从头读一遍按键，所以按画面分开给
  const pages = keys.match(/[^\r]*\r|[^\r]+$/g) ?? [];
  const { screen } = fakeScreen("");
  screen.readKeys = (onKey) => fakeScreen(pages.shift() ?? "").screen.readKeys(onKey);
  const ask = async (prompt: string) => {
    lines.push(prompt);
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`没有准备回答：${prompt}`);
    return answer;
  };
  const code = await runCli(["init"], sys, { out: say, err: say, ask, isInteractive: () => true, screen });
  expect(answers).toEqual([]);
  return { code, text: lines.join("\n") };
}
const exec = (sys: ReturnType<typeof simulatedMachine>, ...args: string[]) => sys.exec("gh", args);
const savedKit = async (sys: ReturnType<typeof simulatedMachine>) => {
  const res = await exec(sys, "api", "repos/alice/my-kit/contents/kit.yaml");
  return res.exitCode === 0 ? Buffer.from(JSON.parse(res.stdout).content, "base64").toString() : undefined;
};
const wroteToGitHub = (sys: ReturnType<typeof simulatedMachine>) => sys.execCalls.some((c) => c.command === "gh" && c.args.includes("--method"));

describe("kp init", () => {
  test("从选择、安装 gh、登录到保存；保存后 kp check 直接能用这份清单", async () => {
    const sys = simulatedMachine("nvm", 0);
    const { code, text } = await init(sys, ["", "", ""]);
    expect(code).toBe(0);
    expect(text).toContain("保存到 alice/my-kit（私有仓库，新建）\n软件 1 项，运行环境 1 项");
    expect(text).toContain("✓ 已保存：https://github.com/alice/my-kit");
    // 先选好，再说登录
    expect(text.indexOf("开始？")).toBeLessThan(text.indexOf("登录 GitHub"));
    expect(await savedKit(sys)).toContain('winget: "9P1WXPKB68KX"');
    expect(await sys.exists(DRAFT)).toBe(false);
    const out: string[] = [];
    await runCli(["check"], sys, { out: (t) => void out.push(t), err: (t) => void out.push(t) });
    expect(out.join("\n")).toContain("alice/my-kit");
  });

  test("保存前取消：没有动 GitHub；重新运行接着保存，不用重新选", async () => {
    const sys = simulatedMachine("new", 0);
    const first = await init(sys, ["", "", "n"]);
    expect(first.code).toBe(0);
    expect(first.text).toContain("没有保存。选好的内容留在本机");
    expect(wroteToGitHub(sys)).toBe(false);

    const second = await init(sys, ["", ""], "");
    expect(second.text).toContain("上次的清单还没保存（软件 1 项）。");
    expect(second.code).toBe(0);
    expect(await savedKit(sys)).toContain("snipaste");
  });

  test("仓库里已有不同的清单：直接回车不替换，回答 y 才替换", async () => {
    const sys = simulatedMachine("new", 0);
    await init(sys, ["", "", ""]);
    const old = "schema_version: 1\n";
    await sys.exec("gh", ["api", "repos/alice/my-kit/contents/kit.yaml"], { stdin: JSON.stringify({ content: Buffer.from(old).toString("base64") }) });
    const kept = await init(sys, ["", ""]);
    expect(kept.text).toContain("会替换仓库里的旧清单");
    expect(await savedKit(sys)).toBe(old);
    expect((await init(sys, ["", "y"], "")).code).toBe(0);
    expect(await savedKit(sys)).toContain("snipaste");
  });

  test("清单和仓库里的一样：说明没有变化，不写入；仍然可以换账号保存", async () => {
    const sys = simulatedMachine("new", 0);
    await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
    await exec(sys, "auth", "login");
    await init(sys, ["", ""]);
    const before = sys.execCalls.length;
    const same = await init(sys, ["", ""]);
    expect(same.code).toBe(0);
    expect(same.text).toContain("✓ 清单没有变化：https://github.com/alice/my-kit\n回车结束，s 换账号：");
    expect(same.text).not.toContain("回车保存");
    expect(same.text).not.toContain("已保存");
    expect(sys.execCalls.slice(before).some((c) => c.args.includes("--method"))).toBe(false);
    expect(await sys.exists(DRAFT)).toBe(false);

    const other = await init(sys, ["", "s", ""]);
    expect(other.text).toContain("保存到 bob/my-kit（私有仓库，新建）\n软件 2 项");
    expect(other.text).toContain("✓ 已保存：https://github.com/bob/my-kit");
  });

  describe("软件设置", () => {
    const ZED = "C:\\Users\\demo\\AppData\\Roaming\\Zed\\settings.json";
    const machine = async (repos: Parameters<typeof simulatedMachine>[2] = new Map()) => {
      const sys = simulatedMachine("new", 0, repos);
      await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
      await exec(sys, "auth", "login");
      await sys.writeFile(ZED, '{"theme": "One Dark", "ui_font_size": 16, "proxy": "SECRET"}');
      return { sys, repos };
    };

    test("和清单一起保存，只存允许的设置项；没变化时直接说明；改了设置会提醒替换", async () => {
      const { sys, repos } = await machine();
      const { code, text } = await init(sys, ["", ""]);
      expect(code).toBe(0);
      expect(text).toContain("软件 2 项，软件设置 1 项");
      const repo = repos.get("alice/my-kit")!;
      expect(JSON.parse(repo.settings!)).toEqual({ schema_version: 1, apps: [{ app: "zed", platform: "windows", files: { "settings.json": { theme: "One Dark", ui_font_size: 16 } } }] });
      expect(repo.settings).not.toContain("SECRET");
      expect(repo.file).not.toContain("zed");

      expect((await init(sys, ["", ""])).text).toContain("✓ 清单没有变化");

      await sys.writeFile(ZED, '{"theme": "Ayu", "ui_font_size": 16}');
      const changed = await init(sys, ["", "y"]);
      expect(changed.text).toContain("会替换仓库里的旧清单");
      expect(repo.settings).toContain("Ayu");
    });

    test("都不勾选：仓库里没有时不写空的，已有时清空", async () => {
      const { sys, repos } = await machine();
      // 第二页是设置，按空格取消勾选
      await init(sys, ["", ""], "\r \r");
      expect(repos.get("alice/my-kit")!.settings).toBeUndefined();
      await init(sys, ["", ""], "\r\r");
      expect(repos.get("alice/my-kit")!.settings).toContain("One Dark");
      await init(sys, ["", "y"], "\r \r");
      expect(JSON.parse(repos.get("alice/my-kit")!.settings!).apps).toEqual([]);
    });

    test("以前只存过清单：加上设置不算替换", async () => {
      const { sys, repos } = await machine();
      await init(sys, ["", ""], "\r \r");
      const { text } = await init(sys, ["", ""]);
      expect(text).not.toContain("会替换");
      expect(repos.get("alice/my-kit")!.settings).toContain("One Dark");
    });

    test("本机没有可以同步的设置：不动仓库里的", async () => {
      const { sys, repos } = await machine();
      await init(sys, ["", ""]);
      await sys.removeFile(ZED);
      expect((await init(sys, ["", ""], "\r")).text).toContain("✓ 清单没有变化");
      expect(repos.get("alice/my-kit")!.settings).toContain("One Dark");
    });

    test("没保存就退出：重新运行时设置也接着保存", async () => {
      const { sys, repos } = await machine();
      await init(sys, ["", "n"]);
      const again = await init(sys, ["", ""], "");
      expect(again.text).toContain("上次的清单还没保存（软件 2 项，软件设置 1 项）。");
      expect(repos.get("alice/my-kit")!.settings).toContain("One Dark");
    });
  });

  test("仓库名被别的仓库占用：换一个名字", async () => {
    const sys = simulatedMachine("new", 0);
    await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
    await exec(sys, "auth", "login");
    await sys.exec("gh", ["api", "user/repos"], { stdin: JSON.stringify({ name: "my-kit", description: "别的" }) });
    const { code, text } = await init(sys, ["", "a b", "kit2", ""]);
    expect(code).toBe(0);
    expect(text).toContain("alice/my-kit 已经存在，而且不是 kitport 的仓库。");
    expect(text).toContain("✓ 已保存：https://github.com/alice/kit2");
  });

  test("一开始就取消、勾选时取消、什么都不选：不留草稿，不登录", async () => {
    for (const [answers, keys] of [[["n"], ""], [[""], "q"], [[""], "a\ra\r"]] as [string[], string][]) {
      const sys = simulatedMachine("nvm", 0);
      expect((await init(sys, answers, keys)).code).toBe(0);
      expect(await sys.exists(DRAFT)).toBe(false);
      expect(sys.execCalls.some((c) => c.command === "gh")).toBe(false);
    }
  });

  test("连不上 GitHub：扫描前就停；不是终端时不能运行", async () => {
    const sys = simulatedMachine("new", 0);
    sys.httpRequest = async () => ({ ok: false, error: "x", errorKind: "timeout" });
    expect(await init(sys, [], "")).toMatchObject({ code: 1, text: expect.stringContaining("无法访问 GitHub") });
    expect(sys.execCalls.some((c) => c.command === "winget")).toBe(false);
    const err: string[] = [];
    expect(await runCli(["init"], simulatedMachine("new", 0), { out: () => {}, err: (t) => void err.push(t) })).toBe(1);
    expect(err[0]).toContain("要在终端里勾选");
  });

  test("软件没扫描出来：说明原因并停下，不存成空的清单", async () => {
    const sys = simulatedMachine("new", 0);
    const { exec: run } = sys;
    sys.exec = (command, args = [], options) =>
      command === "powershell" || args[0] === "export" ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "坏了" }) : run(command, args, options);
    const { code, text } = await init(sys, [""], "");
    expect(code).toBe(1);
    expect(text).toContain("无法读取已安装的软件（winget export 失败");
    expect(wroteToGitHub(sys)).toBe(false);
  });

  test("gh 装不上：说明原因，选好的内容留在本机", async () => {
    const sys = simulatedMachine("new", 0);
    const { exec: run } = sys;
    sys.exec = (command, args = [], options) =>
      args.includes("GitHub.cli") ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "网络断了" }) : run(command, args, options);
    const { code, text } = await init(sys, ["", ""]);
    expect(code).toBe(1);
    expect(text).toContain("✗ gh：网络断了");
    expect(await sys.exists(DRAFT)).toBe(true);
  });

  // 用户反馈（2026-12-22）：想存到另一个账号，但总是显示同一个
  test("换账号：登录另一个，存到新账号下，原来那份不动；之后能直接换回来", async () => {
    const repos = new Map([["alice/my-kit", { description: "我的开发环境清单（由 kitport 创建）", file: "schema_version: 1\n" }]]);
    const sys = simulatedMachine("new", 0, repos);
    const { code, text } = await init(sys, ["", "", "s", ""]);
    expect(code).toBe(0);
    expect(text).toContain("保存到 alice/my-kit（私有仓库，已有）");
    expect(text).toContain("浏览器里登录着 alice 时，用无痕窗口打开：\nhttps://github.com/login/device\n");
    expect(text).toContain("✓ 已换成 bob");
    expect(text).toContain("✓ 已保存：https://github.com/bob/my-kit");
    expect(repos.get("alice/my-kit")!.file).toBe("schema_version: 1\n");

    const back = await init(sys, ["", "s", "1", "n"]);
    expect(back.text).toContain("换成哪个账号？\n1. alice\n2. 登录另一个账号");
    expect(back.text).toContain("✓ 已换成 alice");
    expect(repos.get("alice/my-kit")!.file).toBe("schema_version: 1\n");
  });

  test("换账号没有换成：说明原因，仍然用原来的账号", async () => {
    // 浏览器里登录的还是同一个账号
    const same = await init(simulatedMachine("new", 0, new Map(), ["alice"]), ["", "", "s", "n"]);
    expect(same.text).toContain("现在还是 alice，没有换。");
    expect(same.text).toContain("没有保存。");

    const sys = simulatedMachine("new", 0);
    const { exec: run } = sys;
    sys.exec = async (command, args = [], options) => {
      const res = await run(command, args, options);
      return command === "gh" && args[1] === "status" ? { ...res, stdout: res.stdout.replace("(keyring)", "(GH_TOKEN)") } : res;
    };
    expect((await init(sys, ["", "", "s", "n"])).text).toContain("环境变量 GH_TOKEN 里的账号");
  });
});
