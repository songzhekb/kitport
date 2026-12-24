import { describe, expect, test } from "bun:test";
import { formatBundle, formatStored, readLastManifest, readSyncedKit, saveInitChoices, saveLastManifest, saveSyncedKit } from "@kitport/core";
import { simulatedMachine, type FakeRepos } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";
import { fakeScreen } from "./fake-screen.ts";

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

const [FILE, GITHUB] = ["1", "2"];
/** 没有画面的终端。「要做什么？」选还原，place 回答「清单保存在哪里？」，answers 只写后面的回答 */
async function sync(sys: ReturnType<typeof simulatedMachine>, args: string[] = [], answers?: string[], place = GITHUB) {
  const lines: string[] = [];
  const say = (t: string) => void lines.push(t);
  const ask = async (prompt: string) => {
    const title = lines.at(-1);
    say(prompt);
    if (title?.startsWith("要做什么？")) return "2";
    return title?.startsWith("清单保存在哪里？") ? place : (answers?.shift() ?? "");
  };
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

const offline = (sys: ReturnType<typeof simulatedMachine>) => {
  const { httpRequest } = sys;
  sys.httpRequest = async (url, options) => (url.includes("github") ? { ok: false, error: "x", errorKind: "timeout" } : httpRequest(url, options));
};

describe("第一次 kp sync", () => {
  test("新电脑：登录后自动找到清单，只问一次就装好；商店软件已有的跳过", async () => {
    const sys = simulatedMachine("new", 0, kits("my-kit"));
    const { code, text } = await sync(sys, [], ["", ""]);
    expect(code).toBe(0);
    expect(text).toContain("读取清单要登录 GitHub，要先安装 gh");
    expect(text).toContain("✓ 找到你的清单 alice/my-kit（2026-12-22 更新）");
    expect(installs(sys)).toEqual(["GitHub.cli", "jdx.mise", "node@20.11.0", "python@3.12", "jqlang.jq"]);
    // 之后不写地址也能检查
    expect(JSON.parse(await sys.readFile("C:\\Users\\demo\\.kitport\\state.json")).lastManifest).toBe("github:alice/my-kit");
    expect((await sync(sys, [], [])).text).toContain("软件和开发环境都已装好");
  });

  test("版本已经用 nvm 装好：不重装，也不接管", async () => {
    const sys = await loggedIn("nvm", kits("my-kit"));
    expect((await sync(sys, ["--yes"])).code).toBe(0);
    expect(installs(sys)).toEqual(["GitHub.cli", "jdx.mise", "python@3.12", "jqlang.jq"]);
  });

  test("有几份清单：让用户选，选过的下次直接用；不能提问时说明怎么写", async () => {
    const sys = await loggedIn("new", kits("my-kit", "kit2"));
    expect(await sync(sys, ["--yes"])).toMatchObject({ code: 1, text: expect.stringContaining("例如 kp apply alice/") });
    const cancelled = await sync(sys, [], ["n"]);
    expect(cancelled).toMatchObject({ code: 0, text: expect.stringContaining("已取消") });
    const quit = await sync(sys, [], ["9", "2", "n"]);
    expect(quit.text).toContain("没看懂「9」");
    expect(quit.text).toContain("✓ 找到你的清单 alice/kit2");
    expect(quit.text).toContain("已取消");
    // 取消的不算用过，还让用户选
    const picked = await sync(sys, [], ["2", "", ""]);
    expect(picked).toMatchObject({ code: 0, text: expect.stringContaining("用哪份清单？") });
    const again = await sync(sys, [], []);
    expect(again.text).toContain("✓ 找到你的清单 alice/kit2");
    expect(again.text).not.toContain("用哪份清单？");
  });

  test("没有清单：说明两种可能，不改动", async () => {
    const sys = await loggedIn("new");
    const { code, text } = await sync(sys, ["--yes"]);
    expect(code).toBe(1);
    expect(text).toContain("账号 alice 下没有找到 kitport 清单");
    expect(text).toContain("第一次使用：运行 kp sync，选「保存」");
  });

  test("不能提问又没登录：说明怎么登录", async () => {
    const sys = simulatedMachine("new", 0, kits("my-kit"));
    // 没有上次的清单：不为了找它去装 gh
    const first = await sync(sys, ["--yes"]);
    expect(first).toEqual({ code: 1, text: "请写明清单文件，例如 kp sync D:\\kitport.json；或先运行一次 kp sync 选择。" });
    expect(installs(sys)).toEqual([]);

    await saveLastManifest(sys, "github:alice/my-kit");
    const { code, text } = await sync(sys, ["--yes"]);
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
    await saveLastManifest(sys, "github:alice/my-kit");
    offline(sys);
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

  test("电脑上原来登录的是别的账号：只有一份清单时直接用；加 --choose 可以换账号再找；用过的不再问", async () => {
    const both = new Map([...kits("my-kit"), ["bob/my-kit", { description: DESCRIPTION, file: KIT }]]);
    const auto = await sync(await loggedIn("new", both), [], ["n"]);
    expect(auto.text).toContain("✓ 找到你的清单 alice/my-kit");
    for (const page of ["清单保存在哪里？", "用哪份清单？"]) expect(auto.text).not.toContain(page);

    const sys = await loggedIn("new", both);
    const first = await sync(sys, ["--choose"], ["2", "", ""]);
    expect(first.text).toContain("用哪份清单？\n1. alice/my-kit  2026-12-22 更新\n2. 其他 GitHub 账号");
    expect(first.text).toContain("✓ 找到你的清单 bob/my-kit");
    expect(first.code).toBe(0);
    expect((await sync(sys, [], [])).text).not.toContain("用哪份清单？");
  });

  test("当前账号下没有清单：可以换账号；直接回车就停下", async () => {
    const repos: FakeRepos = new Map([["bob/my-kit", { description: DESCRIPTION, file: KIT }]]);
    expect((await sync(await loggedIn("new", repos), [], [""])).code).toBe(1);
    const { code, text } = await sync(await loggedIn("new", repos), [], ["y", "", ""]);
    expect(code).toBe(0);
    expect(text).toContain("✓ 找到你的清单 bob/my-kit");
  });
});

describe("清单保存在文件里", () => {
  const DOCS = "C:\\Users\\demo\\Documents\\kitport.json";
  /** 用户在窗口里选、或直接写的位置，kp 自己不会去找 */
  const PICKED = "D:\\备份\\kitport.json";
  /** 浏览器下载的位置，kp 会自己找；以后可能被删掉，所以「文档」里另存一份 */
  const DOWNLOADED = "C:\\Users\\demo\\Downloads\\kitport.json";
  const ZED = "C:\\Users\\demo\\AppData\\Roaming\\Zed\\settings.json";
  const bundle = (savedAt: string, kit = KIT) =>
    formatBundle({ kit, settings: formatStored([{ app: "zed", platform: "windows", files: { "settings.json": { theme: "One Dark" } } }]) }, new Date(savedAt));
  const NEW = bundle("2026-12-20T00:00:00Z");
  const OLD = bundle("2026-11-01T00:00:00Z", "schema_version: 1\npackages:\n  git: { winget: Git.Git }\n");

  /** 只装了 Zed 的新电脑，files 是电脑里的文件；picks 是在窗口里依次选了什么，空字符串是取消。titles 记下窗口标题 */
  async function withFiles(files: Record<string, string>, ...picks: string[]) {
    const sys = simulatedMachine("new", 0, kits("my-kit"));
    await sys.exec("winget", ["install", "--id", "ZedIndustries.Zed"]);
    // 后面只看 kp 装了什么
    sys.execCalls.length = 0;
    for (const [path, text] of Object.entries(files)) await sys.writeFile(path, text);
    const titles: (string | undefined)[] = [];
    const { exec } = sys;
    sys.exec = async (command, args = [], options) => {
      if (!args.join(" ").includes("OpenFileDialog")) return exec(command, args, options);
      titles.push(options?.env?.KITPORT_PICK_TITLE);
      return { exitCode: 0, stdout: `${picks.shift()!}\r\n`, stderr: "" };
    };
    return { sys, titles };
  }

  test.each([
    ["在「下载」里：不问在哪里，「文档」里留一份，删掉原来的也能 kp check", DOWNLOADED, DOCS],
    ["在别处选的：以后就用那一份，不另外存", PICKED, PICKED],
  ])("装好软件、还原设置，不用 GitHub。%s", async (_, path, kept) => {
    const { sys, titles } = await withFiles({ [path]: NEW }, ...(path === PICKED ? [PICKED] : []));
    const urls: string[] = [];
    const { httpRequest } = sys;
    sys.httpRequest = (url, options) => (urls.push(url), httpRequest(url, options));
    const { code, text } = await sync(sys, [], ["", ""], FILE);
    expect(code).toBe(0);
    expect(text.includes("清单保存在哪里？")).toBe(path === PICKED);
    expect(titles).toHaveLength(path === PICKED ? 1 : 0);
    expect(text).toContain(`✓ ${path === PICKED ? "已读取" : "在「下载」里找到清单"} kitport.json（2026-12-20 00:00 保存）`);
    expect(installs(sys)).toEqual(["jdx.mise", "node@20.11.0", "python@3.12", "jqlang.jq"]);
    expect(await sys.readFile(ZED)).toContain("One Dark");
    // 只检测过有没有装 gh、有没有登录
    expect(sys.execCalls.filter((c) => c.command === "gh" && c.args[0] !== "--version" && c.args.slice(0, 2).join(" ") !== "auth status")).toEqual([]);
    expect(urls.filter((u) => u.includes("/repos/"))).toEqual([]);

    expect(await readLastManifest(sys)).toBe(kept);
    // 本机的变化都没有选过，内容不变
    expect(await sys.readFile(kept)).toBe(NEW);
    expect(await sys.exists(DOCS)).toBe(kept === DOCS);
    if (path !== kept) await sys.removeFile(path);
    const lines: string[] = [];
    expect(await runCli(["check"], sys, { out: (t) => void lines.push(t), err: (t) => void lines.push(t) })).toBe(0);
    expect(lines.join("\n")).toContain("kitport.json");
  });

  test("选错文件：说明并重新选，原因写在窗口标题里", async () => {
    const { sys, titles } = await withFiles({ "D:\\a.json": "{}", [PICKED]: NEW }, "D:\\a.json", PICKED);
    const { code, text } = await sync(sys, [], ["", ""], FILE);
    expect(code).toBe(0);
    expect(text).toContain("✗ 这不是 kp 保存的清单文件。");
    expect(titles).toEqual(["选择 kitport.json", "这不是 kp 保存的清单文件，请重新选择"]);
  });

  test.each([
    ["取消选文件", PICKED, "", [["清单保存在哪里？", "\r"]]],
    ["在还原那一页取消", PICKED, PICKED, [["清单保存在哪里？", "\r"], ["选择要还原的内容", "q"]]],
    ["用「下载」里的，在还原那一页取消", DOWNLOADED, undefined, [["选择要还原的内容", "q"]]],
  ] as [string, string, string | undefined, [string, string][]][])("%s：本机没有改动，记住的清单不变", async (_, path, pick, pages) => {
    const { sys } = await withFiles({ [path]: NEW }, ...(pick === undefined ? [] : [pick]));
    const before = await readLastManifest(sys);
    const { code, text, frames } = await onScreen(sys, pages.map(([, keys]) => keys));
    expect(frames.map((f) => f.split("\n")[0]!.trim())).toEqual(pages.map(([title]) => title));
    expect(installs(sys)).toEqual([]);
    expect([await sys.exists(DOCS), await sys.exists(ZED)]).toEqual([false, false]);
    expect(await readLastManifest(sys)).toBe(before);
    expect(text.trimEnd().endsWith("已取消，本机没有改动。")).toBe(true);
    expect(code).toBe(0);
  });

  test("选的比上次用的旧：停下来问，默认重新选；仍然使用时不覆盖「文档」里较新的；--yes 用上次的文件，不弹窗", async () => {
    const old = "D:\\old.json";
    const { sys, titles } = await withFiles({ [DOWNLOADED]: NEW, [old]: OLD }, old, DOWNLOADED, old, old);
    expect((await onScreen(sys, ["\r"])).text).not.toContain("用的旧");

    // 没有新文件、本机也没有变化：可以自己选文件
    // 重新选了「下载」里那份，和本机一样，还是停在最后一页
    const again = await onScreen(sys, ["o", "\r", "\r"]);
    expect(again.frames).toEqual([
      ["  没有找到新的清单文件", "  没有新的变化。收到了新文件的话，按 o 选择", "  回车 结束   o 选择文件   c 切换同步方式"].join("\n"),
      ["  这份清单比本机上次用的旧", "❯ ● 重新选择文件   上次用的是 2026-12-20 00:00 保存的", "  ○ 仍然使用这份   2026-11-01 00:00 保存", "", "  回车 下一步   ↑↓ 选择   q 取消"].join("\n"),
      ["  没有新的变化", "  回车 结束   c 切换同步方式"].join("\n"),
    ]);
    expect(titles).toHaveLength(2);
    expect(await readLastManifest(sys)).toBe(DOCS);

    expect((await onScreen(sys, ["o", "q"])).text.trimEnd()).toEndWith("已取消，本机没有改动。");
    expect(await readLastManifest(sys)).toBe(DOCS);

    const kept = await onScreen(sys, ["o", ["仍然使用这份"], "\r"]);
    expect(kept.frames[2]).toMatch(/\n+  还原到本机\n❯ ● Git +/);
    expect(installs(sys)).toContain("Git.Git");
    // 从别处选的就在原处存，「文档」里的不动
    expect(await readLastManifest(sys)).toBe(old);
    expect(await sys.readFile(DOCS)).toBe(NEW);
    expect((await sync(sys, ["--yes"])).code).toBe(0);
    expect(await readLastManifest(sys)).toBe(old);
    expect(titles).toHaveLength(4);
  });

  test("保存时间按本机时区显示", async () => {
    const before = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      const { sys } = await withFiles({ [PICKED]: bundle("2026-12-20T18:05:00Z") });
      expect((await sync(sys, [PICKED, "--dry-run"])).text).toContain("（2026-12-21 03:05 保存）");
    } finally {
      process.env.TZ = before ?? "UTC";
    }
  });

  test("直接写文件：不问在哪里，--yes、--dry-run 也能用；找不到、不是 kp 存的时说明", async () => {
    const { sys, titles } = await withFiles({ [PICKED]: NEW, "D:\\a.json": "{}" });
    const last = await readLastManifest(sys);
    const preview = await sync(sys, [PICKED, "--dry-run"]);
    expect(preview.text).toContain("预览，不会改动本机");
    expect(await readLastManifest(sys)).toBe(last);
    expect(installs(sys)).toEqual([]);
    const { code, text } = await sync(sys, ["--yes", PICKED]);
    expect(code).toBe(0);
    expect(text).not.toContain("清单保存在哪里");
    expect(installs(sys)).toContain("jqlang.jq");
    expect(await sync(sys, ["D:\\没有.json", "--yes"])).toMatchObject({ code: 1, text: expect.stringContaining("✗ 找不到文件") });
    expect(await sync(sys, ["D:\\a.json", "--yes"])).toMatchObject({ code: 1, text: expect.stringContaining("✗ 这不是 kp 保存的清单文件") });
    expect(titles).toEqual([]);
  });

  test("--dry-run 在终端里也先问清单在哪里；选文件预览后，本机的记录都不变", async () => {
    const { sys } = await withFiles({ [PICKED]: NEW }, PICKED);
    const before = new Map(sys.files);
    const { code, text } = await sync(sys, ["--dry-run"], [], FILE);
    expect(code).toBe(0);
    expect(text).toContain("清单保存在哪里？");
    expect(text).toContain("jq（jqlang.jq）");
    expect(sys.files).toEqual(before);
  });

  test("「文档」里原来的有新文件没有的内容：先备份再换；没有少东西时不备份", async () => {
    const less = bundle("2026-12-21T00:00:00Z", "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n");
    const { sys } = await withFiles({ [DOCS]: NEW, [DOWNLOADED]: less });
    const { text } = await sync(sys, [DOWNLOADED, "--yes"]);
    const kept = () => [...sys.files.keys()].filter((f) => /kitport-(backup-)?\d{8}-/.test(f));
    const backups = kept();
    expect(backups).toHaveLength(1);
    expect(backups[0]).toContain("/.kitport/backups/");
    expect(sys.files.get(backups[0]!)).toBe(NEW);
    expect(text).toMatch(new RegExp(`已备份.*${backups[0]!.split("/").at(-1)}`));
    expect(await sys.readFile(DOCS)).toBe(less);

    const more = bundle("2026-12-22T00:00:00Z");
    await sys.writeFile(DOWNLOADED, more);
    expect((await sync(sys, [DOWNLOADED, "--yes"])).text).not.toContain("已备份");
    expect(await sys.readFile(DOCS)).toBe(more);
    expect(kept()).toEqual(backups);
  });

  describe("连不上 GitHub", () => {
    const APPS_ONLY = bundle("2026-12-20T00:00:00Z", "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n");

    test("只有软件时照常装，--yes 也一样", async () => {
      const { sys } = await withFiles({ [PICKED]: APPS_ONLY });
      offline(sys);
      expect((await sync(sys, [PICKED, "--yes"])).code).toBe(0);
      expect(installs(sys)).toEqual(["jqlang.jq"]);
    });

    test("开发环境默认不勾选并说明，软件照装；下次连上了默认勾选。--yes 直接报错", async () => {
      const { sys } = await withFiles({ [PICKED]: NEW });
      const { httpRequest } = sys;
      offline(sys);
      const yes = await sync(sys, [PICKED, "--yes"]);
      expect(yes.code).toBe(1);
      expect(yes.text).toContain("无法访问 GitHub");
      expect(installs(sys)).toEqual([]);

      const { code, frames } = await onScreen(sys, ["\r"], [PICKED]);
      expect(code).toBe(0);
      for (const part of ["○ node", "○ python", "● jq", "现在连不上 GitHub，开发环境装不了"]) expect(frames[0]).toContain(part);
      expect(frames[0]).not.toContain("mise");
      expect(installs(sys)).toEqual(["jqlang.jq"]);

      sys.httpRequest = httpRequest;
      expect((await onScreen(sys, ["q"], [PICKED])).frames[0]).toContain("● node");
    });

    test("硬要勾上开发环境：说明原因，不安装", async () => {
      const { sys } = await withFiles({ [PICKED]: NEW });
      offline(sys);
      const { code, text } = await onScreen(sys, [["node"]], [PICKED]);
      expect(code).toBe(1);
      expect(text).toContain("✗ 无法访问 GitHub");
      expect(installs(sys)).toEqual([]);
    });
  });

  test("文件内容有错：不覆盖「文档」里的", async () => {
    const broken = JSON.stringify({ kitport: 1, saved_at: "2027-01-01T00:00:00.000Z", kit: { schema_version: 1, packages: { jq: 5 } } });
    const { sys, titles } = await withFiles({ [DOWNLOADED]: broken, [DOCS]: NEW });
    const before = await readLastManifest(sys);
    expect(await sync(sys, [], [""], FILE)).toMatchObject({ code: 1, text: expect.stringContaining("✓ 在「下载」里找到清单 kitport.json") });
    expect(titles).toEqual([]);
    expect(await sys.readFile(DOCS)).toBe(NEW);
    expect(await readLastManifest(sys)).toBe(before);
  });

  test("「文档」里是新版 kp 存的：不覆盖，以后仍然用「下载」里那份", async () => {
    const newer = '{"kitport": 2}';
    const { sys: other } = await withFiles({ [DOWNLOADED]: NEW, [DOCS]: newer });
    expect((await sync(other, [], ["", ""], FILE)).code).toBe(0);
    expect(await other.readFile(DOCS)).toBe(newer);
    expect(await readLastManifest(other)).toBe(DOWNLOADED);
  });
});

/** 依次移到这几行；勾选页里按空格切换，单选页只移过去。最后回车 */
function keysFor(page: string, names: string[]): string {
  const rows = page.split("\n").filter((l) => /^[❯ ] [●○] /.test(l));
  const isPick = !page.includes("↑↓ 选择");
  let at = rows.findIndex((r) => r.startsWith("❯"));
  const keys = names.map((name) => {
    const to = rows.findIndex((r) => r.slice(4).split(/ {3,}/)[0]!.trim() === name);
    if (to < 0) throw new Error(`没有「${name}」这一行：\n${page}`);
    const moves = (to < at ? "\x1b[A" : "\x1b[B").repeat(Math.abs(to - at));
    at = to;
    return moves + (isPick ? " " : "");
  });
  return `${keys.join("")}\r`;
}

/** 有画面的终端：每个画面依次按 pages 里的键，写成数组时是行的名称；frames 是每个画面刚出现时的样子。「要做什么？」选还原，不算在里面 */
async function onScreen(sys: ReturnType<typeof simulatedMachine>, pages: (string | string[])[], args: string[] = []) {
  const lines: string[] = [];
  const say = (t: string) => void lines.push(t);
  const { screen, frames: drawn } = fakeScreen("");
  const frames: string[] = [];
  // runCli 会把抛出的错误变成退出码 1，所以另外记下来
  let problem: string | undefined;
  screen.readKeys = async (onKey) => {
    if (drawn.at(-1)!.startsWith("  要做什么？")) return fakeScreen(drawn.at(-1)!.includes("❯ ● 还原到本机") ? "\r" : "\x1b[B\r").screen.readKeys(onKey);
    const page = drawn.at(-1)!;
    frames.push(page);
    try {
      const step = pages.shift();
      if (step === undefined) throw new Error(`没有准备这一页：\n${page}`);
      return await fakeScreen(typeof step === "string" ? step : keysFor(page, step)).screen.readKeys(onKey);
    } catch (e) {
      problem ??= (e as Error).message;
      throw e;
    }
  };
  const ask = async (prompt: string): Promise<never> => {
    throw new Error(`有画面时不应该用文字提问：${prompt}`);
  };
  const code = await runCli(["sync", ...args], sys, { out: say, err: say, ask, screen, isInteractive: () => true });
  expect(problem).toBeUndefined();
  // 写了却没有出现的页，说明流程和预期不同
  expect(pages).toEqual([]);
  return { code, frames, text: lines.join("\n") };
}

test("选清单在哪里：「下载」和 GitHub 里都有时才问，默认是文件；用过 GitHub 后不再问，加 --choose 时默认是它，选「其他 GitHub 账号」能换", async () => {
  const sys = await loggedIn("new", new Map([...kits("my-kit"), ["bob/bob-kit", { description: DESCRIPTION, file: KIT }]]));
  await sys.exec("gh", ["auth", "login"]);
  await sys.exec("gh", ["auth", "switch", "--user", "alice"]);
  await sys.writeFile("C:\\Users\\demo\\Downloads\\kitport.json", formatBundle({ kit: KIT }, new Date("2026-12-20T00:00:00Z")));
  // 选 GitHub，用 alice/my-kit，全部安装
  const first = await onScreen(sys, [["GitHub"], "\r", "\r"]);
  expect(first.code).toBe(0);
  expect(first.frames[0]).toBe(["  清单保存在哪里？", "❯ ● 文件     选择保存的 kitport.json", "  ○ GitHub   登录保存时用的账号", "", "  回车 下一步   ↑↓ 选择   q 取消"].join("\n"));

  // 没有要选的，停在最后一页
  const idle = await onScreen(sys, ["\r"]);
  expect(idle.frames).toEqual(["  软件和设置都和清单一致\n  回车 结束   c 切换同步方式"]);
  // 按 c 看看有哪些，q 返回，再结束
  const looked = await onScreen(sys, ["c", "q", "\r"]);
  expect(looked.frames[1]).toMatch(/^  切换同步方式\n❯ ● GitHub +现在用的，.*alice\/my-kit\n  ○ 文件 +不用登录，要自己传文件\n  ○ 其他 GitHub 账号 *\n\n  回车 确定   ↑↓ 选择   q 返回$/);
  expect(looked.frames[2]).toBe(idle.frames[0]!);
  expect(await readLastManifest(sys)).toBe("github:alice/my-kit");
  const again = await onScreen(sys, ["\r"], ["--choose"]);
  expect(again.frames).toHaveLength(1);
  expect(again.frames[0]).toMatch(/❯ ● GitHub +alice\/my-kit\n  ○ 其他 GitHub 账号/);
  expect(again.text).toContain("✓ 找到你的清单 alice/my-kit");

  const other = await onScreen(sys, [["其他 GitHub 账号"], "\r", "\r"], ["--choose"]);
  expect(other.frames[1]).toContain("换成哪个 GitHub 账号？\n❯ ● bob");
  expect(other.text).toContain("✓ 已换成 bob");
  expect(other.text).toContain("✓ 找到你的清单 bob/bob-kit");
  expect(await readLastManifest(sys)).toBe("github:bob/bob-kit");
  expect(other.text).not.toContain("输入验证码");

  // 已经退出登录：刚登录的账号就直接用，不再问换成哪个
  await sys.exec("gh", ["auth", "logout"]);
  await sys.exec("gh", ["auth", "logout"]);
  const relogin = await onScreen(sys, [["其他 GitHub 账号"]], ["--choose"]);
  expect(relogin.text.split("输入验证码")).toHaveLength(2);
  expect(relogin.frames.join()).not.toContain("换成哪个");
});

describe("用过的电脑再 kp sync", () => {
  const PLACE = "github:alice/my-kit";
  const kit = (body: string) => `schema_version: 1\n${body}`;
  const BASE = 'packages:\n  jq: { winget: jqlang.jq }\nruntimes:\n  node: "20.11.0"\n';
  async function synced(record: string, now: string, extra: { mine?: string; failed?: string[] } = {}, scenario = "new") {
    const repos: FakeRepos = new Map([["alice/my-kit", { description: DESCRIPTION, file: kit(now) }]]);
    const sys = await loggedIn(scenario, repos);
    await saveLastManifest(sys, PLACE);
    await saveSyncedKit(sys, { place: PLACE, kit: kit(record), synced: true, ...extra });
    sys.execCalls.length = 0;
    return { sys, repo: repos.get("alice/my-kit")! };
  }
  const DOCKER = "packages:\n  docker: { winget: Docker.DockerDesktop }\n  jq: { winget: jqlang.jq }\n";

  test("其他电脑新加的默认勾选，本机卸载的只问要不要从清单删除；都没勾时直接回车结束，什么都不装。记下这次的清单，下次还列出来", async () => {
    const JQ = "packages:\n  jq: { winget: jqlang.jq }\n";
    const { sys, repo } = await synced(JQ, DOCKER, { mine: kit(JQ) });
    // 本机存过 jq，后来卸载了；另外两项选过不同步
    await saveInitChoices(sys, { "app:winget:jqlang.jq": true, "app:winget:github.cli": false, "app:msstore:9p1wxpkb68kx": false });
    const file = repo.file!;
    const { code, frames, text } = await onScreen(sys, [["docker"]]);
    expect(code).toBe(0);
    // 自己的清单不写软件 ID
    expect(frames[0]).toMatch(/^  清单有更新\n+  还原到本机\n❯ ● docker +其他电脑新加\n+  从清单删除\n  ○ jq +本机已卸载\n\n/);
    expect(frames[0]).toContain("回车 同步 1 项   ");
    expect(text).not.toContain("安装完成");
    expect(installs(sys)).toEqual([]);
    expect(repo.file).toBe(file);
    // jq 记成卸载过，不再算本机的
    expect(await readSyncedKit(sys, PLACE)).toEqual({ place: PLACE, kit: file, mine: kit(""), synced: true, failed: [], settings: [], gone: ["packages:jq"], later: [] });
    // 都没有选：下次还列出来，默认不勾
    const again = await onScreen(sys, ["\r"]);
    expect(again.frames[0]).toMatch(/^  没有新的变化，这些还没有同步\n+  还原到本机\n❯ ○ docker +本机没装\n  ○ jq +本机没装\n\n  还有 3 项以前没选的，按 h 显示\n\n  回车 结束   空格 勾选   q 取消\n  a 全选   c 切换同步方式$/);
    expect(installs(sys)).toEqual([]);
    expect(repo.file).toBe(file);
  });

  test("--yes 只装默认勾选的，其他的用一行说明；上次没装成功的照装", async () => {
    const { sys } = await synced("packages:\n  jq: { winget: jqlang.jq }\n", DOCKER, { failed: ["packages:jq"] });
    const { code, text } = await sync(sys, ["--yes"]);
    expect(code).toBe(0);
    expect(text).toMatch(/没有安装：docker（其他电脑新加）。要安装，运行 kp sync 选择/);
    expect(installs(sys)).toEqual(["jqlang.jq"]);
    expect((await readSyncedKit(sys, PLACE))!.failed).toEqual([]);
  });

  test("没装成功的记下来，下次默认勾选", async () => {
    const repos = kits("my-kit");
    const sys = await loggedIn("fail", repos);
    expect((await sync(sys, ["--yes"])).code).toBe(1);
    expect((await readSyncedKit(sys, PLACE))!.failed).toEqual(["packages:jq"]);
    expect((await onScreen(sys, ["q"])).frames[0]).toMatch(/● jq/);
  });

  test("只是更新了版本：本机装着旧的才默认勾选", async () => {
    const { sys, repo } = await synced("", BASE);
    // 第一次：没有记录时全部装上
    await sys.removeFile("C:\\Users\\demo\\.kitport\\synced-kit.json");
    expect((await sync(sys, ["--yes"])).code).toBe(0);
    repo.file = kit(BASE.replace("20.11.0", "20.12.0"));
    expect((await onScreen(sys, ["q"])).frames[0]).toMatch(/● node +20\.12\.0（本机已有 20\.11\.0/);

    const other = await synced(BASE, BASE.replace("20.11.0", "20.12.0"));
    // 本机没有的：列出来，默认不勾
    other.sys.execCalls.length = 0;
    expect((await onScreen(other.sys, ["\r"])).frames[0]).toMatch(/○ node +20\.12\.0\n/);
    expect(installs(other.sys)).toEqual([]);
  });

  // 用户反馈（2026-12-23）：平时用 kp sync，reset 后却让运行 kp apply 加一长串路径
  test("kp reset 之后：提示运行 kp sync；再同步时当作没装过，默认全部勾选", async () => {
    const { sys } = await synced("", BASE, {}, "new");
    await sys.removeFile("C:\\Users\\demo\\.kitport\\synced-kit.json");
    expect((await sync(sys, ["--yes"])).code).toBe(0);
    const lines: string[] = [];
    expect(await runCli(["reset", "--yes"], sys, { out: (t) => void lines.push(t), err: (t) => void lines.push(t) })).toBe(0);
    expect(lines.join("\n")).toContain("想重新安装，直接运行 kp sync");
    const { frames } = await onScreen(sys, ["q"]);
    const page = frames[0]!;
    expect(page).toStartWith("  选择要还原的内容\n");
    expect(page).toContain("● jq");
    expect(page).toContain("● node");
    // 只有「选择其他清单」没有勾
    expect(page.replace("○ 选择其他清单", "")).not.toMatch(/○|卸载|本机没装/);
  });

  test("取消时不更新记录；这次登录过的，不说没有改动", async () => {
    const { sys } = await synced("", DOCKER);
    const quit = await onScreen(sys, ["q"]);
    expect(quit.text.trimEnd()).toEndWith("已取消，本机没有改动。");
    expect((await readSyncedKit(sys, PLACE))!.kit).toBe(kit(""));

    const fresh = simulatedMachine("new", 0, kits("my-kit"));
    const { code, text } = await sync(fresh, [], ["", "n"]);
    expect(code).toBe(0);
    expect(text.trimEnd()).toEndWith("已取消，没有安装清单里的内容。");
    expect(await readSyncedKit(fresh, PLACE)).toBeUndefined();
  });

  test("本机在用 nvm 的其他版本：默认不勾选，--yes 不装并说明，以后不再每次列出来；勾上就照装", async () => {
    const body = 'runtimes:\n  node: "22.11.0"\ntools:\n  "npm:pnpm": "9"\n';
    const repos: FakeRepos = new Map([["alice/my-kit", { description: DESCRIPTION, file: kit(body) }]]);
    const sys = await loggedIn("nvm", repos);
    await saveLastManifest(sys, PLACE);
    const { frames } = await onScreen(sys, ["q"]);
    expect(frames[0]).toMatch(/○ node +22\.11\.0，本机在用 nvm 的 20\.11\.0，装了也不会生效\n +● pnpm/);
    sys.execCalls.length = 0;
    const { text } = await sync(sys, ["--yes"]);
    expect(text).toContain("没有安装：node（本机在用 nvm 的 20.11.0，装了也不会生效）");
    // 以后的同步页不会列出它，不能叫用户去那里选
    expect(text).not.toContain("要安装，运行 kp sync 选择");
    expect(installs(sys)).toEqual(["jdx.mise"]);
    const again = await onScreen(sys, ["\r"]);
    expect(again).toMatchObject({ code: 0, frames: ["  没有新的变化\n  回车 结束   c 切换同步方式"] });
    expect(installs(sys)).toEqual(["jdx.mise"]);

    const other = await loggedIn("nvm", repos);
    await onScreen(other, [["node"]]);
    expect(installs(other)).toContain("node@22.11.0");
  });

  test("设置和软件在同一页，按 q 取消：什么都不装，设置不变，下次还列出来", async () => {
    const { sys, repo } = await synced("", DOCKER, { failed: ["packages:jq"] });
    await sys.exec("winget", ["install", "--id", "ZedIndustries.Zed"]);
    sys.execCalls.length = 0;
    repo.settings = formatStored([{ app: "zed", platform: "windows", files: { "settings.json": { theme: "One Dark" } } }]);
    const before = await readSyncedKit(sys, PLACE);
    for (let i = 0; i < 2; i++) {
      const { code, text, frames } = await onScreen(sys, ["q"]);
      expect(frames[0]).toMatch(/^  清单有更新\n+  还原到本机\n❯ ● docker +其他电脑新加\n  ● jq .*\n  ● Zed 的设置 *\n/);
      expect(code).toBe(0);
      expect(text.trimEnd()).toEndWith("已取消，本机没有改动。");
    }
    expect(installs(sys)).toEqual([]);
    expect(await sys.exists("C:\\Users\\demo\\AppData\\Roaming\\Zed\\settings.json")).toBe(false);
    expect(await readSyncedKit(sys, PLACE)).toEqual(before);
  });
});
