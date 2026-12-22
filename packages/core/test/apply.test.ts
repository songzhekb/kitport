import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  createFakeSys,
  createManifestReader,
  formatReview,
  loadManifest,
  parseBrewInstalled,
  parseGitHubRef,
  suggestGitHubRef,
  parseMiseList,
  parseWingetExport,
  planApply,
  scanMachine,
  versionMatches,
  type DepsPlan,
} from "../src/index.ts";

const NO_DEPS: DepsPlan = { platform: "windows", actions: [], alreadyReady: [], conflictingManagers: [], backupDir: "" };

describe("parseGitHubRef", () => {
  test("解析默认路径与自定义子路径", () => {
    expect(parseGitHubRef("github:acme/team-env")).toEqual({
      owner: "acme",
      repo: "team-env",
      path: "kit.yaml",
    });
    expect(parseGitHubRef("github:acme/team-env/profiles/team.kit.yaml")).toEqual({
      owner: "acme",
      repo: "team-env",
      path: "profiles/team.kit.yaml",
    });
    expect(parseGitHubRef("github:acme/team-env/../secret")).toBeUndefined();
    expect(parseGitHubRef("./team.kit.yaml")).toBeUndefined();
  });

  test("粘贴 GitHub 网址或 owner/repo 时给出正确写法", async () => {
    const cases: [string, string | undefined][] = [
      ["https://github.com/acme/team-env", "github:acme/team-env"],
      ["https://github.com/acme/team-env.git", "github:acme/team-env"],
      ["github.com/acme/team-env/blob/main/kits/team.kit.yaml?plain=1", "github:acme/team-env/kits/team.kit.yaml"],
      ["acme/team-env", "github:acme/team-env"],
      ["kits/team.kit.yaml", undefined],
      ["./team-env", undefined],
      ["https://gitlab.com/acme/team-env", undefined],
    ];
    for (const [input, expected] of cases) expect([input, suggestGitHubRef(input)]).toEqual([input, expected]);
    const reader = createManifestReader(createFakeSys());
    expect(reader("https://github.com/acme/team-env")).rejects.toThrow("请写成 github:acme/team-env");
  });

  test("拒绝会改变 API 请求的字符", () => {
    expect(parseGitHubRef("github:acme/team-env/kit.yaml?ref=other-branch")).toBeUndefined();
    expect(parseGitHubRef("github:acme/team-env/kit.yaml#x")).toBeUndefined();
    expect(parseGitHubRef("github:acme/team-env/a%2F..%2Fb.yaml")).toBeUndefined();
    expect(parseGitHubRef("github:acme/team env")).toBeUndefined();
    expect(parseGitHubRef("github:ac.me/team-env")).toBeUndefined();
  });
});

describe("createManifestReader 的 GitHub 路径", () => {
  test("路径中的特殊字符会编码后再传给 gh api", async () => {
    const sys = createFakeSys({
      commands: () => ({ exitCode: 0, stdout: "schema_version: 1\n", stderr: "" }),
    });
    await createManifestReader(sys)("github:acme/team-env/配置/team kit.yaml".replace(" ", "_"));
    expect(sys.execCalls[0]?.args.at(-1)).toBe(
      `repos/acme/team-env/contents/${encodeURIComponent("配置")}/team_kit.yaml`,
    );
  });
});

