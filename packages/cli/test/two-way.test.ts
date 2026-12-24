// 几台模拟电脑只运行 kp sync：两边的变化放在一页里，先还原、再保存
import { describe, expect, test } from "bun:test";
import { formatBundle, formatStored, parseBundle, readLastManifest, readSyncedKit, saveInitDraft, saveLastManifest, saveSyncedKit, type ExecResult, type KitBundle } from "@kitport/core";
import { simulatedMachine, type FakeRepos } from "../../../scripts/demo.ts";
import { runCli, type CliIO } from "../src/main.ts";
import { fakeScreen } from "./fake-screen.ts";

type Machine = ReturnType<typeof simulatedMachine>;

const WHAT = "要做什么？";
const SAVE = "保存本机的软件和环境配置";
const RESTORE = "还原到本机";
const FROM = "清单保存在哪里？";
const TO = "保存到哪里？";
const PICK = "选择要保存的软件和设置";
const FIRST = "选择要还原的内容";
/** 没有要选的时，最后停的那一页；里面的标题随内容变，见 END_TITLES */
const END = "结束页";
const END_TITLES = ["软件和设置都和清单一致", "没有新的变化", "没有找到新的清单文件"];
const NO_FILE = "没有找到新的清单文件";
/** 按 c 打开的单选页 */
const SWITCH = "切换同步方式";
/** 同步的那一页，标题随内容变 */
const SYNC = "同步";
const SYNC_TITLES = ["清单有更新", "本机有变化", "清单和本机都有变化", "没有新的变化，这些还没有同步", "有几项需要你选择"];

const DOCKER = "Docker.DockerDesktop";
const ZED_APP = "ZedIndustries.Zed";
const OBSIDIAN = "Obsidian.Obsidian";
const ZED = "C:\\Users\\demo\\AppData\\Roaming\\Zed\\settings.json";
const KIT_FILE = "C:\\Users\\demo\\Documents\\kitport.json";
const DOWNLOADED = "C:\\Users\\demo\\Downloads\\kitport.json";
const SAME = "✓ 软件和设置都和清单一致";

/** 离开这一页的按键，和画面上写的提示：没有提示的不能按 */
const KEYS: Record<string, string> = { c: "c 切换同步方式", o: "o 选择文件" };
/**
 * 每一页怎么操作：单选页写选哪一行；勾选页写要切换哪几行，同名的写成「组/名称」；没写的直接回车。
 * q 是取消；h 写在最前面，先显示隐藏的；s、o 写在最后，代替回车；函数在按键前运行
 */
type Step = string | string[] | (() => void | Promise<void>);
/** 同一页出现几次、每次操作不同时，写成 { first, then } */
type Steps = Record<string, Step | { first: Step; then: Step }>;

const GROUPS: Record<string, string> = { 还原到本机: "还原", "两边都改过，选一个": "冲突", 保存到清单: "保存", 从清单删除: "删除" };
const rowsOf = (page: string) => {
  let group = "";
  return page.split("\n").slice(1).flatMap((l) => {
    const [, cursor, mark, name, detail] = /^([❯ ]) ([●○]) (.+?)(?: {3,}(.*))?$/.exec(l) ?? [];
    if (!mark) {
      group = GROUPS[l.trim()] ?? group;
      return [];
    }
    return [{ on: mark === "●", focused: cursor === "❯", name: name!.trim(), detail: detail?.trim() ?? "", group }];
  });
};

/** screen 为 false 时是显示不了勾选页的终端 */
async function kp(sys: Machine, steps: Steps = {}, args: string[] = ["sync"], { screen: withScreen = true } = {}) {
  const lines: string[] = [];
  const pages: { title: string; first: string }[] = [];
  const { screen, frames } = fakeScreen("");
  /** 最后结果的标题 */
  const ends: string[] = [];
  screen.end = (title) => void ends.push(title);
  // runCli 会把抛出的错误变成退出码 1，所以另外记下来
  let problem: string | undefined;
  const stop = (reason: string): never => {
    problem ??= reason;
    throw new Error(reason);
  };
  const used = new Set<string>();
  screen.readKeys = async (onKey) => {
    if (pages.length > 12) stop("页面没完没了");
    let first = frames.at(-1)!;
    const text = first.split("\n")[0]!.trim();
    const title = SYNC_TITLES.includes(text) ? SYNC : END_TITLES.includes(text) ? END : text;
    pages.push({ title, first });
    used.add(title);
    const given = steps[title];
    const step = typeof given === "object" && !Array.isArray(given) ? (pages.filter((p) => p.title === title).length === 1 ? given.first : given.then) : given;
    if (typeof step === "function") await step();
    if (step === "q") return fakeScreen("q").screen.readKeys(onKey);
    const wanted = Array.isArray(step) ? [...step] : typeof step === "string" ? [step] : [];
    if (wanted[0] === "h") {
      wanted.shift();
      onKey("h");
      first = frames.at(-1)!;
      pages.at(-1)!.first = first;
    }
    const leave = KEYS[wanted.at(-1) ?? ""] ? wanted.pop()! : "\r";
    if (leave !== "\r" && !first.includes(KEYS[leave]!)) stop(`这一页没有「${KEYS[leave]}」：\n${first}`);
    const rows = rowsOf(first);
    let at = Math.max(0, rows.findIndex((r) => r.focused));
    let keys = "";
    for (const name of wanted) {
      const to = rows.findIndex((r) => r.name === name || `${r.group}/${r.name}` === name);
      if (to < 0) stop(`没有「${name}」这一行：\n${first}`);
      keys += (to < at ? "\x1b[A" : "\x1b[B").repeat(Math.abs(to - at)) + (Array.isArray(step) ? " " : "");
      at = to;
    }
    return fakeScreen(`${keys}${leave}`).screen.readKeys(onKey);
  };
  const say = (t: string) => void lines.push(t);
  const ask = async (prompt: string) => {
    if (withScreen) stop(`有画面时不应该用文字提问：${prompt}`);
    // 文字版的单选：选还原、GitHub；其他直接回车
    const title = lines.at(-1) ?? "";
    say(prompt);
    return title.startsWith(WHAT) || title.startsWith(FROM) ? "2" : "";
  };
  const out: CliIO["out"] = (t, look) => {
    say(t);
    if (look?.end !== undefined) ends.push(look.end);
  };
  const code = await runCli(args, sys, { out, err: say, ask, isInteractive: () => true, ...(withScreen && { screen }) });
  expect(problem).toBeUndefined();
  // 写了却没有出现的页，说明流程和预期不同
  expect(Object.keys(steps).filter((t) => !used.has(t))).toEqual([]);
  const text = lines.join("\n");
  const page = (title: string) => pages.find((p) => p.title === title)?.first;
  /** 同步页每次打开时的行 */
  const visits = pages.filter((p) => p.title === SYNC).map((p) => rowsOf(p.first).map((r) => `${r.group} ${r.on ? "●" : "○"} ${r.name}${r.detail ? ` | ${r.detail}` : ""}`));
  return { code, text, titles: pages.map((p) => p.title), page, rows: visits[0] ?? [], visits, ends };
}

const install = (sys: Machine, id: string) => sys.exec("winget", ["install", "--id", id]);
const remove = (sys: Machine, id: string) => sys.exec("winget", ["uninstall", "--id", id]);
const has = async (sys: Machine, id: string) => {
  await sys.exec("winget", ["export", "-o", "C:\\list.json"]);
  return (await sys.readFile("C:\\list.json")).includes(id.toLowerCase());
};
const theme = async (sys: Machine) => JSON.parse(await sys.readFile(ZED)).theme;
const setTheme = (sys: Machine, name: string) => sys.writeFile(ZED, JSON.stringify({ theme: name }));

/** 装好 gh 并登录的电脑 */
async function pc(repos: FakeRepos, scenario = "new") {
  const sys = simulatedMachine(scenario, 0, repos);
  await install(sys, "GitHub.cli");
  await sys.exec("gh", ["auth", "login"]);
  return sys;
}
const REPO = "alice/my-kit";
const DESCRIPTION = "我的开发环境清单（由 kitport 创建）";
const kitOf = (repos: FakeRepos) => repos.get(REPO)!.file!;
const savedTheme = (repos: FakeRepos) => JSON.parse(repos.get(REPO)!.settings!).apps.find((a: { app: string }) => a.app === "zed")?.files["settings.json"].theme;
/** 仓库里每个文件的文字；有没有写过另看 writes */
const snapshot = (repos: FakeRepos) => structuredClone(repos.get(REPO)!);
const writes = (sys: Machine) => sys.execCalls.filter((c) => c.command === "gh" && c.args.includes("--method")).length;
/** kp 在本机的记录 */
const records = (sys: Machine) => Object.fromEntries([...sys.files].filter(([f]) => /synced|choices|draft/.test(f)));

/** A 有 Zed 和主题，已经存到 GitHub */
async function saved() {
  const repos: FakeRepos = new Map();
  const a = await pc(repos);
  await install(a, ZED_APP);
  await setTheme(a, "One Dark");
  expect((await kp(a, { [WHAT]: SAVE, [TO]: "GitHub" })).code).toBe(0);
  return { repos, a };
}
/** B 从清单还原过，两边已经一样 */
async function pair() {
  const { repos, a } = await saved();
  const b = await pc(repos);
  await kp(b, { [WHAT]: RESTORE });
  await kp(b);
  return { repos, a, b };
}

