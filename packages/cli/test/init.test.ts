import { describe, expect, test } from "bun:test";
import { simulatedMachine } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";
import { presentOf } from "../src/scan-view.ts";
import { fakeScreen } from "./fake-screen.ts";

const DRAFT = "C:\\Users\\demo\\.kitport\\init-draft.json";

type Sys = ReturnType<typeof simulatedMachine>;

interface Steps {
  /** 单选页依次选哪一行（写名称）；空字符串是直接回车，q 是取消。每一页都要写明 */
  choose?: string[];
  /** 依次回答文字提问 */
  answers?: string[];
  /** 选软件和设置的那一页：依次切换哪几行（设置写「Zed 的设置」），或者直接写按键；默认直接回车 */
  kit?: string | string[];
  /** kp sync 的那一页：依次切换哪几行（名称一样时后面写上说明，如「Zed 的设置 用本机的」）；默认直接回车 */
  sync?: string[];
  /** kp sync 没有要选的时最后那一页：依次按哪个操作（写名称，如「选择文件」）；空字符串是回车结束。每一页都要写明 */
  end?: string[];
  /** 其他勾选页里的按键，默认直接回车 */
  remove?: string;
  replace?: string;
}
const KIT = "选择要保存的软件和设置";
const LISTS = { remove: "勾选要从清单里删除的内容", replace: "勾选要用本机设置换掉的软件" } as const;
const RESTORE_PAGE = "选择要还原的内容";
const SYNC_PAGES = [RESTORE_PAGE, "清单有更新", "本机有变化", "清单和本机都有变化", "没有新的变化，这些还没有同步", "有几项需要你选择"];
const END_PAGES = ["软件和设置都和清单一致", "没有新的变化", "没有要还原的", "没有找到新的清单文件"];
const REMOVE = "从清单里删除本机没有的内容…";
const RESELECT = "重新选择要同步的内容…";
const RESTORE = "还原到本机";
const OTHER_ACCOUNT = "其他 GitHub 账号";

/** 勾选页里的行；设置那一组的写成「Zed 的设置」 */
function rowsOf(page: string) {
  let group = "";
  return page.split("\n").flatMap((l) => {
    const [, cursor, name, detail] = /^([❯ ]) [●○] (.+?)(?: {3,}(.*))?$/.exec(l) ?? [];
    if (!name) {
      group = l.trim();
      return [];
    }
    return [{ focused: cursor === "❯", name: group === "软件设置" && !name.includes("的设置") ? `${name.trim()} 的设置` : name.trim(), detail: detail?.trim() }];
  });
}
/** 依次移到这几行按空格，最后回车 */
function togglesOf(page: string, names: string[]): string {
  const rows = rowsOf(page);
  let at = rows.findIndex((r) => r.focused);
  const keys = names.map((name) => {
    const to = rows.findIndex((r) => r.name === name || `${r.name} ${r.detail}` === name);
    if (to < 0) throw new Error(`没有「${name}」这一行：\n${page}`);
    const moves = (to < at ? "\x1b[A" : "\x1b[B").repeat(Math.abs(to - at));
    at = to;
    return `${moves} `;
  });
  return `${keys.join("")}\r`;
}
/** 勾选页里「软件设置」这一组 */
const settingsGroup = (page: string) => page.slice(page.indexOf("\n  软件设置\n")).split("\n\n")[0]!;

/** pages：每个单选页按键后的样子；page：最后一次的保存页。都去掉了行首空格。syncPage：kp sync 那一页刚出现时的样子；endPage：没有要选的时最后那一页，去掉了行首空格。没有出现时为空 */
async function kp(sys: Sys, args: string[], { choose = [], answers = [], kit = "\r", sync = [], end = [], ...lists }: Steps) {
  const lines: string[] = [];
  const pages: string[] = [];
  let syncPage = "";
  let endPage = "";
  const say = (t: string) => void lines.push(t);
  // runCli 会把抛出的错误变成退出码 1，所以另外记下来
  let missing: string | undefined;
  const stop = (reason: string): never => {
    missing = reason;
    throw new Error(reason);
  };
  const { screen, frames } = fakeScreen("");
  // 说明前的圆点不影响内容
  const current = () => frames.at(-1)!.split("\n").map((l) => l.trim().replace(/^• /, ""));
  screen.readKeys = async (onKey) => {
    const shown = current();
    if (!shown.at(-1)!.includes("   ↑↓ 选择   ")) {
      const isSync = SYNC_PAGES.includes(shown[0]!);
      if (isSync) syncPage = frames.at(-1)!;
      if (isSync || shown[0] === KIT) {
        const step = isSync ? sync : kit;
        try {
          return await fakeScreen(typeof step === "string" ? step : togglesOf(frames.at(-1)!, step)).screen.readKeys(onKey);
        } catch (e) {
          return stop((e as Error).message);
        }
      }
      if (END_PAGES.includes(shown[0]!)) {
        endPage = shown.join("\n");
        const step = end.shift();
        if (step === undefined) return stop(`没有准备最后一页按什么：\n${endPage}`);
        const key = step === "" ? "\r" : shown.at(-1)!.split("   ").find((k) => k.slice(2) === step)?.[0];
        if (key === undefined) return stop(`没有「${step}」这个操作：\n${endPage}`);
        return fakeScreen(key).screen.readKeys(onKey);
      }
      const list = (Object.keys(LISTS) as (keyof typeof LISTS)[]).find((k) => shown[0]!.startsWith(LISTS[k]));
      if (!list) return stop(`没想到会出现这一页：\n${shown.join("\n")}`);
      return fakeScreen(lists[list] ?? "\r").screen.readKeys(onKey);
    }
    const step = choose.shift();
    if (step === undefined) return stop(`没有准备选哪一行：\n${shown.join("\n")}`);
    const rows = shown.filter((l) => /^(❯ ●|○) /.test(l));
    const names = rows.map((l) => l.replace(/^(❯ ●|○) /, "").split(/ {2,}/)[0]);
    const to = names.indexOf(step);
    if (step !== "" && step !== "q" && to < 0) stop(`没有「${step}」这一行：\n${shown.join("\n")}`);
    const down = to < 0 ? 0 : (to - rows.findIndex((l) => l.startsWith("❯")) + rows.length) % rows.length;
    const result = await fakeScreen("\x1b[B".repeat(down) + (step === "q" ? "q" : "\r")).screen.readKeys(onKey);
    pages.push(current().join("\n"));
    return result;
  };
  const ask = async (prompt: string) => {
    lines.push(prompt);
    return answers.shift() ?? stop(`没有准备回答：${prompt}`);
  };
  const code = await runCli(args, sys, { out: say, err: say, ask, isInteractive: () => true, screen });
  expect(missing).toBeUndefined();
  expect({ choose, answers, end }).toEqual({ choose: [], answers: [], end: [] });
  if (sync.length > 0) expect(syncPage).not.toBe("");
  return { code, text: lines.join("\n"), frames, pages, syncPage, endPage, page: pages.findLast((p) => p.startsWith("保存到哪里？")) ?? "" };
}
const init = (sys: Sys, steps: Steps) => kp(sys, ["init"], steps);
const exec = (sys: Sys, ...args: string[]) => sys.exec("gh", args);
const install = (sys: Sys, id: string) => sys.exec("winget", ["install", "--id", id]);
const ZED_APP = "ZedIndustries.Zed";
const OBSIDIAN_APP = "Obsidian.Obsidian";
const savedKit = async (sys: Sys) => {
  const res = await exec(sys, "api", "repos/alice/my-kit/contents/kit.yaml");
  return res.exitCode === 0 ? Buffer.from(JSON.parse(res.stdout).content, "base64").toString() : undefined;
};
const KIT_FILE = "C:\\Users\\demo\\Documents\\kitport.json";
const ZED = "C:\\Users\\demo\\AppData\\Roaming\\Zed\\settings.json";
const savedFile = async (sys: Sys, path = KIT_FILE) => JSON.parse(await sys.readFile(path));
/** 当作这台电脑没和清单同步过 */
const forget = (sys: Sys) => sys.removeFile("C:\\Users\\demo\\.kitport\\synced-kit.json");
const wroteToGitHub = (sys: Sys) => sys.execCalls.some((c) => c.command === "gh" && c.args.includes("--method"));

