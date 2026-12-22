import { describe, expect, test } from "bun:test";
import { simulatedMachine, type FakeRepos } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";

const DESCRIPTION = "我的开发环境清单（由 kitport 创建）";
const KIT = `schema_version: 1
packages:
  jq: { winget: jqlang.jq }
  snipaste: { winget: "9P1WXPKB68KX" }
runtimes:
  node: "20.11.0"
  python: "3.12"
`;
const kits = (...names: string[]): FakeRepos => new Map(names.map((n) => [`alice/${n}`, { description: DESCRIPTION, file: KIT }]));

async function sync(sys: ReturnType<typeof simulatedMachine>, args: string[] = [], answers?: string[]) {
  const lines: string[] = [];
  const say = (t: string) => void lines.push(t);
  const ask = async (prompt: string) => (say(prompt), answers?.shift() ?? "");
  const code = await runCli(["sync", ...args], sys, { out: say, err: say, ask, isInteractive: () => answers !== undefined });
  return { code, text: lines.join("\n") };
}
/** 已经装好 gh 并登录的电脑 */
async function loggedIn(scenario: string, repos?: FakeRepos) {
  const sys = simulatedMachine(scenario, 0, repos);
  await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
  await sys.exec("gh", ["auth", "login"]);
  return sys;
}
const installs = (sys: ReturnType<typeof simulatedMachine>) =>
  sys.execCalls.filter((c) => c.args[0] === "install").map((c) => (c.command === "winget" ? c.args[c.args.indexOf("--id") + 1]! : c.args.slice(1).join(" ")));

describe("第一次 kp sync", () => {
  test("新电脑：登录后自动找到清单，只问一次就装好；商店软件已有的跳过", async () => {
    const sys = simulatedMachine("new", 0, kits("my-kit"));
    const { code, text } = await sync(sys, [], ["", ""]);
    expect(code).toBe(0);
    expect(text).toContain("你的清单在 GitHub 私有仓库里，要先登录，需要安装：gh");
    expect(text).toContain("✓ 找到你的清单 alice/my-kit（2026-12-22 更新）");
    expect(installs(sys)).toEqual(["GitHub.cli", "jdx.mise", "node@20.11.0", "python@3.12", "jqlang.jq"]);
    // 之后不写地址也能检查
    expect(JSON.parse(await sys.readFile("C:\\Users\\demo\\.kitport\\state.json")).lastManifest).toBe("github:alice/my-kit");
    expect((await sync(sys, [], [])).text).toContain("本机已经和清单一致");
  });

  test("版本已经用 nvm 装好：不重装，也不接管", async () => {
    const sys = await loggedIn("nvm", kits("my-kit"));
    expect((await sync(sys, ["--yes"])).code).toBe(0);
    expect(installs(sys)).toEqual(["GitHub.cli", "jdx.mise", "python@3.12", "jqlang.jq"]);
  });

  test("有几份清单：让用户选，选过的下次直接用；不能提问时说明怎么写", async () => {
    const sys = await loggedIn("new", kits("my-kit", "kit2"));
    expect(await sync(sys, ["--yes"])).toMatchObject({ code: 1, text: expect.stringContaining("例如 kp apply alice/") });
    const cancelled = await sync(sys, [], [""]);
    expect(cancelled).toMatchObject({ code: 0, text: expect.stringContaining("已取消") });
    const picked = await sync(sys, [], ["9", "2", "n"]);
    expect(picked.text).toContain("没看懂「9」");
    expect(picked.text).toContain("✓ 找到你的清单 alice/kit2");
    expect((await sync(sys, [], ["n"])).text).toContain("✓ 找到你的清单 alice/kit2");
  });

  test("没有清单：说明两种可能，不改动", async () => {
    const sys = await loggedIn("new");
    const { code, text } = await sync(sys, ["--yes"]);
    expect(code).toBe(1);
    expect(text).toContain("账号 alice 下没有找到 kitport 清单");
    expect(text).toContain("运行 kp init");
  });

  test("不能提问又没登录：说明怎么登录", async () => {
    const { code, text } = await sync(simulatedMachine("new", 0, kits("my-kit")), ["--yes"]);
    expect(code).toBe(1);
    expect(text).toContain("请先运行 gh auth login，再重新运行 kp sync");
  });

  test("--dry-run 不装 gh、不登录、不安装", async () => {
    const sys = simulatedMachine("new", 0, kits("my-kit"));
    expect((await sync(sys, ["--dry-run"])).text).toContain("还没有登录 GitHub");
    expect(installs(sys)).toEqual([]);
    await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
    await sys.exec("gh", ["auth", "login"]);
    const { code, text } = await sync(sys, ["--dry-run"]);
    expect(code).toBe(0);
    expect(text).toContain("预览，不会改动本机");
    expect(installs(sys)).toEqual(["GitHub.cli"]);
  });

  test("连不上 GitHub：提示重新运行 kp sync", async () => {
    const sys = simulatedMachine("new", 0, kits("my-kit"));
    sys.httpRequest = async () => ({ ok: false, error: "x", errorKind: "timeout" });
    expect(await sync(sys, ["--yes"])).toMatchObject({ code: 1, text: expect.stringContaining("重新运行 kp sync") });
  });

  test("有一项失败：让用户重新运行 kp sync，而不是会重装已有版本的 kp apply", async () => {
    const { code, text } = await sync(await loggedIn("fail", kits("my-kit")), ["--yes"]);
    expect(code).toBe(1);
    expect(text).toContain("处理好后重新运行 kp sync");
  });

  test("企业账号名带下划线也能读清单", async () => {
    const sys = await loggedIn("new", new Map([["alice_corp/my-kit", { description: DESCRIPTION, file: KIT }]]));
    expect((await sync(sys, ["--dry-run"])).code).toBe(0);
  });

  test("电脑上原来登录的是别的账号：可以换账号再找；用过的不再问", async () => {
    const both = new Map([...kits("my-kit"), ["bob/my-kit", { description: DESCRIPTION, file: KIT }]]);
    const sys = await loggedIn("new", both);
    const first = await sync(sys, [], ["s", "", ""]);
    expect(first.text).toContain("用 alice/my-kit 这份清单？");
    expect(first.text).toContain("✓ 找到你的清单 bob/my-kit");
    expect(first.code).toBe(0);
    expect((await sync(sys, [], [])).text).not.toContain("这份清单？");
  });

  test("当前账号下没有清单：可以换账号；直接回车就停下", async () => {
    const repos: FakeRepos = new Map([["bob/my-kit", { description: DESCRIPTION, file: KIT }]]);
    expect((await sync(await loggedIn("new", repos), [], [""])).code).toBe(1);
    const { code, text } = await sync(await loggedIn("new", repos), [], ["y", "", ""]);
    expect(code).toBe(0);
    expect(text).toContain("✓ 找到你的清单 bob/my-kit");
  });
});