describe("第一次用", () => {
  test("先问保存还是还原；还原时只找到一份清单就不问在哪里", async () => {
    const { repos } = await saved();
    const sys = await pc(repos);
    const quit = await kp(sys, { [WHAT]: "q" });
    expect(quit).toMatchObject({ code: 0, text: "已取消，本机没有改动。", titles: [WHAT] });
    expect(quit.page(WHAT)).toBe(["  要做什么？", "❯ ● 保存本机的软件和环境配置", "  ○ 还原到本机", "", "  回车 下一步   ↑↓ 选择   q 取消"].join("\n"));
    expect((await kp(sys, { [WHAT]: RESTORE, [FIRST]: "q" })).titles).toEqual([WHAT, FIRST]);
    expect((await kp(sys, { [TO]: "q" })).titles).toEqual([WHAT, PICK, TO]);
  });

  test("「下载」和 GitHub 都有清单，或都没有：问在哪里", async () => {
    const { repos } = await saved();
    const both = await pc(repos);
    await both.writeFile(DOWNLOADED, formatBundle({ kit: "schema_version: 1\n", id: "x" }));
    expect((await kp(both, { [WHAT]: RESTORE, [FROM]: "q" })).titles).toEqual([WHAT, FROM]);
    expect((await kp(simulatedMachine("new", 0), { [WHAT]: RESTORE, [FROM]: "q" })).titles).toEqual([WHAT, FROM]);
  });

  test("自动找到的不是要用的：在同一页里改选别的，不用加参数", async () => {
    const { repos } = await saved();
    const sys = await pc(repos);
    const { titles, page } = await kp(sys, { [WHAT]: RESTORE, [FIRST]: ["选择其他清单"], [FROM]: "GitHub", "用哪份清单？": "q" });
    expect(titles).toEqual([WHAT, FIRST, FROM, "用哪份清单？"]);
    expect(page("用哪份清单？")).toContain("其他 GitHub 账号");
    expect(await has(sys, ZED_APP)).toBe(false);
  });

  test("还原时按 q：不记住那份清单，下次照样自动找到", async () => {
    const { repos } = await saved();
    const sys = await pc(repos);
    await saveLastManifest(sys, undefined);
    for (let i = 0; i < 2; i++) expect((await kp(sys, { [WHAT]: RESTORE, [FIRST]: "q" })).titles).toEqual([WHAT, FIRST]);
    expect(await readLastManifest(sys)).toBeUndefined();
  });

  test("记住的是团队清单：当作第一次，不会存到团队的仓库", async () => {
    const repos: FakeRepos = new Map([["team/kit", { description: "", file: "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n" }]]);
    const sys = await pc(repos);
    await saveLastManifest(sys, "github:team/kit");
    const { page } = await kp(sys, { [WHAT]: "q" });
    expect(rowsOf(page(WHAT)!)[0]).toMatchObject({ name: SAVE, focused: true });
  });

  test("有没保存的草稿：停在保存", async () => {
    const { a } = await saved();
    await saveInitDraft(a, { choices: { "app:msstore:9p1wxpkb68kx": true } });
    expect(rowsOf((await kp(a, { [WHAT]: "q" })).page(WHAT)!).find((r) => r.focused)!.name).toBe(SAVE);
  });

  test("本机原有的不列出，只说一句有几项；以后按 h 可以选；之后新装的才列出", async () => {
    const { repos } = await saved();
    // 清单里是 node 22，本机用 nvm 的 20：也是原来就有的，不是升级
    repos.get(REPO)!.file += '\nruntimes:\n  node: "22.11.0"\n';
    const b = await pc(repos, "nvm");
    await install(b, DOCKER);
    await install(b, OBSIDIAN);
    const before = snapshot(repos);
    const first = await kp(b, { [WHAT]: RESTORE });
    const second = await kp(b);
    expect(second.rows.filter((r) => r.startsWith("保存"))).toEqual([]);
    expect(`${first.text}\n${second.text}`.match(/本机另外有 3 项没有存到清单，以后同步时按 h 可以选/g)).toHaveLength(1);
    expect(snapshot(repos)).toEqual(before);
    // nvm 管理的 node 版本不同：装了也用不上，不会每次都弹出来
    const none = await kp(b);
    expect(none.titles).toEqual([END]);
    expect(none.page(END)).toStartWith("  没有新的变化\n");
    expect(none.text).toEndWith("✓ 没有新的变化");

    await install(b, "Git.Git");
    expect((await kp(b)).rows).toContain("保存 ● Git | 新装的");
    expect(kitOf(repos)).not.toContain("docker");
    await setTheme(b, "Ayu");
    await kp(b, { [SYNC]: ["h", "Docker Desktop"] });
    expect(kitOf(repos)).toContain("docker");
    expect(kitOf(repos)).not.toContain("obsidian");
  });

  test("还原之后、下一次 kp sync 之前新装的，也要列出", async () => {
    const { repos } = await saved();
    const b = await pc(repos);
    await kp(b, { [WHAT]: RESTORE });
    await install(b, DOCKER);
    expect((await kp(b)).rows).toEqual(["保存 ● Docker Desktop | 新装的"]);
  });
});

describe("平时只有一页", () => {
  test("完整画面", async () => {
    const { a, b } = await pair();
    await install(b, OBSIDIAN);
    await kp(b);
    await install(a, DOCKER);
    const { page } = await kp(a);
    expect(page(SYNC)).toBe(
      ["  清单和本机都有变化", "", "  还原到本机", "❯ ● Obsidian         其他电脑新加", "", "  保存到清单", "  ● Docker Desktop   新装的", "", "  还有 1 项以前没选的，按 h 显示", "", "  弹出管理员授权时请选「是」", "", "  回车 同步 2 项   空格 勾选   q 取消", "  a 全选   c 切换同步方式"].join("\n"),
    );
  });

  test("A 新装、改设置，B 拿到；反过来也一样；刚拿来的不会又被存回去", async () => {
    const { repos, a, b } = await pair();
    expect([await has(b, ZED_APP), await theme(b)]).toEqual([true, "One Dark"]);
    await install(a, DOCKER);
    await setTheme(a, "Ayu");
    const fromA = await kp(a);
    expect(fromA).toMatchObject({ code: 0, titles: [SYNC], rows: ["保存 ● Docker Desktop | 新装的", "保存 ● Zed 的设置 | 改过"] });
    expect(fromA.text).toEndWith("✓ 已保存到清单：Docker Desktop、Zed 的设置");
    expect(kitOf(repos)).toContain("docker");

    const gotB = await kp(b);
    expect(gotB).toMatchObject({ code: 0, titles: [SYNC], rows: ["还原 ● Docker Desktop | 其他电脑新加", "还原 ● Zed 的设置 | 其他电脑改过"] });
    expect([await has(b, DOCKER), await theme(b)]).toEqual([true, "Ayu"]);

    await install(b, OBSIDIAN);
    await setTheme(b, "Gruvbox");
    expect((await kp(b)).rows).toEqual(["保存 ● Obsidian | 新装的", "保存 ● Zed 的设置 | 改过"]);
    await kp(a);
    expect([await has(a, OBSIDIAN), await theme(a)]).toEqual([true, "Gruvbox"]);
    for (const sys of [a, b]) expect((await kp(sys)).titles).toEqual([END]);
  });

  test("两边都有变化：一次做完，两边都不丢", async () => {
    const { repos, a, b } = await pair();
    await setTheme(b, "B");
    await kp(b);
    await install(a, DOCKER);
    const { titles, rows } = await kp(a);
    expect({ titles, rows }).toEqual({ titles: [SYNC], rows: ["还原 ● Zed 的设置 | 其他电脑改过", "保存 ● Docker Desktop | 新装的"] });
    expect([await theme(a), savedTheme(repos)]).toEqual(["B", "B"]);
    expect(kitOf(repos)).toContain("docker");
  });

  test("都没有变化：只有结束页，仓库一次也不写", async () => {
    const { repos, a, b } = await pair();
    const before = snapshot(repos);
    for (const sys of [a, b, a]) {
      const count = writes(sys);
      const { code, titles, text } = await kp(sys);
      expect({ code, titles, wrote: writes(sys) - count }).toEqual({ code: 0, titles: [END], wrote: 0 });
      expect(text).toEndWith(SAME);
    }
    expect(snapshot(repos)).toEqual(before);
  });

  test("三台：别的电脑删掉的不会被加回，也不会被卸载", async () => {
    const { repos, a, b } = await pair();
    const c = await pc(repos);
    await kp(c, { [WHAT]: RESTORE });
    await install(a, DOCKER);
    await kp(a);
    for (const sys of [b, c]) await kp(sys);
    await remove(a, DOCKER);
    await kp(a, { [SYNC]: ["Docker Desktop"] });
    expect(kitOf(repos)).not.toContain("docker");
    for (const sys of [b, c]) {
      for (let i = 0; i < 2; i++) expect((await kp(sys)).titles).toEqual([END]);
      expect(kitOf(repos)).not.toContain("docker");
      expect(await has(sys, DOCKER)).toBe(true);
    }
  });
});