describe("kp init", () => {
  test("从选择、安装 gh、登录到保存；保存后 kp check 直接能用这份清单", async () => {
    const sys = simulatedMachine("nvm", 0);
    const { code, text, page } = await init(sys, { choose: ["GitHub"], answers: [""] });
    expect(code).toBe(0);
    // 先选好内容，再登录
    expect(page).toContain("软件 1 项，运行环境 1 项\n回车 登录   ↑↓ 选择");
    expect(text).toContain("✓ 已保存：https://github.com/alice/my-kit");
    expect(await savedKit(sys)).toContain('winget: "9P1WXPKB68KX"');
    expect(await sys.exists(DRAFT)).toBe(false);
    const out: string[] = [];
    await runCli(["check"], sys, { out: (t) => void out.push(t), err: (t) => void out.push(t) });
    expect(out.join("\n")).toContain("alice/my-kit");
  });

  test("保存前取消：没有动 GitHub；重新运行接着保存，不用重新选", async () => {
    const sys = simulatedMachine("new", 0);
    const first = await init(sys, { choose: ["q"] });
    expect(first.code).toBe(0);
    expect(first.text).toContain("没有保存。选好的内容留在本机");
    expect(wroteToGitHub(sys)).toBe(false);

    const second = await init(sys, { choose: ["GitHub"], answers: [""] });
    expect(second.frames.some((f) => f.startsWith(`  ${KIT}`))).toBe(false);
    expect(second.page).toContain(RESELECT);
    expect(second.code).toBe(0);
    expect(await savedKit(sys)).toContain("snipaste");
  });

  describe("仓库里已有清单：合并", () => {
    const setKit = (sys: Sys, text: string) =>
      sys.exec("gh", ["api", "repos/alice/my-kit/contents/kit.yaml"], { stdin: JSON.stringify({ content: Buffer.from(text).toString("base64") }) });

    test("本机没有的保留，没有的新增，同一项换成本机的；保存前逐项说明，按 q 不保存", async () => {
      const sys = simulatedMachine("nvm", 0);
      await install(sys, "GitHub.cli");
      await init(sys, { choose: ["GitHub"] });
      const node = /node: "([^"]+)"/.exec((await savedKit(sys))!)![1]!;
      const old = 'schema_version: 1\nextends: github:team/kit\n\npackages:\n  git: { winget: Git.Git }\n  my-snipaste: { winget: 9p1wxpkb68kx, cask: snipaste }\n\nruntimes:\n  java: "17"\n  node: "18"\n';
      await setKit(sys, old);
      await forget(sys);
      const kept = await init(sys, { choose: ["q"] });
      expect(kept.page).toContain(`新增 2 项：GitHub CLI、node ${node}`);
      expect(kept.page).toContain("其余 4 项不变");
      expect(kept.page).not.toMatch(/更新|删除 /);
      expect(await savedKit(sys)).toBe(old);

      expect((await init(sys, { choose: [""] })).code).toBe(0);
      const saved = (await savedKit(sys))!;
      for (const line of ["extends:", "github:team/kit", "git: { winget: Git.Git }", "cask: snipaste", 'java: "17"', `node: ["18", "${node}"]`]) expect(saved).toContain(line);
      expect(saved.match(/snipaste:/g)).toHaveLength(1);
      expect((await init(sys, { choose: [""] })).text).toContain("✓ 清单没有变化");
    });

    test("取消勾选本机有的：直接从仓库里删除；同时有其他电脑存的不受影响", async () => {
      const sys = simulatedMachine("new", 0);
      await install(sys, "GitHub.cli");
      await init(sys, { choose: ["GitHub"] });
      await init(sys, { choose: [""] });
      await setKit(sys, `${await savedKit(sys)}  git: { winget: Git.Git }\n`);
      await init(sys, { choose: [RESELECT, "q"], kit: ["GitHub CLI"] });
      // 没保存就退出，接着保存时仍然记得取消勾选了什么
      const { page } = await init(sys, { choose: [""] });
      expect(page).toMatch(/❯ ● GitHub +alice\/my-kit\n/);
      expect(page).toContain("\n从清单删除 1 项（所有电脑）：GitHub CLI\n其余 2 项不变\n");
      const saved = (await savedKit(sys))!;
      expect(saved).not.toContain("github.cli");
      for (const id of ["snipaste", "Git.Git"]) expect(saved).toContain(id);
    });

    test("删除其他电脑存的：只在有这类内容时出现；取消不删；没有别的变化时也能删", async () => {
      const sys = simulatedMachine("new", 0);
      await install(sys, "GitHub.cli");
      await init(sys, { choose: ["GitHub"] });
      expect((await init(sys, { choose: [""] })).page).not.toContain(REMOVE);
      await setKit(sys, `${await savedKit(sys)}  git: { winget: Git.Git }\n\nruntimes:\n  java: "17"\n`);
      const kept = await init(sys, { choose: [REMOVE, ""], remove: " q" });
      expect(kept.page).toContain("清单没有变化\n回车 结束   ↑↓ 选择");
      expect(await savedKit(sys)).toContain("Git.Git");

      const { page } = await init(sys, { choose: [REMOVE, ""], remove: " \r" });
      expect(page).toContain("\n从清单删除 1 项（所有电脑）：Git\n其余 3 项不变\n回车 保存   ↑↓ 选择");
      expect(await savedKit(sys)).not.toContain("Git.Git");
      expect(await savedKit(sys)).toContain('java: "17"');
    });

    test("清单里有两个版本：同步后电脑原来的默认版本不变，检查也算正常；自己装的不动", async () => {
      const run = async (sys: Sys, ...args: string[]) => {
        const lines: string[] = [];
        const say = (t: string) => void lines.push(t);
        return { code: await runCli(args, sys, { out: say, err: say }), text: lines.join("\n") };
      };
      const kitText = 'schema_version: 1\nruntimes:\n  node: ["18.1.0", "20.11.0"]\n';
      // 默认版本由 kitport 管理，是 20
      const managed = simulatedMachine("new", 0);
      await init(managed, { choose: ["GitHub"], answers: [""] });
      await managed.exec("winget", ["install", "--id", "jdx.mise"]);
      await managed.exec("mise", ["use", "--global", "node@20.11.0"]);
      await managed.writeUserEnv("Path", "C:\\Users\\demo\\AppData\\Local\\mise\\shims", "ExpandString");
      await managed.refreshPath();
      await setKit(managed, kitText);
      await forget(managed);
      const before = managed.execCalls.length;
      expect((await run(managed, "sync", "--yes")).code).toBe(0);
      const uses = managed.execCalls.slice(before).filter((c) => c.command === "mise" && c.args[0] === "use").map((c) => c.args.at(-1));
      expect(uses).toEqual(["node@20.11.0"]);
      expect(managed.execCalls.slice(before).some((c) => c.command === "mise" && c.args.includes("node@18.1.0"))).toBe(true);
      expect((await run(managed, "check")).code).toBe(0);

      const nvm = simulatedMachine("nvm", 0);
      await init(nvm, { choose: ["GitHub"], answers: [""] });
      await setKit(nvm, kitText);
      await forget(nvm);
      const own = await run(nvm, "sync", "--yes");
      expect(own.text).toContain("没有安装 node 18.1.0：本机的同类环境是你自己装的，不改动");
      expect(nvm.execCalls.some((c) => c.command === "mise" && c.args[0] === "install")).toBe(false);
      expect((await run(nvm, "check")).code).toBe(0);
    });

    test("手写的注释会丢时提醒；没有变化时原样不动；看不懂时不覆盖", async () => {
      const sys = simulatedMachine("new", 0);
      await init(sys, { choose: ["GitHub"], answers: [""] });
      await init(sys, { choose: [""] });
      const commented = `# 我的清单\n${await savedKit(sys)}`;
      await setKit(sys, commented);
      expect((await init(sys, { choose: [""] })).text).toContain("✓ 清单没有变化");
      expect(await savedKit(sys)).toBe(commented);

      await setKit(sys, "# 我的清单\nschema_version: 1\n");
      await forget(sys);
      expect((await init(sys, { choose: ["q"] })).page).toContain("手写的注释不会保留");

      const newer = "schema_version: 2\n";
      await setKit(sys, newer);
      const res = await init(sys, { choose: [""] });
      expect(res).toMatchObject({ code: 1, text: expect.stringContaining("看不懂仓库里的 kit.yaml，没有保存"), page: expect.stringContaining("看不懂仓库里的 kit.yaml") });
      expect(await savedKit(sys)).toBe(newer);
    });
  });

  test("清单和仓库里的一样：说明没有变化，不写入；仍然可以换账号保存", async () => {
    const sys = simulatedMachine("new", 0);
    await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
    await exec(sys, "auth", "login");
    await init(sys, { choose: ["GitHub"] });
    const before = sys.execCalls.length;
    const same = await init(sys, { choose: [""] });
    expect(same.code).toBe(0);
    expect(same.text).toContain("✓ 清单没有变化：https://github.com/alice/my-kit");
    expect(same.page).toContain("清单没有变化\n回车 结束   ↑↓ 选择");
    expect(same.text).not.toContain("已保存");
    expect(sys.execCalls.slice(before).some((c) => c.args.includes("--method"))).toBe(false);
    expect(await sys.exists(DRAFT)).toBe(false);

    const other = await init(sys, { choose: [OTHER_ACCOUNT, ""] });
    expect(other.page).toMatch(/❯ ● GitHub +bob\/my-kit\n/);
    expect(other.page).toContain("\n软件 2 项\n");
    expect(other.text).toContain("✓ 已保存：https://github.com/bob/my-kit");
  });

  describe("存成文件", () => {
    test("第一次默认是文件，回车就存好，不碰 gh；没有变化时不重写；改了设置只更新那一项", async () => {
      const sys = simulatedMachine("new", 0);
      await install(sys, ZED_APP);
      await sys.writeFile(ZED, '{"theme": "One Dark", "proxy": "SECRET"}');
      const { code, text, page } = await init(sys, { choose: [""] });
      expect(code).toBe(0);
      expect(page).toMatch(/^保存到哪里？\n❯ ● 文件 +不用登录，要自己传文件\n○ GitHub +需登录，不用传文件\n\n软件 2 项，软件设置 1 项\n/);
      expect(text).toEndWith("\n✓ 已保存：文档\\kitport.json\n下一步：把 文档\\kitport.json 传到另一台电脑，在那里运行 kp sync");
      const saved = await savedFile(sys);
      expect(saved).toMatchObject({ kitport: 1, kit: { packages: { snipaste: { winget: "9P1WXPKB68KX" } } }, settings: { apps: [{ app: "zed", files: { "settings.json": { theme: "One Dark" } } }] } });
      expect(JSON.stringify(saved)).not.toContain("SECRET");
      expect(await sys.exists(DRAFT)).toBe(false);

      // 换一种排版，重写过就看得出来；另外加上其他电脑存的 Git
      saved.kit.packages.git = { winget: "Git.Git" };
      const compact = JSON.stringify(saved);
      await sys.writeFile(KIT_FILE, compact);
      const same = await init(sys, { choose: [""] });
      expect(same.page).toMatch(/❯ ● 文件 +文档\\kitport\.json\n/);
      expect(same.page).toContain("清单没有变化\n回车 结束   ↑↓ 选择");
      expect(same.text).toBe("✓ 清单没有变化：文档\\kitport.json");
      expect(await sys.readFile(KIT_FILE)).toBe(compact);

      await sys.writeFile(ZED, '{"theme": "Ayu"}');
      expect((await init(sys, { choose: [""] })).page).toContain("\n更新 1 项：Zed 的设置\n其余 3 项不变\n");
      const updated = await savedFile(sys);
      expect(updated.kit).toEqual(saved.kit);
      expect(updated.settings.apps[0].files["settings.json"]).toEqual({ theme: "Ayu" });
      expect(sys.execCalls.some((c) => c.command === "gh")).toBe(false);
    });

    test("文件和 GitHub 可以换着存：只改选中的那一份，下次默认用它", async () => {
      const sys = simulatedMachine("new", 0);
      await init(sys, { choose: [""] });
      const file = await sys.readFile(KIT_FILE);
      expect((await init(sys, { choose: ["GitHub"], answers: [""] })).text).toContain("✓ 已保存：https://github.com/alice/my-kit");
      expect(await savedKit(sys)).toContain("snipaste");
      expect(await sys.readFile(KIT_FILE)).toBe(file);

      // 为了登录装的 gh 默认不勾选，两边都还没有它；这次勾上
      const onGitHub = await savedKit(sys);
      const back = await init(sys, { choose: [RESELECT, "文件"], kit: ["GitHub CLI"] });
      expect(back.page).toContain("\n新增 1 项：GitHub CLI\n其余 1 项不变\n");
      expect(back.text).toContain("✓ 已保存：文档\\kitport.json");
      expect(JSON.stringify((await savedFile(sys)).kit)).toContain("github.cli");
      expect(await savedKit(sys)).toBe(onGitHub);
      expect((await init(sys, { choose: [""] })).text).toContain("✓ 清单没有变化：文档\\kitport.json");
    });

    test("文档里已有别的 kitport.json：存成 kitport2.json，以后一直用它，原来的不动", async () => {
      const sys = simulatedMachine("new", 0);
      const own = KIT_FILE.replace(".json", "2.json");
      await sys.writeFile(KIT_FILE, '{"name": "别的软件"}');
      expect((await init(sys, { choose: [""] })).text).toContain("✓ 已保存：文档\\kitport2.json");
      expect((await savedFile(sys, own)).kit.packages).toHaveProperty("snipaste");
      expect((await init(sys, { choose: [""] })).text).toContain("✓ 清单没有变化：文档\\kitport2.json");
      expect(await sys.readFile(KIT_FILE)).toBe('{"name": "别的软件"}');
    });

    test("文件是新版 kp 存的：说明并且不覆盖，选好的内容留着", async () => {
      const sys = simulatedMachine("new", 0);
      const newer = '{"kitport": 2, "kit": {}}';
      await sys.writeFile(KIT_FILE, newer);
      const { code, text, page } = await init(sys, { choose: [""] });
      expect(code).toBe(1);
      expect(page).toContain("回车 结束");
      for (const shown of [text, page]) expect(shown).toContain("文档\\kitport.json 是新版 kp 保存的，运行 kp update 升级后再试。");
      expect(await sys.readFile(KIT_FILE)).toBe(newer);
      expect(await sys.exists(KIT_FILE.replace(".json", "2.json"))).toBe(false);
      expect(await sys.exists(DRAFT)).toBe(true);
    });

    test("可以删除其他电脑存的内容，只删勾选的", async () => {
      const sys = simulatedMachine("new", 0);
      await init(sys, { choose: [""] });
      const saved = await savedFile(sys);
      saved.kit.packages.git = { winget: "Git.Git" };
      saved.kit.runtimes = { java: "17" };
      await sys.writeFile(KIT_FILE, JSON.stringify(saved));
      const { page } = await init(sys, { choose: [REMOVE, ""], remove: " \r" });
      expect(page).toContain("\n从清单删除 1 项（所有电脑）：Git\n其余 2 项不变\n");
      const { kit } = await savedFile(sys);
      expect(Object.keys(kit.packages)).toEqual(["snipaste"]);
      expect(kit.runtimes).toEqual({ java: "17" });
    });

    test("按 q：不保存，草稿留着，下次接着存", async () => {
      const sys = simulatedMachine("new", 0);
      const { code, text } = await init(sys, { choose: ["q"] });
      expect(code).toBe(0);
      expect(text).toContain("没有保存。选好的内容留在本机，运行 kp sync 接着保存。");
      expect(await sys.exists(KIT_FILE)).toBe(false);
      expect(await sys.exists(DRAFT)).toBe(true);
      expect((await init(sys, { choose: [""] })).text).toContain("✓ 已保存：文档\\kitport.json");
      expect(await sys.exists(DRAFT)).toBe(false);
    });
  });

  describe("软件设置", () => {
    const machine = async (repos: Parameters<typeof simulatedMachine>[2] = new Map(), app = ZED_APP) => {
      const sys = simulatedMachine("new", 0, repos);
      await install(sys, app);
      await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
      await exec(sys, "auth", "login");
      await sys.writeFile(ZED, '{"theme": "One Dark", "ui_font_size": 16, "proxy": "SECRET"}');
      return { sys, repos };
    };

    test("和清单一起保存，只存允许的设置项；没变化时直接说明；改了设置会说明更新了什么", async () => {
      const { sys, repos } = await machine();
      const { code, page } = await init(sys, { choose: ["GitHub"] });
      expect(code).toBe(0);
      expect(page).toContain("软件 3 项，软件设置 1 项");
      const repo = repos.get("alice/my-kit")!;
      expect(JSON.parse(repo.settings!)).toEqual({ schema_version: 1, apps: [{ app: "zed", platform: "windows", files: { "settings.json": { theme: "One Dark", ui_font_size: 16 } } }] });
      expect(repo.settings).not.toContain("SECRET");
      expect(repo.file).not.toMatch(/theme|One Dark/);

      expect((await init(sys, { choose: [""] })).text).toContain("✓ 清单没有变化");

      await sys.writeFile(ZED, '{"theme": "Ayu", "ui_font_size": 16}');
      const changed = await init(sys, { choose: [""] });
      expect(changed.page).toContain("更新 1 项：Zed 的设置\n其余 3 项不变");
      expect(repo.settings).toContain("Ayu");
    });

    test("都不勾选：仓库里没有时不写空的，已有时删除", async () => {
      const { sys, repos } = await machine();
      await init(sys, { choose: ["GitHub"], kit: ["Zed 的设置"] });
      expect(repos.get("alice/my-kit")!.settings).toBeUndefined();
      await init(sys, { choose: [RESELECT, ""], kit: ["Zed 的设置"] });
      expect(repos.get("alice/my-kit")!.settings).toContain("One Dark");
      expect((await init(sys, { choose: [RESELECT, ""], kit: ["Zed 的设置"] })).page).toContain("从清单删除 1 项（所有电脑）：Zed 的设置\n其余 3 项不变");
      expect(JSON.parse(repos.get("alice/my-kit")!.settings!).apps).toEqual([]);
      // 以后别的电脑又存了一样的，本机要能还原
      expect(await sys.readFile("C:\\Users\\demo\\.kitport\\synced-settings.json")).not.toContain("zed");
    });

    test("两台电脑存到同一份清单：各自的设置都在；存完后同步，能还原另一台的", async () => {
      const { sys: first, repos } = await machine();
      await init(first, { choose: ["GitHub"] });
      const { sys: second } = await machine(repos, OBSIDIAN_APP);
      await install(second, ZED_APP);
      await second.removeFile(ZED);
      await second.writeFile("C:\\Users\\demo\\AppData\\Roaming\\obsidian\\obsidian.json", JSON.stringify({ vaults: { a: { path: "C:\\notes" } } }));
      await second.writeFile("C:\\notes\\.obsidian\\appearance.json", '{"baseFontSize": 18}');
      const { page } = await init(second, { choose: ["GitHub", ""] });
      expect(page).toContain("新增 2 项：Obsidian、Obsidian 的设置");
      const apps = JSON.parse(repos.get("alice/my-kit")!.settings!).apps;
      expect(apps.map((a: { app: string }) => a.app)).toEqual(["zed", "obsidian"]);

      // 第二台没有还原过 Zed，不能记成已经同步过
      const synced = JSON.parse(await second.readFile("C:\\Users\\demo\\.kitport\\synced-settings.json"));
      expect(JSON.stringify(synced)).toContain("obsidian");
      expect(JSON.stringify(synced)).not.toContain("zed");
      await runCli(["sync", "--yes"], second, { out: () => {}, err: () => {} });
      expect(await second.readFile(ZED)).toContain("One Dark");
    });

    describe("Obsidian 有几个仓库", () => {
      /** 每个仓库的设置文件；前面的是最近打开的 */
      const withVaults = async (vaults: Record<string, Record<string, object>>) => {
        const { sys, repos } = await machine(undefined, OBSIDIAN_APP);
        await sys.removeFile(ZED);
        const names = Object.keys(vaults);
        // 列表里的顺序和打开的先后相反
        const list = names.map((n, i) => [n, { path: `C:\\${n}`, ts: names.length - i }]).reverse();
        await sys.writeFile("C:\\Users\\demo\\AppData\\Roaming\\obsidian\\obsidian.json", JSON.stringify({ vaults: Object.fromEntries(list) }));
        for (const [n, files] of Object.entries(vaults)) for (const [f, content] of Object.entries(files)) await sys.writeFile(`C:\\${n}\\.obsidian\\${f}`, JSON.stringify(content));
        const { code, frames } = await init(sys, { choose: ["GitHub"] });
        expect(code).toBe(0);
        const page = frames.find((f) => f.startsWith(`  ${KIT}`))!;
        return { page, rows: settingsGroup(page).split("\n").filter((l) => /[●○] /.test(l)).map((l) => l.trim()), apps: JSON.parse(repos.get("alice/my-kit")!.settings!).apps };
      };

      test("只列一行，各仓库独有的设置都存；同一项不同时用最近打开的，并说明有几项", async () => {
        const { page, rows, apps } = await withVaults({
          new: { "appearance.json": { baseFontSize: 22, accentColor: "#112233" } },
          old: { "appearance.json": { baseFontSize: 11, showRibbon: false }, "app.json": { vimMode: true } },
        });
        expect(apps).toEqual([{ app: "obsidian", platform: "windows", files: { "appearance.json": { baseFontSize: 22, accentColor: "#112233", showRibbon: false }, "app.json": { vimMode: true } } }]);
        expect(rows).toEqual([expect.stringMatching(/Obsidian +4 项，合并 new、old$/)]);
        expect(page).toContain("Obsidian 有 1 项各仓库不同，以最近打开的为准");
      });

      test("只有一个时不提合并；超过 3 个时只写数量；都一样时不提各仓库不同", async () => {
        const same = { "appearance.json": { baseFontSize: 18 } };
        for (const [names, detail] of [[["a"], "1 项"], [["a", "b", "c"], "1 项，合并 a、b、c"], [["a", "b", "c", "d"], "1 项，合并 4 个仓库"]] as const) {
          const { page, rows } = await withVaults(Object.fromEntries(names.map((n) => [n, same])));
          expect(rows).toEqual([expect.stringMatching(new RegExp(`Obsidian +${detail}$`))]);
          expect(page).not.toContain("各仓库不同");
        }
      });
    });

    describe("只要设置、不要软件", () => {
      const installs = (sys: Sys) => sys.execCalls.filter((c) => c.command === "winget" && c.args[0] === "install").map((c) => c.args[c.args.indexOf("--id") + 1]);

      test("kp init 取消勾选软件：它的设置仍然列出来，默认不勾选，勾上就能只存设置", async () => {
        const { sys, repos } = await machine();
        // 取消全部软件，再单独勾上 Zed 的设置
        const { code, frames } = await init(sys, { choose: ["GitHub"], kit: ["GitHub CLI", "Zed", "Snipaste", "Zed 的设置"] });
        expect(code).toBe(0);
        expect(frames.some((f) => f.startsWith(`  ${KIT}`) && /○ Zed +2 项$/.test(settingsGroup(f)))).toBe(true);
        const repo = repos.get("alice/my-kit")!;
        expect(repo.settings).toContain("One Dark");
        expect(repo.file).not.toContain("packages");
        // 再存一次全部内容，然后取消勾选软件：设置没勾上时一起删除
        await init(sys, { choose: [RESELECT, ""], kit: "a\r" });
        expect(repo.file).toContain("zed:");
        const { page } = await init(sys, { choose: [RESELECT, ""], kit: ["Zed", "Snipaste"] });
        expect(page).toContain("Zed 的设置");
        expect(JSON.parse(repo.settings!).apps).toEqual([]);
      });

      test("kp sync 软件全部取消勾选：不安装，照样还原设置", async () => {
        const { sys: first, repos } = await machine();
        await init(first, { choose: ["GitHub"] });
        repos.get("alice/my-kit")!.file = "schema_version: 1\npackages:\n  jq: { winget: jqlang.jq }\n";
        const { sys } = await machine(repos);
        await sys.writeFile(ZED, '{"theme": "Ayu"}');
        // 软件和设置在同一页，和本机不同的设置默认不勾
        const { code, text, frames, syncPage } = await kp(sys, ["sync"], { choose: [RESTORE], sync: ["jq", "Zed 的设置"] });
        expect(syncPage).toStartWith(`  ${RESTORE_PAGE}\n`);
        expect(syncPage).toMatch(/❯ ● jq *\n+  软件设置\n  ○ Zed 的设置 +2 项，和本机现有的设置不同\n/);
        // 只勾设置也能继续
        expect(frames.at(-1)).toMatch(/  ○ jq *\n+  软件设置\n❯ ● Zed 的设置 [^]*\n  回车 还原 1 项   空格 勾选/);
        expect(code).toBe(0);
        expect(text).toContain("✓ 已还原设置：Zed");
        expect(text).not.toContain("安装完成");
        expect(await sys.readFile(ZED)).toContain("One Dark");
        expect(installs(sys)).not.toContain("jqlang.jq");

        // 设置已经一样了，只剩没装的 jq，默认不勾
        const again = await kp(sys, ["sync"], {});
        expect(again.code).toBe(0);
        expect(again.syncPage).toMatch(/○ jq +本机没装\n/);
        expect(again.syncPage).not.toContain("Zed");
        expect(installs(sys)).not.toContain("jqlang.jq");
      });
    });

    test("看不懂仓库里的设置：不覆盖", async () => {
      const { sys, repos } = await machine();
      await init(sys, { choose: ["GitHub"] });
      repos.get("alice/my-kit")!.settings = '{"schema_version": 2}';
      expect(await init(sys, { choose: [""] })).toMatchObject({ code: 1, text: expect.stringContaining("看不懂仓库里的 settings.json") });
      expect(repos.get("alice/my-kit")!.settings).toBe('{"schema_version": 2}');
    });

    test("以前只存过清单：加上设置算新增", async () => {
      const { sys, repos } = await machine();
      await init(sys, { choose: ["GitHub"], kit: ["Zed 的设置"] });
      const { page } = await init(sys, { choose: [RESELECT, ""], kit: ["Zed 的设置"] });
      expect(page).toContain("新增 1 项：Zed 的设置");
      expect(repos.get("alice/my-kit")!.settings).toContain("One Dark");
    });

    test("本机没有可以同步的设置：不动仓库里的", async () => {
      const { sys, repos } = await machine();
      await init(sys, { choose: ["GitHub"] });
      await sys.removeFile(ZED);
      expect((await init(sys, { choose: [""] })).text).toContain("✓ 清单没有变化");
      expect(repos.get("alice/my-kit")!.settings).toContain("One Dark");
    });

    test("没保存就退出：重新运行时设置也接着保存", async () => {
      const { sys, repos } = await machine();
      await init(sys, { choose: ["q"] });
      const again = await init(sys, { choose: ["GitHub"] });
      expect(again.page).toContain("软件 3 项，软件设置 1 项");
      expect(repos.get("alice/my-kit")!.settings).toContain("One Dark");
    });
  });

  describe("再次运行：沿用上次的选择", () => {
    const ZED_KEY = "zed";
    /** 清单里有哪些软件、哪些软件设置 */
    const inFile = async (sys: Sys) => {
      const { kit, settings } = await savedFile(sys);
      return { packages: Object.keys(kit.packages ?? {}).sort(), settings: (settings?.apps ?? []).map((a: { app: string }) => a.app) };
    };
    const listed = (frames: string[]) => frames.filter((f) => f.startsWith(`  ${KIT}`));
    const remembered = async (sys: Sys) => JSON.parse(await sys.readFile("C:\\Users\\demo\\.kitport\\state.json")).initChoices;
    /** 装了 Zed（有设置）、Snipaste 的电脑；Snipaste 没有勾选，存成了文件 */
    const saved = async () => {
      const sys = simulatedMachine("new", 0);
      await install(sys, ZED_APP);
      await sys.writeFile(ZED, '{"theme": "One Dark"}');
      await init(sys, { choose: [""], kit: ["Snipaste"] });
      expect(await inFile(sys)).toEqual({ packages: [ZED_KEY], settings: [ZED_KEY] });
      return sys;
    };

    test("有没保存的草稿：直接到保存页，内容用现在的；重新选择时默认是草稿里的勾选", async () => {
      const sys = await saved();
      // 加上 Snipaste，没有保存
      await init(sys, { choose: [RESELECT, "q"], kit: ["Snipaste"] });
      await sys.writeFile(ZED, '{"theme": "Ayu"}');
      const again = await init(sys, { choose: [RESELECT, ""] });
      expect(again.page).toContain("新增 1 项：Snipaste\n更新 1 项：Zed 的设置\n");
      expect(listed(again.frames)[0]).toMatch(/● Zed [^]*● Snipaste/);
      expect((await savedFile(sys)).settings.apps[0].files["settings.json"]).toEqual({ theme: "Ayu" });
      expect(await sys.exists(DRAFT)).toBe(false);
    });

    test("先有设置、后装软件：装好后软件和它的设置都算新发现", async () => {
      const sys = simulatedMachine("new", 0);
      await sys.writeFile(ZED, '{"theme": "One Dark"}');
      await init(sys, { choose: [""] });
      expect((await inFile(sys)).settings).toEqual([]);
      await install(sys, ZED_APP);
      expect((await init(sys, { choose: [""] })).page).toContain("新发现 2 项，还没有加入：Zed、Zed 的设置");
      await init(sys, { choose: [RESELECT, ""] });
      expect(await inFile(sys)).toEqual({ packages: ["snipaste", ZED_KEY], settings: [ZED_KEY] });
    });

    test("同一次运行里再次重新选择：默认是刚才的勾选，取消的仍然算删除", async () => {
      const sys = await saved();
      // 两次都切换 Zed：第一次取消，第二次默认没勾，又勾回来；设置都跟着
      const { frames } = await init(sys, { choose: [RESELECT, RESELECT, ""], kit: ["Zed"] });
      // 只剩没勾的，等于都不要了
      expect(frames.some((f) => f.includes("从清单删除 2 项（所有电脑）：Zed、Zed 的设置"))).toBe(true);
      expect(await inFile(sys)).toEqual({ packages: [ZED_KEY], settings: [ZED_KEY] });
    });

    test("重新选择时全部取消，存到还没有清单的地方：不保存空的", async () => {
      const sys = await saved();
      await install(sys, "GitHub.cli");
      const { text, page } = await init(sys, { choose: [RESELECT, "GitHub"], kit: "aa\r" });
      expect(`${page}${text}`).toContain("什么都没有选");
      expect(await sys.exists(DRAFT)).toBe(false);
    });

    test("不再显示勾选页，没勾的仍然不加入；按 q 只说没有保存，不留草稿", async () => {
      const sys = await saved();
      const same = await init(sys, { choose: [""] });
      expect(listed(same.frames)).toEqual([]);
      expect(same.page).toContain(`○ ${RESELECT}`);
      expect(same.page).not.toContain("新发现");
      expect(same.text).toBe("✓ 清单没有变化：文档\\kitport.json");

      await sys.writeFile(ZED, '{"theme": "Ayu"}');
      const file = await sys.readFile(KIT_FILE);
      const quit = await init(sys, { choose: ["q"] });
      expect(quit.page).toContain("更新 1 项：Zed 的设置");
      expect(quit.text).toBe("没有保存。");
      expect(await sys.exists(DRAFT)).toBe(false);
      expect(await sys.readFile(KIT_FILE)).toBe(file);
    });

    test("保存成功才记住；中断后接着保存的，也记住当时的选择", async () => {
      const sys = simulatedMachine("new", 0);
      await install(sys, ZED_APP);
      const first = await init(sys, { choose: ["q"], kit: ["Snipaste"] });
      expect(first.page).not.toContain(RESELECT);
      expect(await remembered(sys)).toBeUndefined();
      await init(sys, { choose: [""] });
      expect(await remembered(sys)).toEqual({ "app:winget:zedindustries.zed": true, "app:msstore:9p1wxpkb68kx": false });
      const again = await init(sys, { choose: [""] });
      expect(listed(again.frames)).toEqual([]);
      expect(await inFile(sys)).toEqual({ packages: [ZED_KEY], settings: [] });
    });

    test("新装的软件、环境、工具和设置：只提示，不加入；清单里已有的、默认不选的不提示", async () => {
      const sys = await saved();
      for (const id of ["jqlang.jq", "jdx.mise", OBSIDIAN_APP, "Example.Unknown"]) await install(sys, id);
      await sys.exec("mise", ["use", "--global", "node@20.11.0"]);
      await sys.exec("mise", ["use", "--global", "npm:pnpm@9"]);
      await sys.writeUserEnv("Path", "C:\\Users\\demo\\AppData\\Local\\mise\\shims", "ExpandString");
      await sys.refreshPath();
      await sys.writeFile("C:\\Users\\demo\\AppData\\Roaming\\obsidian\\obsidian.json", JSON.stringify({ vaults: { a: { path: "C:\\notes" } } }));
      await sys.writeFile("C:\\notes\\.obsidian\\appearance.json", '{"baseFontSize": 18}');
      const before = await sys.readFile(KIT_FILE);
      const { page, text } = await init(sys, { choose: [""] });
      expect(page).toContain("清单没有变化\n");
      const hint = /新发现 (\d+) 项，还没有加入：([^]+?)\n回车 /.exec(page)!;
      const found = hint[2]!.replace(/\s*\n\s*/g, "").split("、");
      expect(found.sort()).toEqual(["Node 20.11.0", "Obsidian", "Obsidian 的设置", "jq", "pnpm"].sort());
      expect(hint[1]).toBe("5");
      expect(text).toContain("✓ 清单没有变化");
      expect(await sys.readFile(KIT_FILE)).toBe(before);

      // 其他电脑已经存过的，不算新发现。ID 的大小写可能不同
      const kit = JSON.parse(before);
      kit.kit.packages.json = { winget: "JQLang.JQ" };
      kit.kit.packages.notes = { winget: OBSIDIAN_APP };
      kit.kit.runtimes = { node: "18" };
      kit.kit.tools = { "npm:pnpm": "8" };
      kit.settings.apps.push({ app: "obsidian", platform: "windows", files: { "appearance.json": { baseFontSize: 20 } } });
      await sys.writeFile(KIT_FILE, JSON.stringify(kit));
      expect((await init(sys, { choose: [""] })).page).not.toContain("新发现");
    });

    test("kp 为了登录装的 gh：不提示，重新选择时也不勾选", async () => {
      const sys = simulatedMachine("new", 0);
      await init(sys, { choose: ["GitHub"], answers: [""] });
      const { page, frames } = await init(sys, { choose: [RESELECT, ""] });
      expect(page).toContain("清单没有变化");
      expect(page).not.toContain("新发现");
      expect(listed(frames)[0]).toMatch(/○ GitHub CLI +winget {2}github\.cli\n/);
      expect(await savedKit(sys)).not.toContain("github.cli");
    });

    test("重新选择：默认是上次的勾选，新发现的勾上；取消勾选的删除，上次没选的不算删除", async () => {
      const sys = await saved();
      await install(sys, "jqlang.jq");
      // 其他电脑存过 Snipaste
      const kit = await savedFile(sys);
      kit.kit.packages.snipaste = { winget: "9P1WXPKB68KX" };
      await sys.writeFile(KIT_FILE, JSON.stringify(kit));

      const { frames, page } = await init(sys, { choose: [RESELECT, ""], kit: ["Zed"] });
      const [apps] = listed(frames);
      expect(apps).toMatch(/● jq +winget {2}jqlang\.jq，新发现\n/);
      expect(apps).toMatch(/● Zed +winget {2}zedindustries\.zed\n/);
      expect(apps).toMatch(/○ Snipaste +微软商店 {2}9P1WXPKB68KX\n/i);
      expect(page).toContain("\n新增 1 项：jq\n从清单删除 2 项（所有电脑）：Zed、Zed 的设置\n其余 1 项不变\n");
      expect(await inFile(sys)).toEqual({ packages: ["jq", "snipaste"], settings: [] });

      // 新的选择也记住了
      const again = await init(sys, { choose: [RESELECT, ""] });
      expect(listed(again.frames)[0]).toMatch(/● jq +winget {2}jqlang\.jq\n[^]*○ Zed /);
      expect(again.page).toContain("清单没有变化");
    });

    test("重新选择时按 q：回到保存页，原来的选择不变", async () => {
      for (const kit of ["a q", " q"]) {
        const sys = await saved();
        const before = [await sys.readFile(KIT_FILE), await remembered(sys)];
        const { pages, text } = await init(sys, { choose: [RESELECT, ""], kit });
        expect(pages).toHaveLength(2);
        expect(pages[1]).toContain("清单没有变化");
        expect(text).toBe("✓ 清单没有变化：文档\\kitport.json");
        expect([await sys.readFile(KIT_FILE), await remembered(sys)]).toEqual(before);
      }
    });

    test("重新选好后没有保存：留下草稿，下次接着存", async () => {
      const sys = await saved();
      const { text } = await init(sys, { choose: [RESELECT, "q"], kit: ["Zed"] });
      expect(text).toBe("没有保存。选好的内容留在本机，运行 kp sync 接着保存。");
      await init(sys, { choose: [""] });
      expect(await inFile(sys)).toEqual({ packages: [], settings: [] });
    });

    test("上次选的都没有了：重新走选择页，清单里原来的不删除", async () => {
      const sys = await saved();
      await sys.exec("winget", ["uninstall", "--id", ZED_APP]);
      await sys.removeFile(ZED);
      const { frames, page } = await init(sys, { choose: [""], kit: ["Snipaste"] });
      expect(listed(frames)[0]).toMatch(/^ {2}选择要保存的软件和设置\n[^]*○ Snipaste/);
      expect(page).not.toContain(RESELECT);
      expect(page).not.toContain("删除 ");
      expect((await inFile(sys)).packages).toEqual(["snipaste", ZED_KEY]);
    });
  });

  describe("有设置文件，但本机没有检测到这个软件", () => {
    const MISSING = "本机没有检测到这个软件";
    const withSettings = async () => {
      const sys = simulatedMachine("new", 0);
      await sys.writeFile(ZED, '{"theme": "One Dark"}');
      return sys;
    };
    const settingsPage = (frames: string[]) => `${settingsGroup(frames.find((f) => f.startsWith(`  ${KIT}`))!)}\n`;

    test("默认不勾选并写明；勾上照样保存", async () => {
      const sys = await withSettings();
      const { frames } = await init(sys, { choose: [""] });
      expect(settingsPage(frames)).toMatch(new RegExp(`○ Zed +1 项，${MISSING}\n`));
      expect((await savedFile(sys)).settings?.apps ?? []).toEqual([]);

      const other = await withSettings();
      await init(other, { choose: [""], kit: ["Zed 的设置"] });
      expect((await savedFile(other)).settings.apps).toMatchObject([{ app: "zed", files: { "settings.json": { theme: "One Dark" } } }]);
    });

    test("之后才出现的设置：不提示新发现", async () => {
      const sys = simulatedMachine("new", 0);
      await init(sys, { choose: [""] });
      await sys.writeFile(ZED, '{"theme": "One Dark"}');
      expect((await init(sys, { choose: [""] })).page).not.toContain("新发现");
      await install(sys, ZED_APP);
      expect((await init(sys, { choose: [""] })).page).toContain("新发现 2 项，还没有加入：Zed、Zed 的设置");
    });

    test("在要自己装的列表里，或扫描出错：当作检测到，默认勾选", async () => {
      const store = (change: (stdout: string) => { exitCode: number; stdout: string }) => async (sys: Sys) => {
        const { exec: run, httpRequest } = sys;
        // 微软商店里查不到
        sys.httpRequest = async (url, options) => (url.includes("Example.Zed") ? { ok: true, status: 200, body: '{"Products": []}' } : httpRequest(url, options));
        sys.exec = async (command, args = [], options) => {
          const res = await run(command, args, options);
          return command === "powershell" && res.stdout.includes('"packages"') ? { ...res, ...change(res.stdout) } : res;
        };
      };
      const manual = store((stdout) => {
        const data = JSON.parse(stdout);
        data.packages.push({ name: "Example.Zed", family: "Example.Zed_123", title: "Zed" });
        return { exitCode: 0, stdout: JSON.stringify(data) };
      });
      const broken = store(() => ({ exitCode: 1, stdout: "" }));
      for (const [prepare, note] of [[manual, "要自己装：Zed"], [broken, "无法读取从微软商店装的软件"]] as const) {
        const sys = await withSettings();
        // 扫描出错时，至少要有一个扫描到的软件才会继续
        await install(sys, "jqlang.jq");
        await prepare(sys);
        const { frames } = await init(sys, { choose: [""] });
        expect(frames.some((f) => f.includes(note))).toBe(true);
        expect(settingsPage(frames)).toMatch(/● Zed +1 项\n/);
        expect((await savedFile(sys)).settings.apps).toHaveLength(1);
      }
    });
  });

  describe("两台电脑轮流用", () => {
    type Repos = NonNullable<Parameters<typeof simulatedMachine>[2]>;
    const APPS = [ZED_APP, "7zip.7zip"];
    const SYNCED = "C:\\Users\\demo\\.kitport\\synced-settings.json";
    const USE_MINE = "用本机的设置换掉清单里的…";
    const REPO = "alice/my-kit";
    const zed = (sys: Sys, content?: object) => (content ? sys.writeFile(ZED, JSON.stringify(content)) : sys.readFile(ZED).then((t) => JSON.parse(t)));
    const computer = async (repos: Repos, settings: object, apps = APPS) => {
      const sys = simulatedMachine("new", 0, repos);
      for (const id of ["GitHub.cli", ...apps]) await install(sys, id);
      await exec(sys, "auth", "login");
      await zed(sys, settings);
      return sys;
    };
    const inRepo = (repos: Repos) => JSON.parse(repos.get(REPO)!.settings!).apps.find((a: { app: string }) => a.app === "zed")?.files["settings.json"];
    /** a、b 都存过，内容一样 */
    const two = async (settings: object = { theme: "One Dark", tab_size: 2 }) => {
      const repos: Repos = new Map();
      const a = await computer(repos, settings);
      await init(a, { choose: ["GitHub"] });
      const b = await computer(repos, settings);
      await init(b, { choose: ["GitHub", ""] });
      return { repos, a, b };
    };
    /** 只还原，不存本机的变化：这里测的是 kp init 怎么合并 */
    const sync = (sys: Sys, steps: Steps = {}) => kp(sys, ["sync", "--restore"], steps);

    test("a 改了设置，b 没同步就 init：a 的改动还在；b 之后同步能取回", async () => {
      const { repos, a, b } = await two();
      await zed(a, { theme: "Ayu", tab_size: 2 });
      await init(a, { choose: [""] });
      const old = await init(b, { choose: [""] });
      expect(old.page).toContain("清单没有变化\n清单里 Zed 的设置较新，运行 kp sync 取回\n");
      expect(old.page).not.toContain(USE_MINE);
      expect(inRepo(repos).theme).toBe("Ayu");
      // 再运行一次也一样
      expect((await init(b, { choose: [""] })).page).toContain("较新");
      expect((await sync(a, { end: [""] })).endPage).toBe("没有要还原的\n回车 结束   c 切换同步方式");
      expect((await zed(a)).theme).toBe("Ayu");
      await sync(b);
      expect((await zed(b)).theme).toBe("Ayu");
      expect((await init(b, { choose: [""] })).page).toEndWith("\n清单没有变化\n回车 结束   ↑↓ 选择   q 取消");
    });

    test("两台改了不同的项：都存进清单，同步后两台一样", async () => {
      const { repos, a, b } = await two();
      await zed(a, { theme: "Ayu", tab_size: 2 });
      await init(a, { choose: [""] });
      await zed(b, { theme: "One Dark", tab_size: 4 });
      const { page } = await init(b, { choose: [""] });
      expect(page).toContain("更新 1 项：Zed 的设置\n其他电脑也改过 Zed 的设置，运行 kp sync 取回\n");
      expect(inRepo(repos)).toEqual({ theme: "Ayu", tab_size: 4 });
      for (const sys of [a, b]) {
        await sync(sys);
        expect(await zed(sys)).toEqual({ theme: "Ayu", tab_size: 4 });
      }
    });

    test("两台改了同一项：保留清单的，本机的也不丢；选了才换", async () => {
      const { repos, a, b } = await two();
      await zed(a, { theme: "Ayu", tab_size: 2 });
      await init(a, { choose: [""] });
      await zed(b, { theme: "Gruvbox", tab_size: 2 });
      // 打开勾选页直接回车：默认都不勾
      const kept = await init(b, { choose: [USE_MINE, ""] });
      expect(kept.page).toContain("清单没有变化\n! 清单里已有不同的 Zed 设置，没有改动\n");
      expect(inRepo(repos).theme).toBe("Ayu");
      // 没有选过还原：同步不覆盖本机的
      await sync(b);
      expect((await zed(b)).theme).toBe("Gruvbox");

      const used = await init(b, { choose: [USE_MINE, ""], replace: " \r" });
      expect(used.page).toContain("更新 1 项：Zed 的设置\n其余 4 项不变\n");
      expect(inRepo(repos).theme).toBe("Gruvbox");
      expect((await init(b, { choose: [""] })).page).not.toContain(USE_MINE);
      await sync(a);
      expect((await zed(a)).theme).toBe("Gruvbox");
    });

    test("Obsidian 两台改了同一项：init 之后同步，本机的不会被盖掉", async () => {
      const repos: Repos = new Map();
      const FILE = "C:\\notes\\.obsidian\\appearance.json";
      const size = (sys: Sys, baseFontSize: number) => sys.writeFile(FILE, JSON.stringify({ baseFontSize }));
      const [a, b] = [await computer(repos, {}, [OBSIDIAN_APP]), await computer(repos, {}, [OBSIDIAN_APP])];
      for (const sys of [a, b]) {
        await sys.writeFile("C:\\Users\\demo\\AppData\\Roaming\\obsidian\\obsidian.json", JSON.stringify({ vaults: { a: { path: "C:\\notes" } } }));
        await size(sys, 16);
        await init(sys, { choose: sys === a ? ["GitHub"] : ["GitHub", ""] });
      }
      // b 的仓库用着清单里的设置
      await sync(b, { end: [""] });
      await size(a, 18);
      await init(a, { choose: [""] });
      await size(b, 20);
      expect((await init(b, { choose: [""] })).page).toContain("清单里已有不同的 Obsidian 设置，没有改动");
      // 两行都不勾，直接回车时两边都不改
      const before = structuredClone(repos.get(REPO)!);
      const { syncPage } = await kp(b, ["sync"], {});
      expect(syncPage).toMatch(/\n  两边都改过，选一个\n❯ ○ Obsidian 的设置 +用清单的\n  ○ Obsidian 的设置 +用本机的\n/);
      expect(JSON.parse(await b.readFile(FILE))).toEqual({ baseFontSize: 20 });
      expect(repos.get(REPO)!).toEqual(before);
      // 只还原时也一样
      expect((await sync(b)).syncPage).toMatch(/○ Obsidian 的设置 /);
      expect(JSON.parse(await b.readFile(FILE))).toEqual({ baseFontSize: 20 });
    });

    test("本机没同步过、清单里已有不同的设置：不改动，也不记成同步过", async () => {
      const repos: Repos = new Map();
      await init(await computer(repos, { theme: "One Dark" }), { choose: ["GitHub"] });
      const b = await computer(repos, { theme: "Ayu" });
      const { page } = await init(b, { choose: ["GitHub", ""] });
      expect(page).toContain(`○ ${USE_MINE}`);
      expect(page).toContain("清单里已有不同的 Zed 设置，没有改动");
      expect(inRepo(repos).theme).toBe("One Dark");
      expect(await b.readFile(SYNCED).catch(() => "")).not.toContain("zed");
    });

    test("a 从清单删掉 7-Zip：b 不自动加回；重新选择里勾上才加回", async () => {
      const { repos, a, b } = await two();
      const removed = await init(a, { choose: [RESELECT, ""], kit: ["7-Zip"] });
      expect(removed.page).toContain("从清单删除 1 项（所有电脑）：7-Zip\n");
      const c = await computer(repos, { theme: "One Dark", tab_size: 2 });
      expect(repos.get(REPO)!.file).not.toContain("7zip");
      const told = await init(b, { choose: [RESELECT, "q"] });
      expect(told.pages[0]).not.toContain("新增");
      expect(told.page).toContain("清单没有变化\n其他电脑已从清单删除：7-Zip，没有加回\n");
      expect(told.frames.some((f) => f.includes("○ 7-Zip"))).toBe(true);
      expect(repos.get(REPO)!.file).not.toContain("7zip");
      // 只说一次，以后也不加
      expect((await init(b, { choose: [""] })).page).not.toContain("7-Zip");
      const back = await init(b, { choose: [RESELECT, ""], kit: ["7-Zip"] });
      expect(back.page).toContain("新增 1 项：7-Zip\n");
      expect(repos.get(REPO)!.file).toContain("7zip.7zip");
      // 第一次来的电脑照常处理
      expect((await init(c, { choose: ["GitHub", ""] })).page).not.toContain("没有加回");
    });

    test("删掉的在重新选择里勾上，没保存就退出：接着保存时还记得要加回", async () => {
      const { repos, a, b } = await two();
      await init(a, { choose: [RESELECT, ""], kit: ["7-Zip"] });
      await init(b, { choose: [RESELECT, "q"], kit: ["7-Zip"] });
      expect((await init(b, { choose: [""] })).page).toContain("新增 1 项：7-Zip\n");
      expect(repos.get(REPO)!.file).toContain("7zip.7zip");
    });

    test("本机只是也装了、没存过的：取消勾选不从清单删除", async () => {
      const repos: Repos = new Map();
      await init(await computer(repos, { theme: "One Dark" }), { choose: ["GitHub"] });
      const b = await computer(repos, { theme: "One Dark" });
      // 第一次就不选 7-Zip 和 Zed 的设置
      const { page } = await init(b, { choose: ["GitHub", ""], kit: ["7-Zip", "Zed 的设置"] });
      expect(page).toContain("清单没有变化\n回车 结束   ↑↓");
      expect(page).toContain(`○ ${REMOVE}`);
      expect(repos.get(REPO)!.file).toContain("7zip.7zip");
      expect(inRepo(repos)).toEqual({ theme: "One Dark" });
    });

    test("同步时装上的软件，后来被其他电脑从清单删掉：不当成新发现", async () => {
      const { a, b } = await two();
      await install(a, "jqlang.jq");
      await init(a, { choose: ["加入新发现的 1 项", ""] });
      await sync(b);
      await install(b, "jqlang.jq");
      const removed = await init(a, { choose: [RESELECT, ""], kit: ["jq"] });
      expect(removed.page).toContain("从清单删除 1 项（所有电脑）：jq\n");
      const { page } = await init(b, { choose: [""] });
      expect(page).toContain("其他电脑已从清单删除：jq，没有加回\n");
      expect(page).not.toContain("新发现");
    });

    test("说明过没有改的，不再算进「其余」", async () => {
      const { a, b } = await two();
      await zed(a, { theme: "Ayu", tab_size: 2 });
      await init(a, { choose: [""] });
      await install(b, "jqlang.jq");
      const { page } = await init(b, { choose: ["加入新发现的 1 项", "q"] });
      expect(page).toContain("新增 1 项：jq\n清单里 Zed 的设置较新，运行 kp sync 取回\n其余 4 项不变\n");
    });
  });

  test("上次存的清单文件不见了：重新存一份完整的", async () => {
    const sys = simulatedMachine("new", 0);
    await init(sys, { choose: [""] });
    await sys.removeFile(KIT_FILE);
    expect((await init(sys, { choose: [""] })).page).not.toContain("没有加回");
    expect((await savedFile(sys)).kit.packages).toHaveProperty("snipaste");
  });

  test("换到另一份清单：那里的设置不同时算冲突，不说成较新", async () => {
    const zedKit = JSON.stringify({ schema_version: 1, apps: [{ app: "zed", platform: "windows", files: { "settings.json": { theme: "Old" } } }] });
    const repos = new Map([["alice/my-kit", { description: "我的开发环境清单（由 kitport 创建）", file: "schema_version: 1\n", settings: zedKit }]]);
    const sys = simulatedMachine("new", 0, repos);
    for (const id of [ZED_APP, "GitHub.cli"]) await install(sys, id);
    await exec(sys, "auth", "login");
    await sys.writeFile(ZED, '{"theme": "Ayu"}');
    await init(sys, { choose: ["文件"] });
    const { page } = await init(sys, { choose: ["GitHub", "q"] });
    expect(page).toContain("清单里已有不同的 Zed 设置，没有改动");
    expect(page).not.toContain("较新");
  });

  test("不能确定真的卸载了的：读不到版本、装了但用不了、查不到 ID", () => {
    const scan = { apps: [], optional: [], runtimes: [], hidden: [], manual: [], warnings: [] };
    const env = { runtimes: [], tools: [], warnings: [] };
    const settings = { apps: [], warnings: [] };
    const node = { kind: "runtimes" as const, key: "node@20.11.0", name: "node 20.11.0" };
    const app = { kind: "packages" as const, key: "snipaste", name: "Snipaste" };
    const gone = (part: { scan?: object; env?: object }) => [node, app].map(presentOf({ ...scan, ...part.scan }, { ...env, ...part.env }, settings).isGone);
    expect(gone({})).toEqual([true, true]);
    expect(gone({ env: { warnings: ["x"] } })).toEqual([false, true]);
    expect(gone({ scan: { runtimes: [{ source: "winget", id: "CoreyButler.NVMforWindows" }] } })).toEqual([false, true]);
    expect(gone({ scan: { manual: ["Snipaste"] } })).toEqual([true, false]);
    expect(gone({ scan: { warnings: ["x"] } })).toEqual([true, false]);
  });

  test("本机卸载了存过的软件：清单里保留并说明；进入删除页时默认勾上它，其他电脑存的不勾", async () => {
    const sys = simulatedMachine("new", 0);
    await install(sys, "7zip.7zip");
    await init(sys, { choose: [""] });
    const saved = await savedFile(sys);
    saved.kit.packages.git = { winget: "Git.Git" };
    await sys.writeFile(KIT_FILE, JSON.stringify(saved));
    await sys.exec("winget", ["uninstall", "--id", "7zip.7zip"]);
    const { pages, frames } = await init(sys, { choose: [REMOVE, "q"] });
    expect(pages.at(-1)).toContain("从清单删除 1 项（所有电脑）：7-Zip\n其余 2 项不变\n");
    const page = frames.find((f) => f.includes("勾选要从清单里删除的内容"))!;
    expect(page).toMatch(/● 7-Zip +7zip\.7zip，本机已卸载\n/i);
    expect(page).toContain("○ Git ");
    expect((await init(sys, { choose: [""] })).page).toContain("清单没有变化\n本机已卸载：7-Zip，清单里还保留着\n");
    expect((await savedFile(sys)).kit.packages).toHaveProperty("7zip");
  });

  test("扫描不完整时，不说软件已卸载", async () => {
    const sys = simulatedMachine("new", 0);
    await install(sys, "7zip.7zip");
    await init(sys, { choose: [""] });
    const { exec: run } = sys;
    // 商店软件读不出来
    sys.exec = async (command, args = [], options) => (command === "powershell" && args.join(" ").includes("packages") ? { exitCode: 1, stdout: "", stderr: "" } : run(command, args, options));
    expect((await init(sys, { choose: [""] })).page).not.toContain("已卸载");
  });

  test("node 升级到新的大版本：换掉本机存的，放在第一位；其他电脑的保留", async () => {
    const sys = simulatedMachine("nvm", 0);
    await init(sys, { choose: [""] });
    const saved = await savedFile(sys);
    saved.kit.runtimes.node = ["18.1.0", "20.11.0"];
    await sys.writeFile(KIT_FILE, JSON.stringify(saved));
    const { exec: run } = sys;
    sys.exec = async (command, args = [], options) => {
      const res = await run(command, args, options);
      return command === "node" ? { ...res, stdout: res.stdout.replace("20.11.0", "22.11.0") } : res;
    };
    expect((await init(sys, { choose: [""] })).page).toContain("更新 1 项：node 20.11.0 → 22.11.0\n其余 2 项不变\n");
    expect((await savedFile(sys)).kit.runtimes.node).toEqual(["22.11.0", "18.1.0"]);
  });

  test("加入新发现的：回到保存页显示变化，确认后才保存", async () => {
    const sys = simulatedMachine("new", 0);
    await init(sys, { choose: [""] });
    for (const id of ["jqlang.jq", "7zip.7zip"]) await install(sys, id);
    const { pages, page } = await init(sys, { choose: ["加入新发现的 2 项", ""] });
    expect(pages).toHaveLength(2);
    expect(page).toContain("新增 2 项：7-Zip、jq\n其余 1 项不变\n");
    expect(page).not.toMatch(/新发现/);
    expect(Object.keys((await savedFile(sys)).kit.packages).sort()).toEqual(["7zip", "jq", "snipaste"]);
  });

  test("仓库名被别的仓库占用：换一个名字", async () => {
    const sys = simulatedMachine("new", 0);
    await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
    await exec(sys, "auth", "login");
    await sys.exec("gh", ["api", "user/repos"], { stdin: JSON.stringify({ name: "my-kit", description: "别的" }) });
    const { code, text } = await init(sys, { choose: ["GitHub"], answers: ["a b", "kit2"] });
    expect(code).toBe(0);
    expect(text).toContain("alice/my-kit 已经存在，而且不是 kitport 的仓库。");
    expect(text).toContain("✓ 已保存：https://github.com/alice/kit2");
    // 下次直接用上次的名字，不再问
    expect((await init(sys, { choose: [""] })).page).toMatch(/❯ ● GitHub +alice\/kit2\n[^]*回车 结束/);
  });

  test("软件、开发环境和软件设置在同一页：各自取消勾选，互不影响", async () => {
    const sys = simulatedMachine("nvm", 0);
    await sys.writeFile(ZED, '{"theme": "One Dark"}');
    // 默认 Node 勾选；Zed 没装，设置默认不勾选。取消 Node，勾上 Zed
    const { frames } = await init(sys, { choose: ["文件"], kit: ["Node 20.11.0", "Zed 的设置"] });
    const page = frames.find((f) => f.startsWith(`  ${KIT}`))!;
    expect(page).toMatch(/❯ ● Snipaste [^\n]*\n+  运行环境\n  ● Node 20\.11\.0 *\n+  软件设置\n  ○ Zed/);
    const kit = await savedFile(sys);
    expect(Object.keys(kit.kit.packages)).toEqual(["snipaste"]);
    expect(kit.kit.runtimes).toBeUndefined();
    expect(kit.settings.apps).toMatchObject([{ app: "zed" }]);
    // 勾选只有一页，然后就是保存到哪里
    expect([...new Set(frames.map((f) => f.split("\n")[0]!.trim()))]).toEqual([KIT, "保存到哪里？"]);
  });

  test("勾选时取消、什么都不选：不留草稿，不登录", async () => {
    for (const kit of ["q", "a\r"]) {
      const sys = simulatedMachine("nvm", 0);
      expect((await init(sys, { kit })).code).toBe(0);
      expect(await sys.exists(DRAFT)).toBe(false);
      expect(sys.execCalls.some((c) => c.command === "gh")).toBe(false);
    }
  });

  test("连不上 GitHub：选 GitHub 时说明原因，选好的内容留着；选文件照样能存", async () => {
    const sys = simulatedMachine("new", 0);
    const { httpRequest } = sys;
    sys.httpRequest = async (url, options) => (url.includes("github") ? { ok: false, error: "x", errorKind: "timeout" } : httpRequest(url, options));
    const { code, text } = await init(sys, { choose: ["GitHub"] });
    expect(code).toBe(1);
    expect(text).toContain("无法访问 GitHub");
    expect(text).toContain("选好的内容留在本机，运行 kp sync 接着保存。");
    expect(sys.execCalls.some((c) => c.command === "gh")).toBe(false);

    const saved = await init(sys, { choose: ["文件"] });
    expect(saved).toMatchObject({ code: 0, text: expect.stringContaining("✓ 已保存：文档\\kitport.json") });
    expect((await savedFile(sys)).kit.packages).toHaveProperty("snipaste");
  });

  test("上次存在 GitHub、这次连不上：写明连不上，不说要重新运行，仍然能改存文件", async () => {
    const sys = simulatedMachine("new", 0);
    await init(sys, { choose: ["GitHub"], answers: [""] });
    const { httpRequest } = sys;
    sys.httpRequest = async (url, options) => (url.includes("github") ? { ok: false, error: "x", errorKind: "timeout" } : httpRequest(url, options));
    const { code, text, page } = await init(sys, { choose: ["文件"] });
    expect(code).toBe(0);
    expect(page).toContain("alice/my-kit；现在连不上");
    expect(text).not.toContain("重新运行");
    expect(text).toContain("✓ 已保存：文档\\kitport.json");
  });

  test("选了 GitHub 又不想装 gh：回到选择页，可以改存文件", async () => {
    const sys = simulatedMachine("new", 0);
    const { code, text } = await init(sys, { choose: ["GitHub", "文件"], answers: ["n"] });
    expect(code).toBe(0);
    expect(text).toContain("✓ 已保存：文档\\kitport.json");
    expect(await sys.exists(DRAFT)).toBe(false);
  });

  test("不是终端时不能运行", async () => {
    const err: string[] = [];
    expect(await runCli(["init"], simulatedMachine("new", 0), { out: () => {}, err: (t) => void err.push(t) })).toBe(1);
    expect(err[0]).toContain("要在终端里勾选");
  });

  test("软件没扫描出来：说明原因并停下，不存成空的清单", async () => {
    const sys = simulatedMachine("new", 0);
    const { exec: run } = sys;
    sys.exec = (command, args = [], options) =>
      command === "powershell" || args[0] === "export" ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "坏了" }) : run(command, args, options);
    const { code, text } = await init(sys, {});
    expect(code).toBe(1);
    expect(text).toContain("无法读取已安装的软件（winget export 失败");
    expect(wroteToGitHub(sys)).toBe(false);
  });

  test("gh 装不上：说明原因，选好的内容留在本机", async () => {
    const sys = simulatedMachine("new", 0);
    const { exec: run } = sys;
    sys.exec = (command, args = [], options) =>
      args.includes("GitHub.cli") ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "网络断了" }) : run(command, args, options);
    const { code, text } = await init(sys, { choose: ["GitHub"], answers: [""] });
    expect(code).toBe(1);
    expect(text).toContain("✗ gh：网络断了");
    expect(await sys.exists(DRAFT)).toBe(true);
  });

  // 用户反馈（2026-12-22）：想存到另一个账号，但总是显示同一个
  test("换账号：登录另一个，存到新账号下，原来那份不动；之后能直接换回来", async () => {
    const repos = new Map([["alice/my-kit", { description: "我的开发环境清单（由 kitport 创建）", file: "schema_version: 1\n" }]]);
    const sys = simulatedMachine("new", 0, repos);
    const { code, text, pages } = await init(sys, { choose: ["GitHub", OTHER_ACCOUNT, ""], answers: [""] });
    expect(code).toBe(0);
    expect(pages[1]).toMatch(/○ GitHub +alice\/my-kit\n/);
    expect(pages[2]).toMatch(/❯ ● GitHub +bob\/my-kit\n/);
    expect(text).toContain("浏览器里登录着 alice 时，用无痕窗口打开：\nhttps://github.com/login/device\n");
    expect(text).toContain("✓ 已换成 bob");
    expect(text).toContain("✓ 已保存：https://github.com/bob/my-kit");
    expect(repos.get("alice/my-kit")!.file).toBe("schema_version: 1\n");

    const back = await init(sys, { choose: [OTHER_ACCOUNT, "", "q"] });
    expect(back.pages[1]).toStartWith("换成哪个 GitHub 账号？\n❯ ● alice\n○ 登录另一个账号\n");
    expect(back.text).toContain("✓ 已换成 alice");
    expect(repos.get("alice/my-kit")!.file).toBe("schema_version: 1\n");
  });

  test("换账号没有换成：说明原因，仍然用原来的账号", async () => {
    // 浏览器里登录的还是同一个账号
    const only = simulatedMachine("new", 0, new Map(), ["alice"]);
    await init(only, { choose: ["GitHub"], answers: [""] });
    const same = await init(only, { choose: [RESELECT, OTHER_ACCOUNT, "q"], kit: ["GitHub CLI"] });
    expect(same.text).toContain("现在还是 alice，没有换。");
    expect(same.text).toContain("没有保存。");
    expect(same.page).toMatch(/❯ ● GitHub +alice\/my-kit\n/);

    const sys = simulatedMachine("new", 0);
    await init(sys, { choose: ["GitHub"], answers: [""] });
    const { exec: run } = sys;
    sys.exec = async (command, args = [], options) => {
      const res = await run(command, args, options);
      return command === "gh" && args[1] === "status" ? { ...res, stdout: res.stdout.replace("(keyring)", "(GH_TOKEN)") } : res;
    };
    expect((await init(sys, { choose: [OTHER_ACCOUNT, "q"] })).text).toContain("环境变量 GH_TOKEN 里的账号");
  });
});

