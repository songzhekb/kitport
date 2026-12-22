import { describe, expect, test } from "bun:test";
import { createFakeSys, isSameApp, parseStoreProducts, planApply, scanApps, scanFor, type HttpResponse } from "../src/index.ts";

const pkg = (name: string, title: string | null, family = `${name}_abc`) => ({ name, family, title });
const product = (id: string, title: string, publisher: string, family = "") => ({
  ProductId: id,
  LocalizedProperties: [{ ProductTitle: title, PublisherName: publisher }],
  Properties: { PackageFamilyName: family },
});
const reply = (...products: unknown[]): HttpResponse => ({ ok: true, status: 200, body: JSON.stringify({ Products: products }) });

interface Pc {
  winget?: string[];
  /** winget export 里来自 msstore 的 ID */
  msstore?: string[];
  store?: ReturnType<typeof pkg>[] | "fail";
  /** 键是包名 */
  catalog?: Record<string, HttpResponse>;
  byIds?: HttpResponse;
}

function pc({ winget = [], msstore = [], store = [], catalog = {}, byIds }: Pc) {
  const list = (ids: string[]) => ids.map((PackageIdentifier) => ({ PackageIdentifier }));
  const sys = createFakeSys({
    platform: "windows",
    commands: async (cmd, args) => {
      if (cmd === "winget" && args[0] === "export") {
        const Sources = [
          { SourceDetails: { Name: "winget" }, Packages: list(winget) },
          { SourceDetails: { Name: "msstore" }, Packages: list(msstore) },
        ];
        await sys.writeFile(args[2]!, JSON.stringify({ Sources }));
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === "winget" && args[0] === "show") return { exitCode: 0, stdout: `\r   \r見つかりました Power Tools [${args[2]}]\r\nバージョン: 1\r\n`, stderr: "" };
      if (cmd === "powershell" && store !== "fail") {
        return { exitCode: 0, stdout: JSON.stringify({ region: "JP", language: "ja-JP", packages: store }), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "failed", notFound: cmd === "mise" };
    },
    http: (url) => {
      const query = new URL(url).searchParams;
      if (query.has("bigIds")) return byIds ?? reply();
      return catalog[query.get("value")!.replace(/_abc$/, "")] ?? reply();
    },
  });
  return sys;
}

describe("scanApps（Windows）", () => {
  test("合并 winget 和商店软件，隐藏自带应用和厂商工具，运行环境单独列", async () => {
    const sys = pc({
      winget: ["Git.Git", "Microsoft.VCRedist.2015+.x64", "Python.Python.3.12"],
      msstore: ["XP89DCGQ3K6VLD"],
      store: [
        pkg("1234.Snap", "Snap"),
        pkg("Microsoft.WindowsCalculator", "電卓"),
        pkg("RealtekSemiconductorCorp.RealtekAudioControl", "Realtek Audio Console"),
        pkg("Microsoft.VP9VideoExtensions", null),
      ],
      catalog: { "1234.Snap": reply(product("9P1WXPKB68KX", "Snap", "Someone")) },
    });
    const scan = await scanApps(sys);
    expect(scan.apps).toEqual([
      { source: "winget", id: "Git.Git", name: undefined },
      { source: "msstore", id: "XP89DCGQ3K6VLD", name: "Power Tools" },
      { source: "msstore", id: "9P1WXPKB68KX", name: "Snap" },
    ]);
    expect(scan.runtimes.map((r) => r.id)).toEqual(["Python.Python.3.12"]);
    expect(scan.hidden).toHaveLength(4);
    expect(scan.manual).toEqual([]);
    expect(scan.warnings).toEqual([]);
    // 隐藏的软件不发给微软；按本机的地区和语言查
    expect(sys.httpCalls).toHaveLength(1);
    expect(sys.httpCalls[0]!.url).toContain("market=JP&languages=ja-JP%2Cen-US");
  });

  test("winget 里已经有的不重复列，包名相同时连查都不用查", async () => {
    const sys = pc({
      winget: ["SlackTechnologies.Slack", "Microsoft.WindowsTerminal"],
      store: [pkg("91750D7E.Slack", "Slack"), pkg("Microsoft.WindowsTerminal", "ターミナル")],
      catalog: { "91750D7E.Slack": reply(product("9WZDNCRDK3WP", "Slack", "Slack Technologies Inc.")) },
    });
    expect((await scanApps(sys)).apps.map((a) => a.id)).toEqual(["Microsoft.WindowsTerminal", "SlackTechnologies.Slack"]);
    expect(sys.httpCalls).toHaveLength(1);
  });

  test("查不到或接口出错：列出名称让用户手动处理，其他软件照常列出", async () => {
    const offline: HttpResponse = { ok: false, error: "timeout", errorKind: "timeout" };
    const base = { winget: ["Git.Git"], store: [pkg("a.Good", "Good"), pkg("a.Bad", "Bad")] };
    const good = { "a.Good": reply(product("9AAAAAAAAAAA", "Good", "A")) };

    const notFound = await scanApps(pc({ ...base, catalog: good }));
    expect(notFound.apps.map((a) => a.id)).toEqual(["Git.Git", "9AAAAAAAAAAA"]);
    expect(notFound.manual).toEqual(["Bad"]);
    expect(notFound.warnings).toEqual([]);

    for (const broken of [offline, { ok: true, status: 500, body: "" }, { ok: true, status: 200, body: "<html>" }]) {
      const failed = await scanApps(pc({ ...base, catalog: { ...good, "a.Bad": broken } }));
      expect(failed.apps.map((a) => a.id)).toEqual(["Git.Git", "9AAAAAAAAAAA"]);
      expect(failed.manual).toEqual(["Bad"]);
      expect(failed.warnings).toHaveLength(1);
    }

    const noStore = await scanApps(pc({ winget: ["Git.Git"], store: "fail" }));
    expect(noStore.apps.map((a) => a.id)).toEqual(["Git.Git"]);
    expect(noStore.warnings).toEqual(["无法读取从微软商店装的软件"]);
  });
});

test("isSameApp：只有名称相同、发行商对不上时不算同一个", () => {
  const notes = { name: "555.Notes", family: "f", title: "Notes" };
  expect(isSameApp("Acme.Notes", notes, { id: "9", title: "Notes", publisher: "Acme Inc." })).toBe(true);
  expect(isSameApp("Acme.Notes", notes, { id: "9", title: "Notes", publisher: "Other" })).toBe(false);
  expect(isSameApp("Acme.Notes", notes)).toBe(false);
});

test("parseStoreProducts：没有结果和格式不对要能区分", () => {
  expect(parseStoreProducts('{"Products":[]}')).toEqual([]);
  for (const bad of ["", "null", "{}", "<html>"]) expect(parseStoreProducts(bad)).toBeUndefined();
});

test("macOS：只列用户自己装的，不列依赖；运行环境单独列", async () => {
  const formula = (name: string, installed_on_request: boolean) => ({ name, installed: [{ installed_on_request }] });
  const stdout = JSON.stringify({ formulae: [formula("jq", true), formula("oniguruma", false), formula("node@22", true)], casks: [{ token: "zed" }] });
  const scan = await scanApps(createFakeSys({ platform: "macos", commands: { "brew info --json=v2 --installed": { stdout } } }));
  expect(scan.apps).toEqual([{ source: "brew", id: "jq" }, { source: "cask", id: "zed" }]);
  expect(scan.runtimes).toEqual([{ source: "brew", id: "node@22" }]);
});

describe("清单里的商店软件装没装", () => {
  const manifest = (...ids: string[]) => ({
    sources: ["a"], runtimes: {}, tools: {},
    packages: Object.fromEntries(ids.map((winget, i) => [`p${i}`, { winget, from: "a" }])),
  });
  const status = async (sys: ReturnType<typeof pc>, ...ids: string[]) => {
    const plan = planApply(manifest(...ids), await scanFor(sys, manifest(...ids)));
    return { status: plan.packages.map((p) => p.status), warnings: plan.warnings };
  };
  const store = [pkg("1234.Snap", "Snap")];

  test("用清单里的 ID 反查包名再对比，不发送本机装了什么", async () => {
    const byIds = reply(product("9P1WXPKB68KX", "Snap", "S", "1234.Snap_ABC"), product("9BBBBBBBBBBB", "Other", "O", "9.Other_x"));
    const sys = pc({ winget: ["Git.Git"], store, byIds });
    expect(await status(sys, "Git.Git", "9p1wxpkb68kx", "9BBBBBBBBBBB")).toEqual({ status: ["installed", "installed", "install"], warnings: [] });
    expect(sys.httpCalls).toHaveLength(1);
    expect(sys.httpCalls[0]!.url).not.toContain("Snap");
  });

  test("清单里没有商店软件：不联网，也不读商店软件", async () => {
    const sys = pc({ winget: ["Git.Git"], store });
    await status(sys, "Git.Git", "XP89DCGQ3K6VLD");
    expect(sys.httpCalls).toEqual([]);
    expect(sys.execCalls.some((c) => c.command === "powershell")).toBe(false);
  });

  test("本机装的是另一个来源的同一个软件，也算已装；只是顺便查的，查不到不提醒", async () => {
    // 清单写商店版，本机是 winget 版：不用联网
    const local = pc({ winget: ["Microsoft.PowerToys", "liule.Snipaste"], store });
    expect(await status(local, "XP89DCGQ3K6VLD", "9P1WXPKB68KX")).toEqual({ status: ["installed", "installed"], warnings: [] });
    expect(local.httpCalls).toEqual([]);
    // 清单写 winget 版，本机是商店版
    const byIds = reply(product("9P1WXPKB68KX", "Snap", "S", "1234.Snap_abc"));
    expect(await status(pc({ winget: ["Git.Git"], store, byIds }), "liule.Snipaste")).toEqual({ status: ["installed"], warnings: [] });
    expect(await status(pc({ winget: ["Git.Git"], store, byIds: { ok: false } }), "liule.Snipaste")).toEqual({ status: ["install"], warnings: [] });
    // Visual Studio 的不同版次不能互相代替
    expect((await status(pc({ winget: ["Microsoft.VisualStudio.Community"] }), "Microsoft.VisualStudio.Professional")).status).toEqual(["install"]);
  });

  test("接口不可用或读不到本机商店软件时提醒结果可能不准", async () => {
    for (const sys of [pc({ store, byIds: { ok: false } }), pc({ store: "fail" })]) {
      expect((await status(sys, "9P1WXPKB68KX")).warnings).toEqual(["无法确认商店软件装没装（9P1WXPKB68KX）"]);
    }
  });
});