describe("没有勾的：每次都列出来，默认不勾，想要时再勾", () => {
  test("其他电脑新加的：不装，也不从清单删掉", async () => {
    const { repos, a, b } = await pair();
    await install(a, DOCKER);
    await kp(a);
    await kp(b, { [SYNC]: ["Docker Desktop"] });
    for (let i = 0; i < 2; i++) expect(await kp(b)).toMatchObject({ titles: [SYNC], rows: ["还原 ○ Docker Desktop | 本机没装"] });
    expect(await has(b, DOCKER)).toBe(false);
    expect(kitOf(repos)).toContain("docker");
    await kp(b, { [SYNC]: ["Docker Desktop"] });
    expect(await has(b, DOCKER)).toBe(true);
    expect((await kp(b)).titles).toEqual([END]);
  });

  test("其他电脑改过的设置：不还原，也不会被本机旧的盖掉；其他电脑又改了，重新默认勾选", async () => {
    const { repos, a, b } = await pair();
    await setTheme(a, "Ayu");
    await kp(a);
    await kp(b, { [SYNC]: ["Zed 的设置"] });
    expect((await kp(b)).rows).toEqual(["还原 ○ Zed 的设置 | 其他电脑改过"]);
    expect([await theme(b), savedTheme(repos)]).toEqual(["One Dark", "Ayu"]);
    await setTheme(a, "Gruvbox");
    await kp(a);
    expect((await kp(b)).rows).toEqual(["还原 ● Zed 的设置 | 其他电脑改过"]);
    expect(await theme(b)).toBe("Gruvbox");
  });

  test("本机新装的、改过的：不存；又改了一次，重新默认勾选", async () => {
    const { repos, a } = await saved();
    await install(a, DOCKER);
    await setTheme(a, "Ayu");
    const before = snapshot(repos);
    expect((await kp(a, { [SYNC]: ["Docker Desktop", "Zed 的设置"] })).code).toBe(0);
    for (let i = 0; i < 2; i++) expect((await kp(a)).rows).toEqual(["保存 ○ Docker Desktop | 新装的", "保存 ○ Zed 的设置 | 改过"]);
    expect([snapshot(repos), await theme(a)]).toEqual([before, "Ayu"]);
    await setTheme(a, "Gruvbox");
    expect((await kp(a)).rows).toEqual(["保存 ○ Docker Desktop | 新装的", "保存 ● Zed 的设置 | 改过"]);
    expect([savedTheme(repos), kitOf(repos).includes("docker")]).toEqual(["Gruvbox", false]);
    await kp(a, { [SYNC]: ["Docker Desktop"] });
    expect(kitOf(repos)).toContain("docker");
    expect((await kp(a)).titles).toEqual([END]);
  });

  /** 装好 node 20.11.0 并存进清单 */
  const withNode = async () => {
    const { repos, a } = await saved();
    await install(a, "jdx.mise");
    await a.writeUserEnv("Path", "C:\\Users\\demo\\AppData\\Local\\mise\\shims", "ExpandString");
    await a.refreshPath();
    await a.exec("mise", ["use", "--global", "node@20.11.0"]);
    await kp(a);
    expect(kitOf(repos)).toContain('node: "20.11.0"');
    const useNode = async (from: string, to: string) => {
      await a.exec("mise", ["uninstall", `node@${from}`]);
      await a.exec("mise", ["use", "--global", `node@${to}`]);
    };
    return { repos, a, useNode };
  };

  test("升级的：仓库里还是原来的版本，同时勾选的照常存", async () => {
    const { repos, a, useNode } = await withNode();
    await useNode("20.11.0", "20.12.0");
    await install(a, DOCKER);
    const first = await kp(a, { [SYNC]: ["node"] });
    expect(first.rows).toEqual(["保存 ● Docker Desktop | 新装的", "保存 ● node | 20.11.0 → 20.12.0"]);
    expect(kitOf(repos)).toContain('node: "20.11.0"');
    expect(kitOf(repos)).toContain("docker");
    expect((await kp(a, { [SYNC]: ["node"] })).rows).toEqual(["保存 ○ node | 20.11.0 → 20.12.0"]);
    expect(kitOf(repos)).toContain('node: "20.12.0"');
  });

  test("换了大版本：列成升级，存完清单里只有新的，本机不会被装回旧的", async () => {
    const { repos, a, useNode } = await withNode();
    await useNode("20.11.0", "22.11.0");
    a.execCalls.length = 0;
    expect((await kp(a, { [SYNC]: ["node"] })).rows).toEqual(["保存 ● node | 20.11.0 → 22.11.0"]);
    expect(kitOf(repos)).toContain('node: "20.11.0"');
    expect((await kp(a, { [SYNC]: ["node"] })).rows).toEqual(["保存 ○ node | 20.11.0 → 22.11.0"]);
    expect(kitOf(repos)).toContain('node: "22.11.0"');
    expect(a.execCalls.some((c) => c.command === "mise" && c.args.includes("node@20.11.0"))).toBe(false);
  });
});

describe("本机卸载了", () => {
  test("列在「从清单删除」，默认不勾：清单保留，不会装回来；勾上才删除，其他电脑上的不动", async () => {
    for (const tick of [false, true]) {
      const { repos, a, b } = await pair();
      await remove(a, ZED_APP);
      await a.removeFile(ZED);
      // 同时有别的要存：没勾的也不能跟着删掉
      await install(a, DOCKER);
      const { rows, code, text } = await kp(a, tick ? { [SYNC]: ["Zed"] } : {});
      expect({ code, rows }).toEqual({ code: 0, rows: ["保存 ● Docker Desktop | 新装的", "删除 ○ Zed | 本机已卸载"] });
      expect(text.includes("✓ 已从清单删除：Zed")).toBe(tick);
      expect(kitOf(repos)).toContain("docker");
      expect(kitOf(repos).includes("zed:")).toBe(!tick);
      expect((await kp(a)).rows).toEqual(tick ? [] : ["还原 ○ Zed | 本机没装"]);
      expect(await has(a, ZED_APP)).toBe(false);
      await kp(b);
      expect(await has(b, ZED_APP)).toBe(true);
    }
  });

  test("没删的以后随时能装回来，设置跟着还原；再卸载会再列出", async () => {
    const { repos, a } = await pair();
    const before = snapshot(repos);
    await remove(a, ZED_APP);
    await a.removeFile(ZED);
    expect((await kp(a, { [SYNC]: "q" })).rows).toEqual(["删除 ○ Zed | 本机已卸载"]);
    expect((await kp(a)).rows).toEqual(["删除 ○ Zed | 本机已卸载"]);
    expect((await kp(a, { [SYNC]: ["Zed"] })).rows).toEqual(["还原 ○ Zed | 本机没装"]);
    expect([await has(a, ZED_APP), await theme(a)]).toEqual([true, "One Dark"]);
    expect((await kp(a)).titles).toEqual([END]);
    expect(snapshot(repos)).toEqual(before);
    await remove(a, ZED_APP);
    expect((await kp(a)).rows).toEqual(["删除 ○ Zed | 本机已卸载"]);
  });

  test("以后想从清单删除：按 h 能找到，和装回来二选一", async () => {
    const { repos, a } = await pair();
    await remove(a, ZED_APP);
    await kp(a);
    const { rows } = await kp(a, { [SYNC]: ["h", "还原/Zed", "删除/Zed"] });
    expect(rows).toEqual(["还原 ○ Zed | 本机没装", "删除 ○ Zed | 本机没装"]);
    expect(await has(a, ZED_APP)).toBe(false);
    expect(kitOf(repos)).not.toContain("zed:");
    expect((await kp(a)).titles).toEqual([END]);
  });

  test("一次卸载几个：分别勾选", async () => {
    const { repos, a } = await pair();
    await install(a, DOCKER);
    await kp(a);
    for (const id of [DOCKER, ZED_APP]) await remove(a, id);
    expect((await kp(a, { [SYNC]: ["Docker Desktop"] })).rows).toEqual(["删除 ○ Docker Desktop | 本机已卸载", "删除 ○ Zed | 本机已卸载"]);
    expect(kitOf(repos)).toContain("zed:");
    expect(kitOf(repos)).not.toContain("docker");
    expect((await kp(a)).rows).toEqual(["还原 ○ Zed | 本机没装"]);
  });

  test("从清单删除软件时，本机还留着设置文件：清单里它的设置也删，不会又存回去；重新装上后都能再存", async () => {
    const { repos, a } = await pair();
    await remove(a, ZED_APP);
    await kp(a, { [SYNC]: ["Zed"] });
    expect(kitOf(repos)).not.toContain("zed:");
    expect(savedTheme(repos)).toBeUndefined();
    expect(await theme(a)).toBe("One Dark");
    expect((await kp(a)).titles).toEqual([END]);
    expect(savedTheme(repos)).toBeUndefined();
    await install(a, ZED_APP);
    expect((await kp(a)).rows).toContain("保存 ● Zed 的设置 | 还没存过");
    expect(savedTheme(repos)).toBe("One Dark");
  });
});

describe("两边都改过", () => {
  const conflict = async () => {
    const { repos, a, b } = await pair();
    await setTheme(b, "B");
    await kp(b);
    await setTheme(a, "A");
    return { repos, a, b };
  };
  const ROWS = ["冲突 ○ Zed 的设置 | 用清单的", "冲突 ○ Zed 的设置 | 用本机的"];

  test("都不勾：两边都不动，每次都列出；同时存别的也不会换掉", async () => {
    const { repos, a } = await conflict();
    await install(a, DOCKER);
    const first = await kp(a);
    expect(first.rows).toEqual([...ROWS, "保存 ● Docker Desktop | 新装的"]);
    expect(first.text).toEndWith("! 还没有同步：Zed 的设置（两边都改过，下次再选）");
    const again = await kp(a);
    expect(again.rows).toEqual(ROWS);
    expect(again.text).not.toContain("还没有同步");
    expect([savedTheme(repos), await theme(a)]).toEqual(["B", "A"]);
    expect(kitOf(repos)).toContain("docker");
  });

  test("用本机的、用清单的：选完两边一样，不再列出；只能选一个", async () => {
    for (const side of ["清单", "本机"]) {
      const { repos, a, b } = await conflict();
      // 光标在「用清单的」：按一下空格；用本机的再往下一行
      const press = side === "清单" ? " " : " \x1b[B ";
      const result = await pressKeys(a, press);
      expect(result).toContain("回车 同步 1 项");
      const want = side === "清单" ? "B" : "A";
      expect([side, savedTheme(repos), await theme(a)]).toEqual([side, want, want]);
      expect((await kp(a)).titles).toEqual([END]);
      await kp(b);
      expect(await theme(b)).toBe(want);
    }
  });
});

/** 直接按键后回车，返回回车前的画面 */
async function pressKeys(sys: Machine, keys: string): Promise<string> {
  const { screen, frames } = fakeScreen(`${keys}\r`);
  expect(await runCli(["sync"], sys, { out: () => {}, err: () => {}, isInteractive: () => true, screen })).toBe(0);
  return frames.at(-1)!;
}

