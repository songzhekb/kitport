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

  describe("仓库里已有清单：合并", () => {
    const setKit = (sys: ReturnType<typeof simulatedMachine>, text: string) =>
      sys.exec("gh", ["api", "repos/alice/my-kit/contents/kit.yaml"], { stdin: JSON.stringify({ content: Buffer.from(text).toString("base64") }) });

    test("本机没有的保留，没有的新增，同一项换成本机的；保存前逐项说明，回答 n 不保存", async () => {
      const sys = simulatedMachine("nvm", 0);
      await init(sys, ["", "", ""]);
      const node = /node: "([^"]+)"/.exec((await savedKit(sys))!)![1]!;
      const old = 'schema_version: 1\nextends: github:team/kit\n\npackages:\n  git: { winget: Git.Git }\n  my-snipaste: { winget: 9p1wxpkb68kx, cask: snipaste }\n\nruntimes:\n  java: "17"\n  node: "18"\n';
      await setKit(sys, old);
      const kept = await init(sys, ["", "n"]);
      expect(kept.text).toContain(`新增 2 项：GitHub CLI、node ${node}`);
      expect(kept.text).toContain("其余 4 项不变");
      expect(kept.text).not.toContain("替换");
      expect(await savedKit(sys)).toBe(old);

      expect((await init(sys, ["", ""], "")).code).toBe(0);
      const saved = (await savedKit(sys))!;
      for (const line of ["extends:", "github:team/kit", "git: { winget: Git.Git }", "cask: snipaste", 'java: "17"', `node: ["18", "${node}"]`]) expect(saved).toContain(line);
      expect(saved.match(/snipaste:/g)).toHaveLength(1);
      expect((await init(sys, ["", ""])).text).toContain("✓ 清单没有变化");
    });

    test("取消勾选本机有的：直接从仓库里删除；同时有其他电脑存的不受影响", async () => {
      const sys = simulatedMachine("new", 0);
      await init(sys, ["", "", ""]);
      await init(sys, ["", ""]);
      await setKit(sys, `${await savedKit(sys)}  git: { winget: Git.Git }\n`);
      // 第一行是 GitHub CLI
      await init(sys, ["", "n"], " \r");
      // 没保存就退出，接着保存时仍然记得取消勾选了什么
      const { text } = await init(sys, ["", ""], "");
      expect(text).toContain("保存到 alice/my-kit（私有仓库，已有）\n删除 1 项：GitHub CLI\n其余 2 项不变\n");
      const saved = (await savedKit(sys))!;
      expect(saved).not.toContain("github.cli");
      for (const id of ["snipaste", "Git.Git"]) expect(saved).toContain(id);
    });

    test("按 d 删除其他电脑存的：只在有这类内容时出现；取消不删；没有别的变化时也能删", async () => {
      const sys = simulatedMachine("new", 0);
      await init(sys, ["", "", ""]);
      expect((await init(sys, ["", ""])).text).not.toContain("d 删除");
      await setKit(sys, `${await savedKit(sys)}  git: { winget: Git.Git }\n\nruntimes:\n  java: "17"\n`);
      const kept = await init(sys, ["", "d", ""], "\r q");
      expect(kept.text).toContain("✓ 清单没有变化：https://github.com/alice/my-kit\n回车结束，d 删除其他内容，s 换账号：");
      expect(await savedKit(sys)).toContain("Git.Git");

      const { text } = await init(sys, ["", "d", ""], "\r \r");
      expect(text).toContain("删除 1 项：Git\n其余 3 项不变\n回车保存，n 取消，d 删除其他内容，s 换账号：");
      expect(await savedKit(sys)).not.toContain("Git.Git");
      expect(await savedKit(sys)).toContain('java: "17"');
    });

    test("清单里有两个版本：同步后电脑原来的默认版本不变，检查也算正常；自己装的不动", async () => {
      const run = async (sys: ReturnType<typeof simulatedMachine>, ...args: string[]) => {
        const lines: string[] = [];
        const say = (t: string) => void lines.push(t);
        return { code: await runCli(args, sys, { out: say, err: say }), text: lines.join("\n") };
      };
      const kitText = 'schema_version: 1\nruntimes:\n  node: ["18.1.0", "20.11.0"]\n';
      // 默认版本由 kitport 管理，是 20
      const managed = simulatedMachine("new", 0);
      await init(managed, ["", "", ""]);
      await managed.exec("winget", ["install", "--id", "jdx.mise"]);
      await managed.exec("mise", ["use", "--global", "node@20.11.0"]);
      await managed.writeUserEnv("Path", "C:\\Users\\demo\\AppData\\Local\\mise\\shims", "ExpandString");
      await managed.refreshPath();
      await setKit(managed, kitText);
      const before = managed.execCalls.length;
      expect((await run(managed, "sync", "--yes")).code).toBe(0);
      const uses = managed.execCalls.slice(before).filter((c) => c.command === "mise" && c.args[0] === "use").map((c) => c.args.at(-1));
      expect(uses).toEqual(["node@20.11.0"]);
      expect(managed.execCalls.slice(before).some((c) => c.command === "mise" && c.args.includes("node@18.1.0"))).toBe(true);
      expect((await run(managed, "check")).code).toBe(0);

      const nvm = simulatedMachine("nvm", 0);
      await init(nvm, ["", "", ""]);
      await setKit(nvm, kitText);
      const own = await run(nvm, "sync", "--yes");
      expect(own.text).toContain("没有安装 node 18.1.0：本机的同类环境是你自己装的，不改动");
      expect(nvm.execCalls.some((c) => c.command === "mise" && c.args[0] === "install")).toBe(false);
      expect((await run(nvm, "check")).code).toBe(0);
    });

    test("手写的注释会丢时提醒；没有变化时原样不动；看不懂时不覆盖", async () => {
      const sys = simulatedMachine("new", 0);
      await init(sys, ["", "", ""]);
      await init(sys, ["", ""]);
      const commented = `# 我的清单\n${await savedKit(sys)}`;
      await setKit(sys, commented);
      expect((await init(sys, ["", ""])).text).toContain("✓ 清单没有变化");
      expect(await savedKit(sys)).toBe(commented);

      await setKit(sys, "# 我的清单\nschema_version: 1\n");
      expect((await init(sys, ["", "n"])).text).toContain("手写的注释不会保留");

      const newer = "schema_version: 2\n";
      await setKit(sys, newer);
      const res = await init(sys, [""], "");
      expect(res).toMatchObject({ code: 1, text: expect.stringContaining("看不懂仓库里的 kit.yaml，没有保存") });
      expect(await savedKit(sys)).toBe(newer);
    });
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

    test("和清单一起保存，只存允许的设置项；没变化时直接说明；改了设置会说明更新了什么", async () => {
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
      const changed = await init(sys, ["", ""]);
      expect(changed.text).toContain("更新 1 项：Zed 的设置\n其余 2 项不变");
      expect(repo.settings).toContain("Ayu");
    });

    test("都不勾选：仓库里没有时不写空的，已有时删除", async () => {
      const { sys, repos } = await machine();
      // 第二页是设置，按空格取消勾选
      await init(sys, ["", ""], "\r \r");
      expect(repos.get("alice/my-kit")!.settings).toBeUndefined();
      await init(sys, ["", ""], "\r\r");
      expect((await init(sys, ["", ""], "\r \r")).text).toContain("删除 1 项：Zed 的设置\n其余 2 项不变");
      expect(JSON.parse(repos.get("alice/my-kit")!.settings!).apps).toEqual([]);
      // 以后别的电脑又存了一样的，本机要能还原
      expect(await sys.readFile("C:\\Users\\demo\\.kitport\\synced-settings.json")).not.toContain("zed");
    });

    test("两台电脑存到同一份清单：各自的设置都在；存完后同步，能还原另一台的", async () => {
      const { sys: first, repos } = await machine();
      await init(first, ["", ""]);
      const { sys: second } = await machine(repos);
      await second.removeFile(ZED);
      await second.writeFile("C:\\Users\\demo\\AppData\\Roaming\\obsidian\\obsidian.json", JSON.stringify({ vaults: { a: { path: "C:\\notes" } } }));
      await second.writeFile("C:\\notes\\.obsidian\\appearance.json", '{"baseFontSize": 18}');
      const { text } = await init(second, ["", ""]);
      expect(text).toContain("新增 1 项：Obsidian（笔记库 notes）的设置");
      const apps = JSON.parse(repos.get("alice/my-kit")!.settings!).apps;
      expect(apps.map((a: { app: string }) => a.app)).toEqual(["zed", "obsidian"]);

      // 第二台没有还原过 Zed，不能记成已经同步过
      const synced = JSON.parse(await second.readFile("C:\\Users\\demo\\.kitport\\synced-settings.json"));
      expect(JSON.stringify(synced)).toContain("obsidian");
      expect(JSON.stringify(synced)).not.toContain("zed");
      await runCli(["sync", "--yes"], second, { out: () => {}, err: () => {} });
      expect(await second.readFile(ZED)).toContain("One Dark");
    });

    test("看不懂仓库里的设置：不覆盖", async () => {
      const { sys, repos } = await machine();
      await init(sys, ["", ""]);
      repos.get("alice/my-kit")!.settings = '{"schema_version": 2}';
      expect(await init(sys, [""])).toMatchObject({ code: 1, text: expect.stringContaining("看不懂仓库里的 settings.json") });
      expect(repos.get("alice/my-kit")!.settings).toBe('{"schema_version": 2}');
    });

    test("以前只存过清单：加上设置算新增", async () => {
      const { sys, repos } = await machine();
      await init(sys, ["", ""], "\r \r");
      const { text } = await init(sys, ["", ""]);
      expect(text).toContain("新增 1 项：Zed 的设置");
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