describe("两台电脑用文件来回传", () => {
  const DOWN = "C:\\Users\\demo\\Downloads\\kitport.json";
  const KEYMAP = "C:\\Users\\demo\\AppData\\Roaming\\Zed\\keymap.json";
  const pc = async (theme: string) => {
    const sys = simulatedMachine("new", 0);
    await sys.exec("winget", ["install", "--id", "ZedIndustries.Zed"]);
    await sys.writeFile(ZED, JSON.stringify({ theme }));
    return sys;
  };
  /** 把 from 存的文件传到 sys 的「下载」里，运行 kp sync；choose 写会出现的单选页，end 写最后一页的操作，选文件时窗口里选中它。返回同步那一页 */
  const receive = async (sys: Sys, from: Sys, choose: string[] = [], end: string[] = []) => {
    await sys.writeFile(DOWN, await from.readFile(KIT_FILE));
    const { exec } = sys;
    sys.exec = async (command, args = [], options) => (args.join(" ").includes("OpenFileDialog") ? { exitCode: 0, stdout: DOWN, stderr: "" } : exec(command, args, options));
    const pickFile = end.includes("选择文件");
    const { syncPage, endPage } = await kp(sys, ["sync"], { choose, end });
    sys.exec = exec;
    if (pickFile) expect(endPage).toBe("没有找到新的清单文件\n本机和上次的清单一致。收到了新文件的话，按 o 选择\n回车 结束   o 选择文件   c 切换同步方式");
    return syncPage;
  };
  const themeOf = async (sys: Sys) => JSON.parse(await sys.readFile(ZED)).theme;

  test("各自存过的两份清单：第一次同步别人的，不默认换掉自己的设置和快捷键", async () => {
    const [a, b] = [await pc("A"), await pc("B")];
    await a.writeFile(KEYMAP, '[{"bindings":{"a":"b"}}]');
    await b.writeFile(KEYMAP, '[{"bindings":{"x":"y"}}]');
    for (const sys of [a, b]) await init(sys, { choose: [""] });
    // b 上次用的是自己那份：「下载」里的不是同一份，不会自己拿来用，要用户选
    const page = await receive(b, a, [], ["选择文件"]);
    expect(page).toStartWith(`  ${RESTORE_PAGE}\n`);
    expect(page).toMatch(/○ Zed 的设置 +1 项，快捷键（整份替换），和本机现有的设置不同/);
    expect(await themeOf(b)).toBe("B");
    expect(await b.readFile(KEYMAP)).toContain('"x"');
  });

  // 真机测试前发现（2026-12-23）：从 GitHub 换成文件，改动没有存进去；另一台第二次同步默认换回旧的
  test("GitHub 和文件换着用：各记各的，改动都存得进去，不会默认换回旧的", async () => {
    const [a, b] = [await pc("旧"), await pc("B")];
    await init(a, { choose: ["文件"] });
    await a.writeFile(ZED, '{"theme":"中"}');
    await init(a, { choose: ["GitHub"], answers: [""] });
    await a.writeFile(ZED, '{"theme":"新"}');
    expect((await init(a, { choose: ["文件"] })).pages.at(-1)).toContain("更新 1 项：Zed 的设置");
    expect(JSON.stringify((await savedFile(a)).settings)).toContain("新");
    // GitHub 那份仍然认得出是本机改的
    expect((await init(a, { choose: ["GitHub", ""] })).pages.at(-1)).toContain("更新 1 项：Zed 的设置");

    // b 没有要它：再同步一次也不能默认勾上
    // 只找到「下载」里这一份：不用问在哪里
    const first = await receive(b, a, [RESTORE]);
    expect(first).toStartWith(`  ${RESTORE_PAGE}\n`);
    expect(first).toMatch(/○ Zed 的设置 +1 项，和本机现有的设置不同/);
    // 之后是双向：由用户二选一
    const choice = /\n  两边都改过，选一个\n❯ ○ Zed 的设置 +用清单的\n  ○ Zed 的设置 +用本机的\n/;
    expect(await receive(b, a)).toMatch(choice);
    // a 又改了也一样
    await a.writeFile(ZED, '{"theme":"更新"}');
    await init(a, { choose: ["文件"] });
    expect(await receive(b, a)).toMatch(choice);
    expect(await themeOf(b)).toBe("B");
  });

  test("同一份清单传过去、改完传回来：没改过的一边直接跟着更新", async () => {
    const [a, b] = [await pc("A"), simulatedMachine("new", 0)];
    await init(a, { choose: [""] });
    expect(await receive(b, a, [RESTORE])).toMatch(/● Zed *\n+  软件设置\n  ● Zed 的设置 +1 项\n/);
    expect(await themeOf(b)).toBe("A");
    await b.writeFile(ZED, '{"theme":"B 改的"}');
    // b 没有运行过 init，直接 kp sync 就能存
    const saved = await kp(b, ["sync"], {});
    expect(saved.syncPage).toMatch(/^  本机有变化\n+  保存到清单\n❯ ● Zed 的设置 +改过\n/);
    expect(saved.text).toContain("✓ 已保存到清单：Zed 的设置");
    // a 不用选文件，「下载」里的自己会找到
    expect(await receive(a, b)).toMatch(/^  清单有更新\n+  还原到本机\n❯ ● Zed 的设置 +其他电脑改过\n/);
    expect(await themeOf(a)).toBe("B 改的");
  });
});

test("卸载了软件，先 kp init 再第一次 kp sync：不会默认装回来", async () => {
  const sys = simulatedMachine("new", 0);
  for (const id of ["GitHub.cli", "7zip.7zip"]) await sys.exec("winget", ["install", "--id", id]);
  await init(sys, { choose: ["GitHub"] });
  await sys.exec("winget", ["uninstall", "--id", "7zip.7zip"]);
  // 提示过一次之后也一样
  for (let i = 0; i < 2; i++) await init(sys, { choose: [""] });
  const { syncPage } = await kp(sys, ["sync"], {});
  // 列出来让用户选，默认不勾
  expect(syncPage).toMatch(/\n+  还原到本机\n❯ ○ 7-Zip +本机没装\n/);
  expect(sys.execCalls.some((c) => c.args[0] === "install" && c.args.includes("7zip.7zip") && c.args.includes("--silent"))).toBe(false);
});