describe("不保存", () => {
  test("按 q：什么都不装、不改、不记，下次照样列出", async () => {
    const { repos, a, b } = await pair();
    await install(a, OBSIDIAN);
    await kp(a);
    await install(b, DOCKER);
    await setTheme(b, "Ayu");
    const [before, own] = [snapshot(repos), records(b)];
    for (let i = 0; i < 2; i++) {
      const { code, rows } = await kp(b, { [SYNC]: "q" });
      expect({ code, rows }).toEqual({ code: 0, rows: ["还原 ● Obsidian | 其他电脑新加", "保存 ● Docker Desktop | 新装的", "保存 ● Zed 的设置 | 改过"] });
    }
    expect([snapshot(repos), records(b), await has(b, OBSIDIAN)]).toEqual([before, own, false]);
  });

  test("按 q：和清单一样的 Obsidian 仓库也不会先记下来", async () => {
    const { repos, b } = await pair();
    const vault = "D:\\notes\\.obsidian\\appearance.json";
    await b.writeFile("C:\\Users\\demo\\AppData\\Roaming\\obsidian\\obsidian.json", JSON.stringify({ vaults: { x: { path: "D:\\notes", ts: 1 } } }));
    await b.writeFile(vault, JSON.stringify({ baseFontSize: 18 }));
    const stored = JSON.parse(repos.get(REPO)!.settings!);
    stored.apps.push({ app: "obsidian", platform: "windows", files: { "appearance.json": { baseFontSize: 18 } } });
    repos.get(REPO)!.settings = JSON.stringify(stored);
    await install(b, DOCKER);
    const own = records(b);
    const state = JSON.parse(await b.readFile("C:\\Users\\demo\\.kitport\\state.json"));
    await kp(b, { [SYNC]: "q" });
    expect(records(b)).toEqual(own);
    expect(JSON.parse(await b.readFile("C:\\Users\\demo\\.kitport\\state.json")).vaults).toEqual(state.vaults);
  });

  test("--yes、显示不了勾选页、--dry-run：说明有变化，但不写仓库，以后照样列出", async () => {
    const { repos, a } = await saved();
    await install(a, DOCKER);
    await setTheme(a, "Ayu");
    const before = snapshot(repos);
    const files = new Map(a.files);
    const preview = await kp(a, {}, ["sync", "--dry-run"]);
    expect(preview.titles).toEqual([]);
    expect(preview.text).toMatch(/会存到清单的本机变化：[^]*Docker Desktop[^]*Zed 的设置/);
    expect(a.files).toEqual(files);
    for (const run of [() => kp(a, {}, ["sync", "--yes"]), () => kp(a, {}, ["sync"], { screen: false })]) {
      const { code, text } = await run();
      expect(code).toBe(0);
      expect(text).toContain("本机有 2 项变化没有存到清单");
    }
    expect([snapshot(repos), await theme(a)]).toEqual([before, "Ayu"]);
    expect((await kp(a)).rows).toEqual(["保存 ● Docker Desktop | 新装的", "保存 ● Zed 的设置 | 改过"]);
  });

  test("--save 只保存、--restore 只还原：另一边不列出，下次照样默认勾选", async () => {
    const { repos, a, b } = await pair();
    await install(a, OBSIDIAN);
    await kp(a);
    await install(b, DOCKER);
    expect((await kp(b, {}, ["sync", "--save"])).rows).toEqual(["保存 ● Docker Desktop | 新装的"]);
    expect([kitOf(repos).includes("docker"), await has(b, OBSIDIAN)]).toEqual([true, false]);
    await install(b, "Git.Git");
    expect((await kp(b, {}, ["sync", "--restore"])).rows).toEqual(["还原 ● Obsidian | 上次没有装"]);
    expect([kitOf(repos).includes("Git.Git"), await has(b, OBSIDIAN)]).toEqual([false, true]);
    expect((await kp(b)).rows).toEqual(["保存 ● Git | 新装的"]);
  });
});

describe("出错", () => {
  test("有软件没装成功：本机的变化仍然存，退出码是 1；不当成卸载，下次默认再装", async () => {
    const { repos, a, b } = await pair();
    await install(a, OBSIDIAN);
    await kp(a);
    await install(b, DOCKER);
    const { exec } = b;
    b.exec = (command, args = [], options) => (args[0] === "install" && args.some((x) => x.toLowerCase() === OBSIDIAN.toLowerCase()) ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "安装失败" }) : exec(command, args, options));
    const { code, text } = await kp(b);
    expect(code).toBe(1);
    expect(text).toContain("✓ 已保存到清单：Docker Desktop");
    for (const part of ["docker", "zed:", "obsidian"]) expect(kitOf(repos)).toContain(part);
    expect((await kp(b)).rows).toEqual(["还原 ● Obsidian | 上次没有装"]);
  });

  test("没装成功的在画面里只写一行；有看得懂的原因才补充，退出码记在日志里", async () => {
    for (const [exitCode, stderr, reason] of [[1, "", undefined], [0x0c, "", "• Obsidian：已取消（没有同意管理员授权，或关掉了安装窗口）"], [1, "网络断开", "• Obsidian：网络断开"]] as const) {
      const { a, b } = await pair();
      await install(a, OBSIDIAN);
      await kp(a);
      const { exec } = b;
      b.exec = (command, args = [], options) => (args[0] === "install" ? Promise.resolve({ exitCode, stdout: "", stderr }) : exec(command, args, options));
      const { screen, kept } = fakeScreen("\r");
      const looks: string[] = [];
      await runCli(["sync"], b, { out: (text, look) => void looks.push(...(look ? (look.lines ?? []) : [text])), err: () => {}, isInteractive: () => true, screen });
      expect(kept.join("\n")).toMatch(/✗ Obsidian +没有装上，下次同步会再试/);
      expect(looks.join("\n")).not.toMatch(/没装好|处理好后重新运行|退出码/);
      if (reason) expect(looks).toContain(reason);
      expect([...b.files].filter(([f]) => /logs[\\/]install-/.test(f)).map(([, text]) => text).join()).toContain('"error"');
    }
  });

  test("设置没有还原成功：本机旧的不会存上去盖掉清单里的，下次默认再还原", async () => {
    const { repos, a, b } = await pair();
    await setTheme(a, "Ayu");
    await kp(a);
    await install(b, DOCKER);
    const { writeFile, renameFile } = b;
    const locked = () => Promise.reject(new Error("EBUSY"));
    b.writeFile = (path, text) => (path.startsWith(ZED) ? locked() : writeFile.call(b, path, text));
    b.renameFile = (from, to) => (to === ZED ? locked() : renameFile.call(b, from, to));
    const { code, text } = await kp(b);
    expect(code).toBe(1);
    expect(text).toContain("✓ 已保存到清单：Docker Desktop");
    expect([savedTheme(repos), await theme(b)]).toEqual(["Ayu", "One Dark"]);
    Object.assign(b, { writeFile, renameFile });
    expect((await kp(b)).rows).toEqual(["还原 ● Zed 的设置 | 其他电脑改过"]);
    expect(await theme(b)).toBe("Ayu");
  });

  /** 真的 GitHub 写入时检查 sha：拿着旧的来写，返回 409 */
  const checkSha = (sys: Machine, repos: FakeRepos, beforeWrite: () => void) => {
    const { exec } = sys;
    sys.exec = async (command, args = [], options): Promise<ExecResult> => {
      const path = args.find((x) => /\/contents\//.test(x));
      if (command !== "gh" || !path || !options?.stdin) return exec(command, args, options);
      beforeWrite();
      const current = repos.get(REPO)![path.includes("settings.json") ? "settings" : "file"];
      const { sha } = JSON.parse(options.stdin);
      if (current !== undefined && sha !== String(Bun.hash(current))) return { exitCode: 1, stdout: "", stderr: "gh: kit.yaml does not match (HTTP 409)" };
      return exec(command, args, options);
    };
    return () => void (sys.exec = exec);
  };

  test("保存时别处同时改了（选的时候，或写入的一刻）：不覆盖，说明原因，下次还能存", async () => {
    for (const when of ["选的时候", "写入时"]) {
      const { repos, a } = await saved();
      await install(a, DOCKER);
      const other = `${kitOf(repos).trimEnd()}\n  java-from-other: { winget: Example.Other }\n`;
      const edit = () => void (repos.get(REPO)!.file = other);
      const restore = checkSha(a, repos, when === "写入时" ? edit : () => {});
      const { code, text } = await kp(a, { [SYNC]: when === "写入时" ? [] : edit });
      expect([when, code, kitOf(repos)]).toEqual([when, 1, other]);
      expect(text).toContain("✗");
      expect(text).not.toContain("✓ 已保存");
      restore();
      expect((await kp(a)).rows).toContain("保存 ● Docker Desktop | 新装的");
      for (const part of ["docker", "Example.Other"]) expect(kitOf(repos)).toContain(part);
    }
  });

  test("仓库里的内容看不懂（如新版 kp 存的）：不覆盖", async () => {
    const { repos, a } = await saved();
    await setTheme(a, "Ayu");
    repos.get(REPO)!.settings = '{"schema_version": 99}';
    const before = snapshot(repos);
    await kp(a);
    expect(snapshot(repos)).toEqual(before);
  });
});

describe("旧版留下的记录", () => {
  test("还原时装的软件没有记过选择，后来被其他电脑从清单删掉：不当成新装的", async () => {
    const { repos, a, b } = await pair();
    await install(a, DOCKER);
    await kp(a);
    await kp(b);
    // 改成旧版留下的样子：只有还原的记录
    const STATE = "C:\\Users\\demo\\.kitport\\state.json";
    const state = JSON.parse(await b.readFile(STATE));
    delete state.initChoices["app:winget:docker.dockerdesktop"];
    await b.writeFile(STATE, JSON.stringify(state));
    const last = (await readSyncedKit(b, `github:${REPO}`))!;
    await saveSyncedKit(b, { ...last, mine: last.mine!.replace(/^.*docker.*\n/m, "") });
    await remove(a, DOCKER);
    await kp(a, { [SYNC]: ["Docker Desktop"] });
    expect((await kp(b)).titles).toEqual([END]);
    expect(kitOf(repos)).not.toContain("docker");
  });

  test("没有 lastAction 的 GitHub 清单：直接双向，不再问", async () => {
    const repos: FakeRepos = new Map([[REPO, { description: DESCRIPTION, file: 'schema_version: 1\npackages:\n  snipaste: { winget: "9P1WXPKB68KX" }\n', settings: formatStored([]) }]]);
    const sys = await pc(repos);
    expect((await kp(sys, { [TO]: "GitHub" }, ["init"])).code).toBe(0);
    await install(sys, DOCKER);
    expect((await kp(sys)).titles).toEqual([SYNC]);
  });
});