describe("createManifestReader", () => {
  test("支持 github: 清单及仓库内相对路径 extends，并透传代理给 gh", async () => {
    const sys = createFakeSys({
      commands: (cmd, args) => {
        if (cmd === "gh" && args[0] === "api") {
          const endpoint = args[args.length - 1];
          if (endpoint === "repos/acme/team-env/contents/profiles/dev.kit.yaml") {
            return {
              exitCode: 0,
              stdout: 'schema_version: 1\nextends: ./base.kit.yaml\npackages:\n  obsidian: { winget: Obsidian.Obsidian }\n',
              stderr: "",
            };
          }
          if (endpoint === "repos/acme/team-env/contents/profiles/base.kit.yaml") {
            return {
              exitCode: 0,
              stdout: 'schema_version: 1\npackages:\n  git: { winget: Git.Git, brew: git }\n',
              stderr: "",
            };
          }
        }
        return { exitCode: 1, stdout: "", stderr: "404 Not Found" };
      },
    });

    const reader = createManifestReader(sys, { proxyUrl: "http://127.0.0.1:7890" });
    const loaded = await loadManifest("github:acme/team-env/profiles/dev.kit.yaml", reader);
    expect(loaded.errors).toEqual([]);
    expect(loaded.resolved?.sources).toEqual([
      "github:acme/team-env/profiles/base.kit.yaml",
      "github:acme/team-env/profiles/dev.kit.yaml",
    ]);
    expect(Object.keys(loaded.resolved?.packages ?? {})).toEqual(["git", "obsidian"]);
    expect(sys.execCalls[0]?.options.env?.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
  });

  test("gh 未安装、未登录或找不到文件时给出中文提示", async () => {
    const noGh = createFakeSys();
    const res1 = await loadManifest("github:acme/team-env", createManifestReader(noGh));
    expect(res1.errors[0]?.message).toContain("私有仓库要先安装 gh，再运行 gh auth login");

    const notLogged = createFakeSys({
      commands: () => ({ exitCode: 1, stdout: "", stderr: "To get started with GitHub CLI, please run: gh auth login" }),
    });
    const res2 = await loadManifest("github:acme/team-env", createManifestReader(notLogged));
    expect(res2.errors[0]?.message).toContain("没有登录 GitHub");

    const noRepo = createFakeSys({ commands: () => ({ exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" }) });
    const res0 = await loadManifest("github:acme/typo", createManifestReader(noRepo));
    expect(res0.errors[0]?.message).toContain("找不到仓库 acme/typo，请检查用户名和仓库名");

    const notFound = createFakeSys({
      commands: (_, args) =>
        args.some((a) => a.includes("/contents/")) ? { exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" } : { exitCode: 0, stdout: "", stderr: "" },
    });
    const res3 = await loadManifest("github:acme/team-env", createManifestReader(notFound));
    expect(res3.errors[0]?.message).toContain("找不到 kit.yaml");
  });
});

describe("扫描解析器", () => {
  test("parseWingetExport 提取 PackageIdentifier 并转小写", () => {
    const json = JSON.stringify({
      Sources: [
        {
          Packages: [
            { PackageIdentifier: "Git.Git" },
            { PackageIdentifier: "ZedIndustries.Zed" },
          ],
        },
      ],
    });
    expect([...parseWingetExport(json)]).toEqual(["git.git", "zedindustries.zed"]);
  });

  test("parseBrewInstalled 提取 formula 和 cask", () => {
    const json = JSON.stringify({
      formulae: [{ name: "git", full_name: "git" }, { name: "gh" }],
      casks: [{ token: "zed" }, { token: "obsidian" }],
    });
    const parsed = parseBrewInstalled(json);
    expect([...parsed.formulas]).toEqual(["git", "gh"]);
    expect([...parsed.casks]).toEqual(["zed", "obsidian"]);
  });

  test("parseBrewInstalled 认得别名、旧名和第三方 tap 的 cask 全名", () => {
    const { formulas, casks } = parseBrewInstalled(
      JSON.stringify({
        formulae: [{ name: "python@3.13", full_name: "python@3.13", aliases: ["python", "python3"], oldnames: ["py"] }],
        casks: [{ token: "foo", full_token: "acme/tap/foo", old_tokens: ["foo-old"] }],
      }),
    );
    expect([...formulas]).toEqual(["python@3.13", "python", "python3", "py"]);
    expect([...casks]).toEqual(["foo", "acme/tap/foo", "foo-old"]);
  });

  test("parseMiseList 解析运行环境与工具", () => {
    const json = JSON.stringify({
      node: [{ version: "22.11.0", requested_version: "22.11.0", installed: true, active: true }],
      python: [{ version: "3.12.7", requested_version: "3.12", installed: true, active: true }],
      "npm:@salesforce/cli": [{ version: "2.162.7", requested_version: "2", installed: true, active: true }],
    });
    const parsed = parseMiseList(json);
    expect(parsed.node?.[0]?.version).toBe("22.11.0");
    expect(parsed.python?.[0]?.requestedVersion).toBe("3.12");
    expect(parsed["npm:@salesforce/cli"]?.[0]?.version).toBe("2.162.7");
  });
});

describe("versionMatches", () => {
  test("按 mise 前缀段规则匹配版本", () => {
    expect(versionMatches("3.12", { version: "3.12.7", installed: true, active: true })).toBe(true);
    expect(versionMatches("3.1", { version: "3.12.7", installed: true, active: true })).toBe(false);
    expect(versionMatches("3.12", { version: "3.120.0", installed: true, active: true })).toBe(false);
    expect(versionMatches("zulu-21", { version: "zulu-21.0.13.1", installed: true, active: true })).toBe(true);
    expect(versionMatches("2", { version: "2.162.7", installed: true, active: true })).toBe(true);
    expect(versionMatches("22.11.0", { version: "22.11.0", installed: false, active: false })).toBe(false);
  });
});

describe("scanMachine + planApply + formatReview", () => {
  test("Windows：综合对比软件、运行环境与工具，并清理 winget 临时文件", async () => {
    let writtenTempPath = "";
    const sys = createFakeSys({
      platform: "windows",
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          writtenTempPath = args[2]!;
          await sys.writeFile(
            writtenTempPath,
            JSON.stringify({ Sources: [{ Packages: [{ PackageIdentifier: "Git.Git" }] }] }),
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "mise" && args[0] === "ls") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              node: [{ version: "20.10.0", requested_version: "20", installed: true, active: true }],
              python: [{ version: "3.12.7", requested_version: "3.12", installed: true, active: true }],
              java: [{ version: "zulu-21.0.13.1", requested_version: "zulu-21", installed: true, active: true }],
              "npm:pnpm": [{ version: "9.15.0", requested_version: "9", installed: true, active: true }],
            }),
            stderr: "",
          };
        }
        return { exitCode: -1, stdout: "", stderr: "not found", notFound: true };
      },
    });

    const state = await scanMachine(sys);
    expect(writtenTempPath).not.toBe("");
    // 验证 winget export 临时文件已被清理
    expect(await sys.exists(writtenTempPath)).toBe(false);

    const plan = planApply(
      {
        sources: ["team.kit.yaml", "my.kit.yaml"],
        packages: {
          git: { winget: "Git.Git", brew: "git", from: "team.kit.yaml" },
          zed: { winget: "ZedIndustries.Zed", cask: "zed", from: "my.kit.yaml" },
          raycast: { cask: "raycast", from: "my.kit.yaml" },
        },
        runtimes: {
          node: { versions: ["22.11.0"], from: "team.kit.yaml" },
          python: { versions: ["3.12"], from: "team.kit.yaml" },
          java: { versions: ["zulu-17", "zulu-21"], from: "team.kit.yaml" },
        },
        tools: {
          "npm:pnpm": { version: "9", from: "team.kit.yaml" },
          "npm:@salesforce/cli": { version: "2", from: "team.kit.yaml" },
        },
      },
      state,
    );

    expect(plan.needMise).toBe(false);
    expect(plan.packages.map((p) => [p.id, p.status])).toEqual([
      ["git", "installed"],
      ["zed", "install"],
      ["raycast", "unsupported"],
    ]);
    expect(plan.runtimes.map((r) => [r.name, r.status, r.missing])).toEqual([
      ["node", "mismatch", ["22.11.0"]],
      ["python", "installed", []],
      ["java", "mismatch", ["zulu-17"]],
    ]);
    expect(plan.tools.map((t) => [t.name, t.status])).toEqual([
      ["npm:pnpm", "installed"],
      ["npm:@salesforce/cli", "install"],
    ]);

    expect(formatReview(plan, NO_DEPS, { dryRun: true })).toBe(
      [
        "预览（--dry-run，不会改动本机）",
        "  系统：Windows",
        `  清单：${plan.sources.map((x) => x.split(/[\\/]/).at(-1)).join(" → ")}`,
        "",
        "开发工具：",
        "   1  node 22.11.0，本机已有 20.10.0，会保留（来自 team.kit.yaml）",
        "   2  java zulu-17、zulu-21（默认用 zulu-17），本机已有 zulu-21.0.13.1，会保留（来自 team.kit.yaml）",
        "   3  npm:@salesforce/cli 2（来自 team.kit.yaml）",
        "",
        "软件（安装较慢；Windows 可能会弹出管理员授权窗口，请选「是」）：",
        "   4  zed（ZedIndustries.Zed）（来自 my.kit.yaml）",
        "",
        "已经装好，不用处理：python 3.12、npm:pnpm 9、git",
        "不适用于 Windows，跳过：raycast",
        "",
        "共安装 4 项：node、java、npm:@salesforce/cli、zed",
      ].join("\n"),
    );
  });

  test("只有一份清单时不重复写来源；要用 winget 装软件时提前说明会弹出授权窗口", () => {
    const state = {
      platform: "windows" as const,
      wingetAvailable: true,
      wingetIds: new Set<string>(),
      brewAvailable: false,
      brewFormulas: new Set<string>(),
      brewCasks: new Set<string>(),
      miseInstalled: true,
      miseTools: {},
      warnings: [],
    };
    const manifest = { sources: ["a.yaml"], packages: { jq: { winget: "jqlang.jq", from: "a.yaml" } }, runtimes: {}, tools: {} };
    const text = formatReview(planApply(manifest, state), NO_DEPS);
    expect(text).toContain("   1  jq（jqlang.jq）\n");
    expect(text).toContain("Windows 可能会弹出管理员授权窗口");
    const installed = planApply(manifest, { ...state, wingetIds: new Set(["jqlang.jq"]) });
    expect(formatReview(installed, NO_DEPS)).not.toContain("授权");
  });

  test("未安装 mise 时提示需要先安装 mise，运行环境和工具全列为要安装", async () => {
    const sys = createFakeSys({
      platform: "windows",
      commands: {
        // mise 不存在（默认 notFound）
      },
    });
    const state = await scanMachine(sys);
    expect(state.miseInstalled).toBe(false);

    const plan = planApply(
      {
        sources: ["team.kit.yaml"],
        packages: {},
        runtimes: { node: { versions: ["22.11.0"], from: "team.kit.yaml" } },
        tools: { "npm:pnpm": { version: "9", from: "team.kit.yaml" } },
      },
      state,
    );

    expect(plan.needMise).toBe(true);
    expect(plan.runtimes[0]?.status).toBe("install");
    expect(plan.tools[0]?.status).toBe("install");
  });

  test("macOS：对比 brew formula 与 cask", async () => {
    const sys = createFakeSys({
      platform: "macos",
      commands: {
        "brew info --json=v2 --installed": {
          exitCode: 0,
          stdout: JSON.stringify({
            formulae: [{ name: "git" }],
            casks: [{ token: "zed" }],
          }),
        },
        "mise ls --json": { exitCode: 0, stdout: "{}" },
      },
    });

    const state = await scanMachine(sys);
    const plan = planApply(
      {
        sources: ["team.kit.yaml"],
        packages: {
          git: { winget: "Git.Git", brew: "git", from: "team.kit.yaml" },
          zed: { winget: "ZedIndustries.Zed", cask: "zed", from: "team.kit.yaml" },
          obsidian: { winget: "Obsidian.Obsidian", cask: "obsidian", from: "team.kit.yaml" },
          powertoys: { winget: "Microsoft.PowerToys", from: "team.kit.yaml" },
        },
        runtimes: {},
        tools: {},
      },
      state,
    );

    expect(plan.packages.map((p) => [p.id, p.status])).toEqual([
      ["git", "installed"],
      ["zed", "installed"],
      ["obsidian", "install"],
      ["powertoys", "unsupported"],
    ]);
  });
});

describe("默认版本是否在全局生效", () => {
  const manifestText = 'schema_version: 1\nruntimes:\n  node: "22.11.0"\ntools:\n  "npm:pnpm": "9"\n';
  // 清单路径按运行测试的系统解析，不能写死 C:\\（CI 在 Linux 上也要跑）
  const manifestPath = resolve("team.kit.yaml");

  async function planWith(miseLs: Record<string, unknown>) {
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\a",
      files: { [manifestPath]: manifestText },
      commands: (cmd, args) =>
        cmd === "mise" && args[0] === "ls"
          ? { exitCode: 0, stdout: JSON.stringify(miseLs), stderr: "" }
          : { exitCode: -1, stdout: "", stderr: "", notFound: true },
    });
    const loaded = await loadManifest(manifestPath, createManifestReader(sys));
    const state = await scanMachine(sys);
    return { sys, plan: planApply(loaded.resolved!, state) };
  }

  test("在主目录运行 mise ls（避免项目目录的 .mise.toml 改变「生效版本」）", async () => {
    const { sys } = await planWith({});
    const call = sys.execCalls.find((c) => c.command === "mise" && c.args[0] === "ls")!;
    expect(call.options?.cwd).toBe("C:\\Users\\a");
  });

  test("装了但一个版本都没生效（没有全局配置）：需设为默认版本", async () => {
    const { plan } = await planWith({
      node: [{ version: "22.11.0", installed: true, active: false }],
      "npm:pnpm": [{ version: "9.15.0", installed: true, active: false }],
    });
    expect(plan.runtimes[0]).toMatchObject({ status: "mismatch", defaultFix: "set", missing: [] });
    expect(plan.tools[0]).toMatchObject({ status: "mismatch", defaultFix: "set" });
    const text = formatReview(plan, NO_DEPS);
    expect(text).toContain("node 22.11.0，已装好，只需设为默认版本");
    expect(text).toContain("npm:pnpm 9，已装好，只需设为默认版本");
  });

  test("另一个版本在生效：需切换默认版本；清单版本在生效：已安装", async () => {
    const { plan } = await planWith({
      node: [
        { version: "20.10.0", installed: true, active: true },
        { version: "22.11.0", installed: true, active: false },
      ],
      "npm:pnpm": [{ version: "9.15.0", installed: true, active: true }],
    });
    expect(plan.runtimes[0]).toMatchObject({ status: "mismatch", defaultFix: "switch" });
    expect(plan.tools[0]).toMatchObject({ status: "installed" });
    expect(plan.tools[0]!.defaultFix).toBeUndefined();
  });
});
