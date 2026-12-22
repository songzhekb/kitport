import { describe, expect, test } from "bun:test";
import { createFakeSys } from "../src/fake-sys.ts";
import {
  createKitRepo,
  currentAccount,
  findKitRepos,
  inspectRepo,
  KIT_REPO_DESCRIPTION,
  saveKitFiles,
} from "../src/kit-repo.ts";
import type { ExecResult } from "../src/sys.ts";

const KIT = "schema_version: 1\n";
const SETTINGS = '{ "schema_version": 1, "apps": [] }\n';

interface FakeRepo {
  private: boolean;
  description?: string;
  pushed?: string;
  /** kit.yaml */
  file?: string;
  /** settings.json */
  settings?: string;
}

const out = (value: unknown): ExecResult => ({ exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
const httpError = (status: number, message: string): ExecResult => ({
  exitCode: 1,
  stdout: JSON.stringify({ message, status: String(status) }),
  stderr: `gh: ${message} (HTTP ${status})\n`,
});
const shaOf = (text: string) => `sha-${Buffer.from(text).toString("hex")}`;

/** 内存里的 GitHub，账号是 alice。override 返回结果时优先使用，用来模拟失败 */
function fakeGitHub(repos: Record<string, FakeRepo>, override?: (method: string, path: string) => ExecResult | undefined, scopes: string | null = "gist, repo") {
  const raw = (name: string) => {
    const r = repos[name]!;
    return {
      full_name: name,
      private: r.private,
      description: r.description ?? null,
      pushed_at: r.pushed ?? "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    };
  };
  const sys = createFakeSys({
    commands: (command, args, options) => {
      expect(command).toBe("gh");
      expect(args.slice(0, 3)).toEqual(["api", "--hostname", "github.com"]);
      const method = args.includes("--method") ? args[args.indexOf("--method") + 1]! : "GET";
      const path = args.find((a) => /^(user|repos\/)/.test(a))!;
      const forced = override?.(method, path);
      if (forced) return forced;
      const body = options.stdin === undefined ? undefined : JSON.parse(options.stdin);

      if (path === "user") {
        const header = scopes === null ? "" : `X-Oauth-Scopes: ${scopes}\r\n`;
        return out(`HTTP/2.0 200 OK\r\nX-Accepted-Oauth-Scopes: \r\n${header}\r\n{"login":"alice"}`);
      }
      if (path.startsWith("user/repos?")) return out(Object.keys(repos).map((n) => `${JSON.stringify(raw(n))}\n`).join(""));
      if (path === "user/repos") {
        const name = `alice/${body.name}`;
        if (repos[name]) return httpError(422, "Repository creation failed.");
        repos[name] = { private: body.private, description: body.description };
        return out(raw(name));
      }
      const [, name, rest] = path.match(/^repos\/([^/]+\/[^/]+)(?:\/(.+))?$/)!;
      const repo = repos[name!];
      if (!repo) return httpError(404, "Not Found");
      if (!rest) return out(raw(name!));
      const key = ({ "contents/kit.yaml": "file", "contents/settings.json": "settings" } as const)[rest];
      if (!key) throw new Error(`没有预设的路径：${path}`);
      const text = repo[key];
      if (method === "GET") {
        if (text === undefined) return httpError(404, "Not Found");
        // GitHub 返回的 base64 带换行
        const content = Buffer.from(text).toString("base64").replace(/(.{8})/g, "$1\n");
        return out({ type: "file", encoding: "base64", content, sha: shaOf(text) });
      }
      if (body.sha !== (text === undefined ? undefined : shaOf(text))) return httpError(409, `${rest} does not match`);
      const saved: string = Buffer.from(body.content, "base64").toString("utf8");
      repo[key] = saved;
      return out({ content: { sha: shaOf(saved) } });
    },
  });
  const writes = () => sys.execCalls.filter((c) => c.args.includes("--method"));
  return { sys, repos, writes };
}

const kitRepo = (extra: Partial<FakeRepo> = {}): FakeRepo => ({
  private: true,
  description: KIT_REPO_DESCRIPTION,
  file: KIT,
  ...extra,
});

describe("currentAccount", () => {
  test("返回账号，并把代理传给 gh", async () => {
    const { sys } = fakeGitHub({});
    expect(await currentAccount(sys, { proxyUrl: "http://127.0.0.1:7890" })).toEqual({ ok: true, login: "alice", accessUnknown: false });
    expect(sys.execCalls[0]!.options.env?.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
  });

  test("没有 repo 权限；细粒度 token 无法确认权限", async () => {
    expect(await currentAccount(fakeGitHub({}, undefined, "gist, public_repo").sys)).toMatchObject({ ok: false, reason: "denied" });
    expect(await currentAccount(fakeGitHub({}, undefined, "").sys)).toMatchObject({ ok: false, reason: "denied" });
    expect(await currentAccount(fakeGitHub({}, undefined, null).sys)).toMatchObject({ ok: true, accessUnknown: true });
  });

  const failures: [string, ExecResult, string][] = [
    ["没有 gh", { exitCode: -1, stdout: "", stderr: "", notFound: true }, "no-gh"],
    ["没登录", { exitCode: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" }, "no-login"],
    ["登录失效", httpError(401, "Bad credentials"), "no-login"],
    ["超时", { exitCode: -1, stdout: "", stderr: "", timedOut: true }, "network"],
    ["断网", { exitCode: 1, stdout: "", stderr: 'Get "https://api.github.com/user": dial tcp: lookup api.github.com: no such host' }, "network"],
    ["证书", { exitCode: 1, stdout: "", stderr: "tls: failed to verify certificate: x509: certificate signed by unknown authority" }, "network"],
    ["服务出错", httpError(502, "Bad Gateway"), "network"],
    ["超过次数", httpError(403, "API rate limit exceeded"), "rate-limit"],
    ["被拒绝", httpError(403, "Resource protected by organization SAML enforcement"), "denied"],
  ];
  for (const [name, result, reason] of failures) {
    test(`失败归类：${name}`, async () => {
      const res = await currentAccount(fakeGitHub({}, () => result).sys);
      expect(res).toMatchObject({ ok: false, reason });
      // 给用户的说明里没有 gh 的英文原文
      if (!res.ok) expect(res.message).not.toMatch(/dial|x509|Bad|Resource|exceeded/);
    });
  }

  test("遮住代理密码", async () => {
    const stderr = "proxyconnect tcp: http://alice:S3cret@proxy.example:8080 connection refused";
    const res = await currentAccount(fakeGitHub({}, () => ({ exitCode: 1, stdout: "", stderr })).sys);
    expect(JSON.stringify(res)).not.toContain("S3cret");
    expect(res).toMatchObject({ reason: "network", detail: expect.stringContaining("alice:***@proxy.example") });
  });
});

describe("inspectRepo", () => {
  test("区分四种情况", async () => {
    const { sys } = fakeGitHub({
      "alice/my-kit": kitRepo(),
      "alice/half": kitRepo({ file: undefined }),
      "alice/unmarked": { private: true, file: KIT },
      "alice/blog": { private: true, file: "title: blog\n" },
      "alice/open": kitRepo({ private: false }),
    });
    const status = async (name: string) => {
      const res = await inspectRepo(sys, `alice/${name}`);
      return res.ok ? res.info.status : res.reason;
    };
    expect(await status("my-kit")).toBe("kitport");
    expect(await status("half")).toBe("kitport");
    expect(await status("unmarked")).toBe("kitport");
    expect(await status("blog")).toBe("other");
    expect(await status("open")).toBe("public");
    expect(await status("none")).toBe("missing");
    expect(await inspectRepo(sys, "alice/my-kit")).toMatchObject({ info: { file: { text: KIT, sha: shaOf(KIT) } } });
  });

  test("权限不够、断网不会当成不存在", async () => {
    expect(await inspectRepo(fakeGitHub({}, undefined, "gist").sys, "alice/my-kit")).toMatchObject({ ok: false, reason: "denied" });
    expect(await inspectRepo(fakeGitHub({}, undefined, null).sys, "alice/my-kit")).toMatchObject({ info: { status: "missing", accessUnknown: true } });
    const offline = fakeGitHub({ "alice/my-kit": kitRepo() }, (_, p) => (p.includes("contents") ? httpError(503, "Unavailable") : undefined));
    expect(await inspectRepo(offline.sys, "alice/my-kit")).toMatchObject({ ok: false, reason: "network" });
  });

  test("带上软件设置；没有时不带这个字段", async () => {
    const { sys } = fakeGitHub({ "alice/my-kit": kitRepo({ settings: SETTINGS }), "alice/old": kitRepo() });
    expect(await inspectRepo(sys, "alice/my-kit")).toMatchObject({ info: { file: { text: KIT }, settings: { text: SETTINGS, sha: shaOf(SETTINGS) } } });
    const old = await inspectRepo(sys, "alice/old");
    expect(old.ok && old.info).not.toHaveProperty("settings");
  });

  test("软件设置读取失败：返回失败，不当成没有", async () => {
    const { sys } = fakeGitHub({ "alice/my-kit": kitRepo({ settings: SETTINGS }) }, (_, p) => (p.endsWith("settings.json") ? httpError(503, "Unavailable") : undefined));
    expect(await inspectRepo(sys, "alice/my-kit")).toMatchObject({ ok: false, reason: "network" });
  });

  test("不是 kitport 的仓库不读软件设置", async () => {
    const { sys } = fakeGitHub({ "alice/blog": { private: true, settings: SETTINGS }, "alice/open": kitRepo({ private: false, settings: SETTINGS }) });
    expect(await inspectRepo(sys, "alice/blog")).toMatchObject({ info: { status: "other" } });
    expect(await inspectRepo(sys, "alice/open")).toMatchObject({ info: { status: "public" } });
    expect(sys.execCalls.some((c) => c.args.some((a) => a.endsWith("settings.json")))).toBe(false);
  });

  test("地址不正确时不运行 gh", async () => {
    const { sys } = fakeGitHub({});
    for (const name of ["my-kit", "alice/..", "alice/a?b", "alice/a/b"]) {
      expect(await inspectRepo(sys, name)).toMatchObject({ ok: false, reason: "bad-name" });
    }
    expect(sys.execCalls).toEqual([]);
  });
});

describe("findKitRepos", () => {
  test("只返回有清单的 kitport 仓库，最近更新的在前", async () => {
    const { sys } = fakeGitHub({
      "alice/my-kit": { private: true, file: KIT, pushed: "2026-12-02T00:00:00Z" },
      "alice/work": kitRepo({ pushed: "2026-12-10T00:00:00Z" }),
      "alice/half": kitRepo({ file: undefined }),
      "alice/blog": { private: true, file: KIT },
    });
    const res = await findKitRepos(sys);
    expect(res).toEqual({
      ok: true,
      account: { login: "alice", accessUnknown: false },
      repos: [
        { fullName: "alice/work", private: true, updatedAt: "2026-12-10T00:00:00Z" },
        { fullName: "alice/my-kit", private: true, updatedAt: "2026-12-02T00:00:00Z" },
      ],
    });
    // 没有标记的仓库不逐个读取
    expect(sys.execCalls.some((c) => c.args.some((a) => a.includes("alice/blog")))).toBe(false);
  });

  test("一个都没有，和读取失败，结果不同", async () => {
    expect(await findKitRepos(fakeGitHub({}).sys)).toMatchObject({ ok: true, repos: [] });
    const broken = fakeGitHub({ "alice/my-kit": kitRepo() }, (_, p) => (p.includes("contents") ? httpError(500, "Oops") : undefined));
    expect(await findKitRepos(broken.sys)).toMatchObject({ ok: false, reason: "network" });
  });
});

describe("createKitRepo", () => {
  test("创建私有仓库，说明里带标记", async () => {
    const { sys, repos } = fakeGitHub({});
    expect(await createKitRepo(sys)).toMatchObject({ ok: true, created: true, repo: { fullName: "alice/my-kit", private: true } });
    expect(repos["alice/my-kit"]).toEqual({ private: true, description: KIT_REPO_DESCRIPTION });
  });

  test("创建后中断：重新运行接着做，不重复创建", async () => {
    const { sys, writes } = fakeGitHub({ "alice/my-kit": { private: true, description: KIT_REPO_DESCRIPTION } });
    const res = await createKitRepo(sys);
    expect(res).toMatchObject({ ok: true, created: false });
    expect(res).not.toHaveProperty("file");
    expect(writes()).toEqual([]);
  });

  test("已有清单时一并返回，不做改动", async () => {
    const { sys, writes } = fakeGitHub({ "alice/my-kit": kitRepo() });
    expect(await createKitRepo(sys)).toMatchObject({ ok: true, created: false, file: { text: KIT } });
    expect(writes()).toEqual([]);
  });

  test("名字被占用、仓库公开、名字不合法", async () => {
    const { sys, writes } = fakeGitHub({ "alice/blog": { private: true }, "alice/open": kitRepo({ private: false }) });
    expect(await createKitRepo(sys, { name: "blog" })).toMatchObject({ ok: false, reason: "name-taken" });
    expect(await createKitRepo(sys, { name: "open" })).toMatchObject({ ok: false, reason: "public" });
    for (const name of ["", "我的", "a b", "..", "a.git", "a/b"]) {
      expect(await createKitRepo(sys, { name })).toMatchObject({ ok: false, reason: "bad-name" });
    }
    expect(writes()).toEqual([]);
  });

  test("创建出来却是公开的：报错，不继续", async () => {
    const created = { full_name: "alice/my-kit", private: false, description: KIT_REPO_DESCRIPTION, pushed_at: null, updated_at: "" };
    const { sys, writes } = fakeGitHub({}, (m) => (m === "POST" ? out(created) : undefined));
    expect(await createKitRepo(sys)).toMatchObject({ ok: false, reason: "public" });
    expect(writes()).toHaveLength(1);
  });

  test("看不到的同名仓库、没有创建权限", async () => {
    const exists: ExecResult = { exitCode: 1, stdout: "", stderr: "gh: Repository creation failed. (HTTP 422)\nname already exists on this account\n" };
    expect(await createKitRepo(fakeGitHub({}, (m) => (m === "POST" ? exists : undefined)).sys)).toMatchObject({ reason: "name-taken" });
    const denied = fakeGitHub({}, (m) => (m === "POST" ? httpError(404, "Not Found") : undefined));
    expect(await createKitRepo(denied.sys)).toMatchObject({ reason: "denied" });
  });
});

describe("saveKitFiles", () => {
  const next = `${KIT}\n# 中文\n`;
  const nextSettings = '{ "schema_version": 1, "apps": [{ "app": "软件" }] }\n';
  const both = { kit: next, settings: nextSettings };
  const message = (call: { options: { stdin?: string } }) => JSON.parse(call.options.stdin!).message;

  test("两个文件一起存：先设置后清单，内容走 stdin，不出现在命令行", async () => {
    const { sys, repos, writes } = fakeGitHub({ "alice/my-kit": kitRepo({ file: undefined }) });
    expect(await saveKitFiles(sys, "alice/my-kit", both)).toEqual({ ok: true, written: true });
    expect(repos["alice/my-kit"]).toMatchObject({ file: next, settings: nextSettings });
    expect(writes().map(message)).toEqual(["kitport：保存软件设置", "kitport：保存清单"]);
    for (const call of writes()) {
      expect(call.args.join(" ")).not.toContain(JSON.parse(call.options.stdin!).content);
      expect(JSON.parse(call.options.stdin!)).not.toHaveProperty("sha");
    }
  });

  test("更新两个文件时各自带上 sha", async () => {
    const { sys, repos } = fakeGitHub({ "alice/my-kit": kitRepo({ settings: SETTINGS }) });
    const expected = { kit: shaOf(KIT), settings: shaOf(SETTINGS) };
    expect(await saveKitFiles(sys, "alice/my-kit", both, { expected })).toEqual({ ok: true, written: true });
    expect(repos["alice/my-kit"]).toMatchObject({ file: next, settings: nextSettings });
  });

  test("只存清单：完全不碰 settings.json", async () => {
    const { sys, repos } = fakeGitHub({ "alice/my-kit": kitRepo({ settings: SETTINGS }) });
    expect(await saveKitFiles(sys, "alice/my-kit", { kit: next }, { expected: { kit: shaOf(KIT) } })).toEqual({ ok: true, written: true });
    expect(repos["alice/my-kit"]).toMatchObject({ file: next, settings: SETTINGS });
    expect(sys.execCalls.some((c) => c.args.some((a) => a.endsWith("settings.json")))).toBe(false);
  });

  test("内容相同不写，sha 和读到的不同也算成功", async () => {
    const { sys, writes } = fakeGitHub({ "alice/my-kit": kitRepo({ settings: SETTINGS }) });
    const same = { kit: KIT, settings: SETTINGS };
    expect(await saveKitFiles(sys, "alice/my-kit", same)).toEqual({ ok: true, written: false });
    expect(await saveKitFiles(sys, "alice/my-kit", same, { expected: { kit: "old", settings: "old" } })).toEqual({ ok: true, written: false });
    expect(writes()).toEqual([]);
  });

  test("只写有变化的那个文件", async () => {
    const { sys, writes } = fakeGitHub({ "alice/my-kit": kitRepo({ settings: SETTINGS }) });
    const expected = { kit: shaOf(KIT), settings: shaOf(SETTINGS) };
    expect(await saveKitFiles(sys, "alice/my-kit", { kit: KIT, settings: nextSettings }, { expected })).toMatchObject({ written: true });
    expect(writes().map(message)).toEqual(["kitport：保存软件设置"]);
    expect(await saveKitFiles(sys, "alice/my-kit", both, { expected })).toMatchObject({ written: true });
    expect(writes().map(message)).toEqual(["kitport：保存软件设置", "kitport：保存清单"]);
  });

  test("任何一个文件和读到的不同：两个都不写", async () => {
    const { sys, writes } = fakeGitHub({ "alice/my-kit": kitRepo({ settings: SETTINGS }), "alice/empty": kitRepo({ file: undefined }) });
    const kit = shaOf(KIT);
    const settings = shaOf(SETTINGS);
    const save = (name: string, expected?: { kit?: string; settings?: string }) => saveKitFiles(sys, `alice/${name}`, both, { expected });
    for (const expected of [{ settings }, { settings, kit: "old" }]) {
      expect(await save("my-kit", expected)).toMatchObject({ ok: false, reason: "conflict", message: expect.stringContaining("里的清单") });
    }
    for (const expected of [{ kit }, { kit, settings: "old" }]) {
      expect(await save("my-kit", expected)).toMatchObject({ ok: false, reason: "conflict", message: expect.stringContaining("里的软件设置") });
    }
    // 确认时有、现在被删掉了
    expect(await save("empty", { kit: "old" })).toMatchObject({ reason: "conflict" });
    expect(await save("empty", { settings: "old" })).toMatchObject({ reason: "conflict" });
    expect(writes()).toEqual([]);
  });

  test("写入的瞬间被别处改动", async () => {
    for (const error of [httpError(409, "kit.yaml does not match abc"), httpError(422, 'Invalid request. "sha" wasn\'t supplied.')]) {
      for (const file of ["kit.yaml", "settings.json"]) {
        const { sys, repos } = fakeGitHub({ "alice/my-kit": kitRepo() }, (m, p) => (m === "PUT" && p.endsWith(file) ? error : undefined));
        expect(await saveKitFiles(sys, "alice/my-kit", both, { expected: { kit: shaOf(KIT) } })).toMatchObject({ ok: false, reason: "conflict" });
        expect(repos["alice/my-kit"]!.file).toBe(KIT);
      }
    }
  });

  test("写清单时失败：重新运行接着写，不重复写设置", async () => {
    let offline = true;
    const { sys, repos, writes } = fakeGitHub({ "alice/my-kit": kitRepo() }, (m, p) =>
      offline && m === "PUT" && p.endsWith("kit.yaml") ? httpError(502, "Bad Gateway") : undefined,
    );
    const options = { expected: { kit: shaOf(KIT) } };
    expect(await saveKitFiles(sys, "alice/my-kit", both, options)).toMatchObject({ ok: false, reason: "network" });
    expect(repos["alice/my-kit"]).toMatchObject({ file: KIT, settings: nextSettings });
    offline = false;
    expect(await saveKitFiles(sys, "alice/my-kit", both, options)).toEqual({ ok: true, written: true });
    expect(repos["alice/my-kit"]!.file).toBe(next);
    expect(writes().map(message)).toEqual(["kitport：保存软件设置", "kitport：保存清单", "kitport：保存清单"]);
  });

  test("settings.json 读取失败：两个都不写；只存清单时不受影响", async () => {
    const { sys, writes } = fakeGitHub({ "alice/my-kit": kitRepo({ settings: SETTINGS }) }, (m, p) =>
      m === "GET" && p.endsWith("settings.json") ? httpError(503, "Unavailable") : undefined,
    );
    const options = { expected: { kit: shaOf(KIT) } };
    expect(await saveKitFiles(sys, "alice/my-kit", both, options)).toMatchObject({ ok: false, reason: "network" });
    expect(writes()).toEqual([]);
    expect(await saveKitFiles(sys, "alice/my-kit", { kit: next }, options)).toMatchObject({ written: true });
  });

  test("公开、别的仓库、不存在、只读：都不写", async () => {
    const { sys, writes } = fakeGitHub({ "alice/open": kitRepo({ private: false }), "alice/blog": { private: true } });
    expect(await saveKitFiles(sys, "alice/open", both)).toMatchObject({ reason: "public" });
    expect(await saveKitFiles(sys, "alice/blog", both)).toMatchObject({ reason: "name-taken" });
    expect(await saveKitFiles(sys, "alice/none", both)).toMatchObject({ reason: "missing" });
    expect(writes()).toEqual([]);
    const readonly = fakeGitHub({ "alice/my-kit": kitRepo({ file: undefined }) }, (m) => (m === "PUT" ? httpError(404, "Not Found") : undefined));
    expect(await saveKitFiles(readonly.sys, "alice/my-kit", both)).toMatchObject({ reason: "denied" });
  });
});

test("从创建到保存、再到第二台电脑找到，整个流程", async () => {
  const { sys } = fakeGitHub({});
  const created = await createKitRepo(sys);
  if (!created.ok) throw new Error(created.message);
  expect(await saveKitFiles(sys, created.repo.fullName, { kit: KIT, settings: SETTINGS })).toMatchObject({ written: true });
  expect(await findKitRepos(sys)).toMatchObject({ repos: [{ fullName: "alice/my-kit" }] });
  expect(await inspectRepo(sys, "alice/my-kit")).toMatchObject({ info: { file: { text: KIT }, settings: { text: SETTINGS } } });
});