describe("用文件来回传", () => {
  const fileOf = async (sys: Machine, path = KIT_FILE) => parseBundle(await sys.readFile(path)) as KitBundle;
  const send = async (from: Machine, to: Machine, path = DOWNLOADED) => to.writeFile(path, await from.readFile(KIT_FILE));
  /** 弹窗里选的文件 */
  const choosing = (sys: Machine, path: string) => {
    const { exec } = sys;
    sys.exec = (command, args = [], options) => (args.join(" ").includes("OpenFileDialog") ? Promise.resolve({ exitCode: 0, stdout: `${path}\r\n`, stderr: "" }) : exec(command, args, options));
  };
  /** A 存成文件，B 从「下载」还原 */
  const files = async () => {
    const [a, b] = [simulatedMachine("new", 0), simulatedMachine("new", 0)];
    await install(a, ZED_APP);
    await setTheme(a, "One Dark");
    const first = await kp(a, { [WHAT]: SAVE, [TO]: "文件" });
    expect(first.text).toEndWith("✓ 已保存：文档\\kitport.json\n下一步：把 文档\\kitport.json 传到另一台电脑，在那里运行 kp sync");
    await send(a, b);
    expect((await kp(b, { [WHAT]: RESTORE })).titles).toEqual([WHAT, FIRST]);
    return { a, b };
  };

  test("「下载」里有新文件就用它，两边的变化一次做完；传回去也一样", async () => {
    const { a, b } = await files();
    await install(b, DOCKER);
    expect((await kp(b)).rows).toEqual(["保存 ● Docker Desktop | 新装的"]);
    await install(a, OBSIDIAN);
    await send(b, a);
    const got = await kp(a);
    expect(got.rows).toEqual(["还原 ● Docker Desktop | 其他电脑新加", "保存 ● Obsidian | 新装的"]);
    expect(got.text).toContain("✓ 在「下载」里找到新的清单 kitport.json（");
    expect(got.text).toEndWith("✓ 已保存到清单：Obsidian");
    await send(a, b, DOWNLOADED.replace(".json", " (1).json"));
    expect((await kp(b)).rows).toEqual(["还原 ● Obsidian | 其他电脑新加"]);
    // 同一份不会再读一遍
    for (const sys of [a, b]) expect(await kp(sys)).toMatchObject({ titles: [END], text: NO_FILE });
  });

  test("以前留在清单旁边的备份：同步一次就收好，只留最新的 1 份；预览时不动", async () => {
    const { b } = await files();
    const old = (day: string) => `${KIT_FILE}.kitport-backup-202612${day}-153715`;
    const text = (id: string) => formatBundle({ kit: "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n", id }, new Date("2026-12-20T00:00:00Z"));
    for (const day of ["21", "22", "23"]) await b.writeFile(old(day), text(day));
    await kp(b, {}, ["sync", "--dry-run"]);
    expect(await b.exists(old("21"))).toBe(true);
    // 参数写错、取消时也不动
    expect((await kp(b, {}, ["sync", "--foo"])).code).toBe(1);
    await install(b, DOCKER);
    await kp(b, { [SYNC]: "q" });
    for (const day of ["21", "22", "23"]) expect(await b.exists(old(day))).toBe(true);
    await kp(b);
    const left = [...b.files.keys()].filter((f) => /backup/i.test(f));
    expect(left).toHaveLength(1);
    expect(left[0]).toEndWith("/.kitport/backups/kitport-20261223-153715.json");
    expect(b.files.get(left[0]!)).toBe(text("23"));
  });

  test("参数写错时不启动 PowerShell；正常同步时提前查「文档」和字体", async () => {
    const { b } = await files();
    const scripts = async (...args: string[]) => {
      const from = b.execCalls.length;
      const { code } = await kp(b, {}, ["sync", ...args]);
      return { code, ran: b.execCalls.slice(from).filter((c) => c.command === "powershell").map((c) => c.args.at(-1)!) };
    };
    for (const args of [["--foo"], ["--save", "--restore"]]) expect(await scripts(...args)).toEqual({ code: 1, ran: [] });
    const { ran } = await scripts();
    for (const part of ["MyDocuments", "SystemFontFamilies"]) expect(ran.filter((s) => s.includes(part))).toHaveLength(1);
  });

  test("直接用 kp 留的备份同步：存进「文档」，不把备份当成以后的清单", async () => {
    const { b } = await files();
    const backup = "C:\\Users\\demo\\.kitport\\backups\\kitport-20261223-153715.json";
    await b.writeFile(backup, await b.readFile(KIT_FILE));
    await kp(b, {}, ["sync", backup]);
    expect(await readLastManifest(b)).toBe(KIT_FILE);
  });

  test("一次同步里，软件列表只读一遍；装完以后重新读", async () => {
    const { a, b } = await files();
    const exports = async () => {
      const { exec } = b;
      let n = 0;
      b.exec = (command, args = [], options) => (command === "winget" && args[0] === "export" && n++, exec(command, args, options));
      await kp(b);
      b.exec = exec;
      return n;
    };
    expect(await exports()).toBe(1);
    await install(a, OBSIDIAN);
    await kp(a);
    await send(a, b);
    expect(await exports()).toBeGreaterThan(1);
  });

  test("两台各自存过、还没互传：先收到的一边也不会把自己新加的当成别处删掉了", async () => {
    const { a, b } = await files();
    await install(a, OBSIDIAN);
    await kp(a);
    await install(b, DOCKER);
    await kp(b);
    await send(b, a);
    expect((await kp(a)).rows).toEqual(["还原 ● Docker Desktop | 其他电脑新加", "保存 ● Obsidian | 新装的"]);
    await send(a, b);
    await kp(b);
    for (const sys of [a, b]) {
      expect(Object.keys((JSON.parse((await fileOf(sys)).kit) as { packages: object }).packages)).toEqual(expect.arrayContaining(["docker-desktop", "obsidian", "zed"]));
      expect([await has(sys, DOCKER), await has(sys, OBSIDIAN)]).toEqual([true, true]);
    }
  });

  test("从清单删除后传过去：对方不会加回，也不会被卸载", async () => {
    const { a, b } = await files();
    await remove(a, ZED_APP);
    await kp(a, { [SYNC]: ["Zed"] });
    await send(a, b);
    await kp(b);
    expect((await fileOf(b)).kit).not.toContain("zed");
    expect(await has(b, ZED_APP)).toBe(true);
  });

  test("文件在 U 盘：选一次就记住，在原处存；换了盘符也找得到", async () => {
    const { a, b } = await files();
    const [E, F] = ["E:\\同步\\kitport.json", "F:\\同步\\kitport.json"];
    await install(a, DOCKER);
    await kp(a);
    await send(a, b, E);
    choosing(b, E);
    expect((await kp(b, { [END]: "o" })).titles).toEqual([END, SYNC]);
    expect(await has(b, DOCKER)).toBe(true);
    await install(b, OBSIDIAN);
    expect((await kp(b)).code).toBe(0);
    expect((await fileOf(b, E)).kit).toContain("obsidian");
    // 盘符变了
    await b.writeFile(F, await b.readFile(E));
    await b.removeFile(E);
    await install(b, "Git.Git");
    expect((await kp(b)).code).toBe(0);
    expect((await fileOf(b, F)).kit).toContain("Git.Git".toLowerCase());
  });

  test("本机有变化时也能选别处的文件：先选文件，再一起同步", async () => {
    const { a, b } = await files();
    await install(a, DOCKER);
    await kp(a);
    await send(a, b, "D:\\kitport.json");
    choosing(b, "D:\\kitport.json");
    await install(b, OBSIDIAN);
    const { titles, rows, text } = await kp(b, { [SYNC]: { first: "o", then: [] } });
    expect(titles).toEqual([SYNC, SYNC]);
    expect(rows).toEqual(["保存 ● Obsidian | 新装的"]);
    expect(text).not.toContain("已取消");
    expect(await has(b, DOCKER)).toBe(true);
    expect((await fileOf(b, "D:\\kitport.json")).kit).toContain("obsidian");
  });

  test("平时同步完不再提醒传文件；第一次存在网盘文件夹里时，说等同步完", async () => {
    const { a, b } = await files();
    const cloud = "C:\\Users\\demo\\OneDrive\\kitport.json";
    await install(a, DOCKER);
    await kp(a);
    await send(a, b, cloud);
    choosing(b, cloud);
    await kp(b, { [END]: "o" });
    await install(b, OBSIDIAN);
    expect((await kp(b)).text).toEndWith("✓ 已保存到清单：Obsidian");
    const c = simulatedMachine("new", 0);
    c.setEnv("OneDrive", "C:\\Users\\demo\\Documents");
    expect((await kp(c, { [WHAT]: SAVE, [TO]: "文件" })).text).toEndWith("等 OneDrive 同步完，再到另一台电脑运行 kp sync");
  });

  test("按 q：不算读过，下次还会用那份新文件", async () => {
    const { a, b } = await files();
    await install(a, DOCKER);
    await kp(a);
    await send(a, b);
    const own = await b.readFile(KIT_FILE);
    for (let i = 0; i < 2; i++) expect((await kp(b, { [SYNC]: "q" })).rows).toEqual(["还原 ● Docker Desktop | 其他电脑新加"]);
    expect(await b.readFile(KIT_FILE)).toBe(own);
  });

  test("「文档」里是新版 kp 存的：不盖掉，以后用收到的那份", async () => {
    const { a } = await files();
    const c = simulatedMachine("new", 0);
    const newer = '{"kitport": 2}';
    await c.writeFile(KIT_FILE, newer);
    await send(a, c);
    await kp(c, { [WHAT]: RESTORE });
    expect(await readLastManifest(c)).toBe(DOWNLOADED);
    await install(a, OBSIDIAN);
    await kp(a);
    await send(a, c, DOWNLOADED.replace(".json", " (1).json"));
    await install(c, DOCKER);
    expect((await kp(c)).code).toBe(0);
    expect(await has(c, OBSIDIAN)).toBe(true);
    expect(await c.readFile(KIT_FILE)).toBe(newer);
    expect((await fileOf(c, (await readLastManifest(c))!)).kit).toContain("docker");
  });

  test("「文档」里原来是另一份清单：先备份再换成收到的，以后就是双向", async () => {
    const { a } = await files();
    const c = simulatedMachine("new", 0);
    await c.writeFile(KIT_FILE, formatBundle({ kit: "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n", id: "另一份" }, new Date("2030-01-01T00:00:00Z")));
    await send(a, c);
    expect((await kp(c, { [WHAT]: RESTORE })).text).toMatch(/已备份.*kitport-\d{8}-\d{6}\.json/);
    await install(c, DOCKER);
    expect((await kp(c)).titles).toEqual([SYNC]);
  });

  test("「下载」里别人的清单不会拿来用", async () => {
    const { b } = await files();
    await b.writeFile(DOWNLOADED, formatBundle({ kit: "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n", id: "别人的" }));
    expect(await kp(b)).toMatchObject({ titles: [END], text: NO_FILE });
  });
});

describe("换个地方存清单，不用加参数", () => {
  const TO_ACCOUNT = "存到哪个 GitHub 账号？";
  const send = async (from: Machine, to: Machine, path = DOWNLOADED) => to.writeFile(path, await from.readFile(KIT_FILE));
  const packagesOf = (text: string) => Object.keys((JSON.parse(text).kit as { packages: object }).packages);
  /** 装好 gh 但没登录：登录时按 logins 的顺序 */
  const machine = async (repos: FakeRepos, logins?: string[]) => {
    const sys = simulatedMachine("new", 0, repos, logins);
    await install(sys, "GitHub.cli");
    return sys;
  };
  /** A 存成文件；清单里还有本机没装的 Firefox（带设置的 Obsidian 也没装） */
  const fileUser = async (repos: FakeRepos = new Map(), logins?: string[]) => {
    const a = await machine(repos, logins);
    await install(a, ZED_APP);
    await setTheme(a, "One Dark");
    await kp(a, { [WHAT]: SAVE, [TO]: "文件" });
    const bundle = JSON.parse(await a.readFile(KIT_FILE));
    bundle.kit.packages.firefox = { winget: "Mozilla.Firefox" };
    bundle.kit.packages.obsidian = { winget: OBSIDIAN };
    bundle.settings.apps.push({ app: "obsidian", platform: "windows", files: { "appearance.json": { baseFontSize: 18 } } });
    bundle.saved_at = "2030-01-01T00:00:00.000Z";
    bundle.history = [JSON.parse(await a.readFile(KIT_FILE)).saved_at];
    await a.writeFile(KIT_FILE, JSON.stringify(bundle));
    // 别处新加的这两个不装
    await kp(a, { [SYNC]: ["Firefox", "Obsidian"] });
    return { repos, a };
  };

  test("入口：都在底部操作里，不在列表里；没有新文件时才能选文件", async () => {
    const a = simulatedMachine("new", 0);
    await install(a, ZED_APP);
    await kp(a, { [WHAT]: SAVE, [TO]: "文件" });
    const none = await kp(a, { [END]: { first: "c", then: [] }, [SWITCH]: "q" });
    expect(none.page(END)).toBe([`  ${NO_FILE}`, "  本机和上次的清单一致。收到了新文件的话，按 o 选择", "  回车 结束   o 选择文件   c 切换同步方式"].join("\n"));
    expect(none.page(SWITCH)).toBe(["  切换同步方式", "❯ ● 文件     现在用的，文档\\kitport.json", "  ○ GitHub   不用再传文件", "", "  回车 确定   ↑↓ 选择   q 返回"].join("\n"));
    await install(a, DOCKER);
    const { page, rows } = await kp(a, { [SYNC]: "q" });
    expect(rows).toEqual(["保存 ● Docker Desktop | 新装的"]);
    expect(page(SYNC)).toEndWith("\n  回车 同步 1 项   空格 勾选   q 取消\n  a 全选   o 选择文件   c 切换同步方式");
    // 收到了新文件：不用再选
    const b = simulatedMachine("new", 0);
    await send(a, b);
    await kp(b, { [WHAT]: RESTORE });
    await kp(a);
    await send(a, b);
    expect((await kp(b, { [SYNC]: "q" })).page(SYNC)).toEndWith("\n  a 全选   c 切换同步方式");

    const { a: online } = await pair();
    const same = await kp(online, { [END]: { first: "c", then: [] }, [SWITCH]: "q" });
    expect(same.page(END)).toBe("  软件和设置都和清单一致\n  回车 结束   c 切换同步方式");
    expect(same.page(SWITCH)!.split("\n").map((l) => l.trimEnd())).toEqual(["  切换同步方式", `❯ ● GitHub             现在用的，${REPO}`, "  ○ 文件               不用登录，要自己传文件", "  ○ 其他 GitHub 账号", "", "  回车 确定   ↑↓ 选择   q 返回"]);
  });

  test("GitHub 上还没有：整份存过去，本机没装的软件和设置也在；同时勾的变化一起存；原来的文件不动", async () => {
    const { repos, a } = await fileUser();
    await install(a, DOCKER);
    const before = await a.readFile(KIT_FILE);
    const { code, text, titles } = await kp(a, { [SYNC]: "c", [SWITCH]: "GitHub" });
    expect({ code, titles }).toEqual({ code: 0, titles: [SYNC, SWITCH] });
    for (const part of ["zed:", "firefox", "obsidian", "docker"]) expect(kitOf(repos)).toContain(part);
    expect(JSON.parse(repos.get(REPO)!.settings!).apps.map((s: { app: string }) => s.app).sort()).toEqual(["obsidian", "zed"]);
    expect(await a.readFile(KIT_FILE)).toBe(before);
    expect(text).toMatch(/✓ 原来的清单 {3}软件 5 项，软件设置 2 项\n✓ Docker Desktop +新装的\n✓ 已改用 GitHub$/);
    expect(text).not.toMatch(/还留着|传到另一台|其他电脑同步时/);
    // 以后就用 GitHub；没装的不会又默认装上
    expect((await kp(a)).rows).toEqual(["还原 ○ Firefox | 本机没装", "还原 ○ Obsidian | 本机没装"]);
    await install(a, "Git.Git");
    await kp(a);
    expect(kitOf(repos)).toContain("git.git");
  });

  test("没有变化时从那一页换：一样整份存过去", async () => {
    const repos: FakeRepos = new Map();
    const a = await machine(repos);
    await install(a, ZED_APP);
    await setTheme(a, "One Dark");
    await kp(a, { [WHAT]: SAVE, [TO]: "文件" });
    const { code, titles, text } = await kp(a, { [END]: "c", [SWITCH]: "GitHub" });
    expect({ code, titles }).toEqual({ code: 0, titles: [END, SWITCH] });
    expect([kitOf(repos).includes("zed:"), savedTheme(repos)]).toEqual([true, "One Dark"]);
    expect(text).toContain("✓ 已改用 GitHub");
    expect(await kp(a)).toMatchObject({ titles: [END], text: expect.stringContaining(SAME) });
  });

  test("同步途中本机的记录没了、也写不进去：照样能换，不出错", async () => {
    for (const change of [true, false]) {
      const { a } = await pair();
      if (change) await install(a, DOCKER);
      const { writeFile } = a;
      a.writeFile = async (path, text) => {
        if (/synced-kit/.test(path)) {
          for (const f of [...a.files.keys()]) if (/synced-kit/.test(f)) a.files.delete(f);
          throw new Error("磁盘已满");
        }
        return writeFile(path, text);
      };
      const { code, text } = await kp(a, { [change ? SYNC : END]: "c", [SWITCH]: "文件" });
      expect([change, code]).toEqual([change, 0]);
      expect(text).toEndWith("✓ 已改用文件：文档\\kitport.json");
      expect(await readLastManifest(a)).toBe(KIT_FILE);
    }
  });

  test("另一台也换：GitHub 上已经有，两边对一遍，不覆盖，也不丢", async () => {
    const { repos, a } = await fileUser();
    const b = await machine(repos);
    await send(a, b);
    await kp(b, { [WHAT]: RESTORE, [FIRST]: ["Firefox", "Obsidian"] });
    await install(a, "jqlang.jq");
    await setTheme(a, "A");
    await kp(a, { [SYNC]: "c", [SWITCH]: "GitHub" });
    // GitHub 上没有、只在 B 的文件里的
    repos.get(REPO)!.file = kitOf(repos).replace(/^ {2}firefox:.*\n(?: {4}.*\n)*/m, "");
    expect(kitOf(repos)).not.toContain("firefox");
    await install(b, DOCKER);
    await setTheme(b, "B");
    const { titles, rows, page, text, code } = await kp(b, { [SYNC]: "c", [SWITCH]: "GitHub" });
    expect({ code, titles }).toEqual({ code: 0, titles: [SYNC, SWITCH, "和 GitHub 上的清单对一遍"] });
    expect(rows).toContain("保存 ● Docker Desktop | 新装的");
    const second = rowsOf(page("和 GitHub 上的清单对一遍")!).map((r) => `${r.on ? "●" : "○"} ${r.name} | ${r.detail}`);
    expect(second).toEqual(["● jq | 本机没装", "○ Obsidian | 本机没装", "○ Zed 的设置 | 用清单的", "○ Zed 的设置 | 用本机的", "● Docker Desktop | GitHub 上没有", "● Firefox | 原文件有，本机没装"]);
    expect(page("和 GitHub 上的清单对一遍")).toContain("两边不同，选一个");
    for (const part of ["zed:", "jq", "docker", "firefox", "obsidian"]) expect(kitOf(repos)).toContain(part);
    expect([await has(b, "jqlang.jq"), await has(b, "Mozilla.Firefox"), savedTheme(repos), await theme(b)]).toEqual([true, false, "A", "B"]);
    expect(text).toMatch(/✓ 已改用 GitHub[^]*还没有同步：Zed 的设置/);
    await kp(a);
    expect(await has(a, DOCKER)).toBe(true);
  });

  test("原来那份里的商店软件本机装了：不说没装", async () => {
    const repos: FakeRepos = new Map();
    const a = await machine(repos);
    // 本机的 Snipaste 是从商店装的，清单里写哪个 ID 都算装了
    await kp(a, { [WHAT]: SAVE, [PICK]: ["Snipaste"], [TO]: "文件" });
    const saved = JSON.parse(await a.readFile(KIT_FILE));
    repos.set(REPO, { description: DESCRIPTION, file: "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n" });
    for (const id of ["9P1WXPKB68KX", "liule.Snipaste"]) {
      const kit = { ...saved.kit, packages: { ...saved.kit.packages, snipaste: { winget: id }, firefox: { winget: "Mozilla.Firefox" } } };
      await a.writeFile(KIT_FILE, JSON.stringify({ ...saved, kit, saved_at: "2030-01-01T00:00:00.000Z", history: [saved.saved_at] }));
      const title = "和 GitHub 上的清单对一遍";
      const { page } = await kp(a, { [SYNC]: "c", [SWITCH]: "GitHub", [title]: "q" });
      const details = Object.fromEntries(rowsOf(page(title)!).map((r) => [r.name, r.detail]));
      expect([id, details.Snipaste, details.Firefox]).toEqual([id, "原文件有", "原文件有，本机没装"]);
    }
  });

  test("对一遍时按 q、登录没成功、连不上：什么都不变，仍然用文件", async () => {
    for (const how of ["q", "登录", "写不进"]) {
      const { repos, a } = await fileUser();
      if (how === "q") repos.set(REPO, { description: DESCRIPTION, file: "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n" });
      const { exec, execInteractive } = a;
      if (how === "登录") a.execInteractive = async () => 1;
      if (how === "写不进") a.exec = (command, args = [], options) => (command === "gh" && args.includes("--method") ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "gh: Server Error (HTTP 500)" }) : exec(command, args, options));
      await install(a, DOCKER);
      const [before, remote] = [await a.readFile(KIT_FILE), structuredClone([...repos])];
      const { text } = await kp(a, { [SYNC]: "c", [SWITCH]: "GitHub", ...(how === "q" && { "和 GitHub 上的清单对一遍": "q" }) });
      expect([how, text.includes("没有换地方，仍然用原来的清单。")]).toEqual([how, true]);
      expect([how, await a.readFile(KIT_FILE), [...repos], await readLastManifest(a)]).toEqual([how, before, remote, KIT_FILE]);
      Object.assign(a, { exec, execInteractive });
      expect((await kp(a, { [SYNC]: "q" })).rows).toContain("保存 ● Docker Desktop | 新装的");
    }
  });

  test("已经登录过 gh：先问存到哪个账号，不会悄悄建到别的账号里", async () => {
    const { repos, a } = await fileUser(new Map(), ["bob", "alice"]);
    await a.exec("gh", ["auth", "login"]);
    const quit = await kp(a, { [SYNC]: "c", [SWITCH]: "GitHub", [TO_ACCOUNT]: "q" });
    expect(quit.page(TO_ACCOUNT)).toContain("❯ ● bob");
    expect(repos.size).toBe(0);
    await kp(a, { [SYNC]: "c", [SWITCH]: "GitHub", [TO_ACCOUNT]: "其他 GitHub 账号" });
    expect([...repos.keys()]).toEqual([REPO]);
  });

  test("从 GitHub 改用文件：整份存成文件，另一台传到「下载」后也能换", async () => {
    const { repos, a, b } = await pair();
    repos.get(REPO)!.file += "  firefox: { winget: Mozilla.Firefox }\n";
    await kp(a, { [SYNC]: ["Firefox"] });
    await install(a, DOCKER);
    const before = snapshot(repos);
    const { text, titles } = await kp(a, { [SYNC]: "c", [SWITCH]: "文件" });
    expect(titles).toEqual([SYNC, SWITCH]);
    expect(text).toEndWith("✓ 已改用文件：文档\\kitport.json");
    expect(packagesOf(await a.readFile(KIT_FILE)).sort()).toEqual(["docker-desktop", "firefox", "gh", "snipaste", "zed"]);
    expect(snapshot(repos)).toEqual(before);

    await send(a, b);
    await install(b, "jqlang.jq");
    const second = await kp(b, { [SYNC]: "c", [SWITCH]: "文件" });
    expect(second.titles).toEqual([SYNC, SWITCH, "和文件里的清单对一遍"]);
    expect(await has(b, DOCKER)).toBe(true);
    expect(packagesOf(await b.readFile(KIT_FILE))).toEqual(expect.arrayContaining(["docker-desktop", "firefox", "jq", "zed"]));
    // 传回来照常同步
    await send(b, a);
    expect((await kp(a)).rows).toContain("还原 ● jq | 其他电脑新加");
  });

  test("以前用文件时留下的清单：里面有别的内容时先备份再换", async () => {
    const { a } = await pair();
    await a.writeFile(KIT_FILE, formatBundle({ kit: "schema_version: 1\npackages:\n  bun: { winget: Oven-sh.Bun }\n", id: "旧的" }));
    await install(a, DOCKER);
    await kp(a, { [SYNC]: "c", [SWITCH]: "文件" });
    expect([...a.files.keys()].some((f) => /\/\.kitport\/backups\/kitport-\d{8}-\d{6}\.json$/.test(f))).toBe(true);
    expect(packagesOf(await a.readFile(KIT_FILE))).toContain("docker-desktop");
  });

  test("换 GitHub 账号：新账号没有清单就整份存过去；取消时换回原来的账号", async () => {
    const { repos, a } = await pair();
    await install(a, DOCKER);
    const account = async () => JSON.parse((await a.exec("gh", ["api", "-i", "user"])).stdout.split("\r\n\r\n")[1]!).login;
    const before = snapshot(repos);
    const { text } = await kp(a, { [SYNC]: "c", [SWITCH]: "其他 GitHub 账号" });
    expect(text).toContain("✓ 已改用 bob 的 GitHub");
    expect(repos.get("bob/my-kit")!.file).toContain("docker");
    expect(snapshot(repos)).toEqual(before);
    expect(await account()).toBe("bob");

    // 换回去：那边已经有清单，对一遍时取消
    await install(a, "jqlang.jq");
    const back = await kp(a, { [SYNC]: "c", [SWITCH]: "其他 GitHub 账号", "换成哪个 GitHub 账号？": "alice", "和 GitHub 上的清单对一遍": "q" });
    expect(back.text).toContain("没有换地方");
    expect([await account(), await readLastManifest(a)]).toEqual(["bob", "github:bob/my-kit"]);
  });

  test("登录的账号和清单对不上：换回去，或改用现在的账号，不丢内容", async () => {
    for (const choice of ["换回 alice", "改用 bob 的清单"]) {
      const { repos, a } = await saved();
      await a.exec("gh", ["auth", "login"]);
      const { titles, text, code } = await kp(a, { "现在登录的是 bob，清单在 alice 下": choice });
      expect([choice, code, titles[0]]).toEqual([choice, 0, "现在登录的是 bob，清单在 alice 下"]);
      expect(await readLastManifest(a)).toBe(choice === "换回 alice" ? `github:${REPO}` : "github:bob/my-kit");
      if (choice !== "换回 alice") {
        expect(repos.get("bob/my-kit")!.file).toContain("zed:");
        expect(text).toContain("✓ 已改用 bob 的 GitHub");
      }
      expect((await kp(a)).titles).toEqual([END]);
    }
  });

  /** 两种方式各一台：清单里都有 Zed，本机都新装了 Docker、改了主题 */
  const changed = async (now: "GitHub" | "文件") => {
    const { repos, a } = now === "GitHub" ? await pair() : await fileUser();
    await install(a, DOCKER);
    await setTheme(a, "Ayu");
    /** 清单现在的内容：软件、Zed 的主题 */
    const kit = async () => {
      if (now === "GitHub") return { text: kitOf(repos), theme: savedTheme(repos) };
      const text = await a.readFile(KIT_FILE);
      return { text, theme: JSON.parse(text).settings.apps.find((s: { app: string }) => s.app === "zed").files["settings.json"].theme };
    };
    return { repos, a, kit };
  };

  test("按 c 后选现在用的、或按 q：回到原来的页面，改过的勾选还在，照常同步", async () => {
    for (const now of ["GitHub", "文件"] as const) {
      for (const back of [now, "q"]) {
        const { a, kit } = await changed(now);
        const last = await readLastManifest(a);
        const { code, titles, visits, text } = await kp(a, { [SYNC]: { first: ["Docker Desktop", "c"], then: [] }, [SWITCH]: back });
        expect([now, back, code, titles]).toEqual([now, back, 0, [SYNC, SWITCH, SYNC]]);
        expect(visits[0]).toContain("保存 ● Docker Desktop | 新装的");
        expect(visits[1]).toEqual(visits[0]!.map((r) => r.replace("● Docker", "○ Docker")));
        expect(text).toEndWith("✓ 已保存到清单：Zed 的设置");
        const saved = await kit();
        expect([saved.text.includes("docker"), saved.theme, await readLastManifest(a)]).toEqual([false, "Ayu", last]);
      }
    }
  });

  test("按 c 又回来，再按 q：什么都不存，也不记", async () => {
    const { repos, a } = await changed("GitHub");
    const [before, own] = [snapshot(repos), records(a)];
    const { code, titles } = await kp(a, { [SYNC]: { first: ["Docker Desktop", "c"], then: "q" }, [SWITCH]: "q" });
    expect({ code, titles }).toEqual({ code: 0, titles: [SYNC, SWITCH, SYNC] });
    expect([snapshot(repos), records(a)]).toEqual([before, own]);
  });

  test("切换时：勾着的一起存过去，没勾的不存，以后还列出来；要还原的照样还原", async () => {
    for (const now of ["GitHub", "文件"] as const) {
      const { repos, a } = await changed(now);
      if (now === "GitHub") repos.get(REPO)!.file += "  firefox: { winget: Mozilla.Firefox }\n";
      const { code, titles } = await kp(a, { [SYNC]: now === "GitHub" ? ["Docker Desktop", "c"] : ["还原/Firefox", "Docker Desktop", "c"], [SWITCH]: now === "GitHub" ? "文件" : "GitHub" });
      expect([now, code, titles]).toEqual([now, 0, [SYNC, SWITCH]]);
      expect(await has(a, "Mozilla.Firefox")).toBe(true);
      const file = now === "GitHub" ? JSON.parse(await a.readFile(KIT_FILE)) : undefined;
      const text = file ? JSON.stringify(file.kit) : kitOf(repos);
      const saved = file ? file.settings.apps.find((s: { app: string }) => s.app === "zed").files["settings.json"].theme : savedTheme(repos);
      expect([now, text.includes("firefox"), text.includes("docker"), saved]).toEqual([now, true, false, "Ayu"]);
      expect((await kp(a, { [SYNC]: "q" })).rows).toContain("保存 ○ Docker Desktop | 新装的");
    }
  });

  test("结束页：按 c 看一眼又回来、按 q、回车，都只是结束，什么都不写", async () => {
    const online = await pair();
    const offline = simulatedMachine("new", 0);
    await install(offline, ZED_APP);
    await kp(offline, { [WHAT]: SAVE, [TO]: "文件" });
    for (const sys of [online.a, offline]) {
      // 第一次同步会补全本机的记录，之后才不变
      expect((await kp(sys)).titles).toEqual([END]);
      for (const step of ["q", [], { first: "c", then: "q" }, { first: "c", then: [] }] as Steps[string][]) {
        const looks = typeof step === "object" && !Array.isArray(step);
        const [before, own, count, last] = [snapshot(online.repos), records(sys), writes(sys), await readLastManifest(sys)];
        const file = sys.files.get(KIT_FILE);
        const { code, titles, text, ends } = await kp(sys, { [END]: step, ...(looks && { [SWITCH]: "q" }) });
        expect({ code, titles }).toEqual({ code: 0, titles: looks ? [END, SWITCH, END] : [END] });
        // 用文件时不说「一致」：新文件可能放在别处
        expect(text).toEndWith(sys === offline ? NO_FILE : SAME);
        expect(ends).toEqual([sys === offline ? NO_FILE : "软件和设置都和清单一致"]);
        expect([snapshot(online.repos), records(sys), writes(sys) - count, await readLastManifest(sys), sys.files.get(KIT_FILE)]).toEqual([before, own, 0, last, file]);
      }
    }
  });

  test("结束页按 c：GitHub 改用文件；没换成时仍然用原来的", async () => {
    const { repos, a } = await pair();
    const before = snapshot(repos);
    const { execInteractive } = a;
    a.execInteractive = async () => 1;
    const failed = await kp(a, { [END]: "c", [SWITCH]: "其他 GitHub 账号" });
    expect(failed.text).toContain("没有换地方，仍然用原来的清单。");
    expect(await readLastManifest(a)).toBe(`github:${REPO}`);
    a.execInteractive = execInteractive;
    const { code, titles, text } = await kp(a, { [END]: "c", [SWITCH]: "文件" });
    expect({ code, titles }).toEqual({ code: 0, titles: [END, SWITCH] });
    expect(text).toEndWith("✓ 已改用文件：文档\\kitport.json");
    expect(packagesOf(await a.readFile(KIT_FILE))).toContain("zed");
    expect([snapshot(repos), await readLastManifest(a)]).toEqual([before, KIT_FILE]);
  });

  test("--yes、--dry-run、显示不了画面：不停在结束页，也不提问", async () => {
    const online = await pair();
    const offline = simulatedMachine("new", 0);
    await install(offline, ZED_APP);
    await kp(offline, { [WHAT]: SAVE, [TO]: "文件" });
    for (const sys of [online.a, offline]) {
      for (const [args, options, said] of [[["sync", "--yes"], {}, "✓ 软件和开发环境都已装好"], [["sync", "--dry-run"], {}, "没有需要安装的内容。"], [["sync"], { screen: false }, "✓ 软件和开发环境都已装好"]] as const) {
        const count = writes(sys);
        const { code, titles, text } = await kp(sys, {}, [...args], options);
        expect([args, code, titles, writes(sys) - count]).toEqual([args, 0, [], 0]);
        expect(text).toContain(said);
        expect(text).not.toMatch(/切换同步方式|选择文件|\[Y\/n\]|\[y\/N\]/);
      }
    }
  });

  test("还原时有一项失败：退出码是 1，不出现结束页；按过 s、换了地方也一样", async () => {
    for (const how of ["直接同步", "看一眼又回来", "换成文件"]) {
      const { a, b } = await pair();
      await install(a, OBSIDIAN);
      await kp(a);
      const { exec } = b;
      b.exec = (command, args = [], options) => (args[0] === "install" ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "安装失败" }) : exec(command, args, options));
      const steps: Steps = how === "直接同步" ? {} : how === "换成文件" ? { [SYNC]: "c", [SWITCH]: "文件" } : { [SYNC]: { first: "c", then: [] }, [SWITCH]: "q" };
      const { code, titles, ends } = await kp(b, steps);
      expect([how, code, titles]).toEqual([how, 1, how === "直接同步" ? [SYNC] : how === "换成文件" ? [SYNC, SWITCH] : [SYNC, SWITCH, SYNC]]);
      expect(ends.at(-1)).toBe(how === "换成文件" ? "已改用文件，还有几项没有处理" : "同步完成，还有几项没有处理");
      b.exec = exec;
      expect((await kp(b, { [SYNC]: "q" })).rows).toEqual(["还原 ● Obsidian | 上次没有装"]);
    }
  });

  /** B 的仓库在 GitHub 上被改成了公开的 */
  const publicPair = async () => {
    const { repos, a, b } = await pair();
    const { exec } = b;
    b.exec = async (command, args = [], options) => {
      const result = await exec(command, args, options);
      return command === "gh" ? { ...result, stdout: result.stdout.replace(/"private": ?true/g, '"private":false') } : result;
    };
    return { repos, a, b };
  };
  const NOT_SAVED = "仓库是公开的，不会把本机的变化存进去。";

  test("仓库是公开的，没有要还原的：说明不存，不说都一致，也能换地方", async () => {
    const { repos, b } = await publicPair();
    const count = writes(b);
    const same = await kp(b);
    expect(same).toMatchObject({ code: 0, titles: [END], ends: ["没有新的变化"] });
    expect(same.text).toContain(NOT_SAVED);
    await install(b, DOCKER);
    const changed = await kp(b);
    expect(changed).toMatchObject({ code: 0, titles: [END] });
    expect(changed.text).toContain(NOT_SAVED);
    expect(changed.ends).toHaveLength(1);
    expect([writes(b) - count, kitOf(repos).includes("docker")]).toEqual([0, false]);
  });

  test("仓库是公开的，有要还原的：照样还原，不存本机的", async () => {
    const { repos, a, b } = await publicPair();
    await install(a, OBSIDIAN);
    await kp(a);
    await install(b, DOCKER);
    const count = writes(b);
    const got = await kp(b);
    expect(got).toMatchObject({ code: 0, titles: [SYNC], rows: ["还原 ● Obsidian | 其他电脑新加"] });
    expect(got.text).toContain(NOT_SAVED);
    expect([await has(b, OBSIDIAN), writes(b) - count, kitOf(repos).includes("docker")]).toEqual([true, 0, false]);
  });

  test("仓库是公开的，还原完、或一项没勾：也有结尾", async () => {
    const { a, b } = await publicPair();
    await install(a, OBSIDIAN);
    await kp(a);
    const none = await kp(b, { [SYNC]: ["Obsidian"] });
    const done = await kp(b, { [SYNC]: ["Obsidian"] });
    expect(await has(b, OBSIDIAN)).toBe(true);
    expect([none.ends.length, done.ends.length]).toEqual([1, 1]);
  });

  test("仓库是公开的，按 c 改用文件：换过去，或说明没有换成", async () => {
    const { a, b } = await publicPair();
    await install(a, OBSIDIAN);
    await kp(a);
    const { titles, text } = await kp(b, { [SYNC]: "c", [SWITCH]: "文件" });
    expect(titles).toEqual([SYNC, SWITCH]);
    const moved = (await readLastManifest(b)) === KIT_FILE;
    expect(text).toContain(moved ? "✓ 已改用文件" : "没有换地方");
  });
});

// 真机发现（2026-12-24）：两台装的 Chrome 安装 ID 不同，互相覆盖清单，另一台就说没装
describe("同一个软件，两台电脑的安装 ID 不同", () => {
  const [CHROME, CHROME_EXE] = ["Google.Chrome", "Google.Chrome.EXE"];

  test("算同一个软件：不说没装，不来回改清单；卸载了也认得出来", async () => {
    for (const [first, second] of [[CHROME, CHROME_EXE], [CHROME_EXE, CHROME]] as const) {
      const { repos, a, b } = await pair();
      await install(a, first);
      await install(b, second);
      await kp(a);
      const before = snapshot(repos);
      for (const sys of [b, a, b, a]) expect([first, (await kp(sys)).titles]).toEqual([first, [END]]);
      expect(snapshot(repos)).toEqual(before);
      expect((await kp(b, {}, ["check"], { screen: false })).text).toContain("都和清单一致");
      await remove(b, second);
      expect((await kp(b)).rows).toEqual(["删除 ○ Google Chrome | 本机已卸载"]);
    }
  });

  test("旧版已经改乱的清单：升级后就不再说没装", async () => {
    const { repos, a } = await pair();
    await install(a, CHROME);
    await kp(a);
    repos.get(REPO)!.file = kitOf(repos).replace(/google\.chrome\b/i, CHROME_EXE);
    expect(kitOf(repos)).toContain(CHROME_EXE);
    for (let i = 0; i < 2; i++) expect((await kp(a)).titles).toEqual([END]);
  });
});
