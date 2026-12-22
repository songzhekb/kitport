import { describe, expect, test } from "bun:test";
import {
  actualVersionMatches,
  checkMachine,
  classifyExecutableOrigin,
  createFakeSys,
  formatCheckReport,
  parseJavaVersion,
  parseZuluBuildVersion,
} from "../src/index.ts";

describe("parseJavaVersion", () => {
  test("识别 Zulu、Temurin 与通用 OpenJDK", () => {
    const zulu = `openjdk version "21.0.13.0.3" 2026-10-24 LTS\nOpenJDK Runtime Environment Zulu21.54+109-CA (build 21.0.13.0.3+1-LTS)`;
    expect(parseJavaVersion(zulu)).toBe("zulu-21.0.13.0.3");

    const temurin = `openjdk version "17.0.10" 2024-01-16\nOpenJDK Runtime Environment Temurin-17.0.10+7`;
    expect(parseJavaVersion(temurin)).toBe("temurin-17.0.10");

    const generic = `openjdk version "21.0.2" 2024-01-16\nOpenJDK Runtime Environment`;
    expect(parseJavaVersion(generic)).toBe("21.0.2");
  });
});

describe("classifyExecutableOrigin", () => {
  test("区分 mise、nvm、Homebrew、Microsoft Store 与其他路径", () => {
    expect(classifyExecutableOrigin("C:\\Users\\test\\AppData\\Local\\mise\\shims\\node.exe").kind).toBe("mise");
    expect(classifyExecutableOrigin("/Users/test/.local/share/mise/installs/node/22.11.0/bin/node").kind).toBe("mise");
    expect(classifyExecutableOrigin("C:\\nvm4w\\nodejs\\node.exe").kind).toBe("nvm");
    expect(classifyExecutableOrigin("/Users/test/.nvm/versions/node/v22.0.0/bin/node").kind).toBe("nvm");
    expect(classifyExecutableOrigin("/opt/homebrew/bin/node").kind).toBe("homebrew");
    expect(classifyExecutableOrigin("C:\\Users\\test\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe").kind).toBe(
      "windows-store",
    );
    expect(classifyExecutableOrigin("C:\\Program Files\\Zulu\\zulu-21\\bin\\java.exe").kind).toBe("other");
  });
});

describe("actualVersionMatches", () => {
  test("按前缀段及发行版规则匹配", () => {
    expect(actualVersionMatches("3.12", "3.12.10")).toBe(true);
    expect(actualVersionMatches("3.1", "3.12.10")).toBe(false);
    expect(actualVersionMatches("zulu-21", "zulu-21.0.13.0.3")).toBe(true);
    expect(actualVersionMatches("zulu-21", "temurin-21.0.5")).toBe(false);
    expect(actualVersionMatches("21", "zulu-21.0.13.0.3")).toBe(true);
    expect(actualVersionMatches("2", "2.162.7")).toBe(true);
  });
});

describe("checkMachine + formatCheckReport", () => {
  test("全部一致时返回 ok=true，且命令固定在用户主目录执行", async () => {
    const sys = createFakeSys({
      platform: "windows",
      homeDir: "C:\\Users\\alice",
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [{ PackageIdentifier: "Git.Git" }] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "mise" && args[0] === "ls") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              node: [{ version: "22.11.0", installed: true, active: true }],
              "npm:pnpm": [{ version: "9.15.0", installed: true, active: true }],
              rust: [{ version: "1.83.0", installed: true, active: true }],
            }),
            stderr: "",
          };
        }
        if (cmd === "node" && args[0] === "-v") return { exitCode: 0, stdout: "v22.11.0\n", stderr: "" };
        if (cmd === "where" && args[0] === "node") {
          return { exitCode: 0, stdout: "C:\\Users\\alice\\AppData\\Local\\mise\\shims\\node.exe\r\n", stderr: "" };
        }
        if (cmd === "pnpm" && args[0] === "--version") return { exitCode: 0, stdout: "9.15.0\n", stderr: "" };
        if (cmd === "where" && args[0] === "pnpm") {
          return { exitCode: 0, stdout: "C:\\Users\\alice\\AppData\\Local\\mise\\shims\\pnpm.cmd\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const report = await checkMachine(
      {
        sources: ["team.kit.yaml"],
        packages: { git: { winget: "Git.Git", from: "team.kit.yaml" } },
        runtimes: {
          node: { versions: ["22.11.0"], from: "team.kit.yaml" },
          rust: { versions: ["1.83"], from: "team.kit.yaml" },
        },
        tools: { "npm:pnpm": { version: "9", from: "team.kit.yaml" } },
      },
      sys,
    );

    expect(report.ok).toBe(true);
    // 验证 node -v 是在用户主目录执行的，避免受当前项目 .mise.toml 干扰
    const nodeCall = sys.execCalls.find((c) => c.command === "node");
    expect(nodeCall?.options.cwd).toBe("C:\\Users\\alice");

    const text = formatCheckReport(report);
    expect(text).toBe(
      "环境检查（清单：team.kit.yaml）\n\n✓ 4 项正常：git、node、rust（未检查实际版本）、pnpm",
    );
  });

  test("被 nvm 抢先时指出实际版本、来源与 PATH 修复提示", async () => {
    const sys = createFakeSys({
      platform: "windows",
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "mise" && args[0] === "ls") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              node: [{ version: "22.11.0", installed: true, active: false }],
            }),
            stderr: "",
          };
        }
        if (cmd === "node" && args[0] === "-v") return { exitCode: 0, stdout: "v24.22.1\n", stderr: "" };
        if (cmd === "where" && args[0] === "node") {
          return { exitCode: 0, stdout: "C:\\nvm4w\\nodejs\\node.exe\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const report = await checkMachine(
      {
        sources: ["team.kit.yaml"],
        packages: {},
        runtimes: { node: { versions: ["22.11.0"], from: "team.kit.yaml" } },
        tools: {},
      },
      sys,
    );

    expect(report.ok).toBe(false);
    expect(report.runtimes[0]?.origin?.kind).toBe("nvm");
    expect(report.runtimes[0]?.miseHasDefault).toBe(true);

    const text = formatCheckReport(report);
    expect(text).toContain("✗ 1 项和清单不一致");
    expect(text).toContain("  node   要求 22.11.0，实际 24.22.1（nvm 装的）");
    expect(text).toContain("  1. PATH 里 nvm 排在 kitport 前面，影响 node。");
    expect(text).toContain("把 C:\\nvm4w\\nodejs 移到 PATH 后面，或卸载 nvm，然后打开新终端。");
    // kitport 里已经有 22.11.0，不需要再补装
    expect(text).not.toContain("补装");
  });

  test("命令不存在、多版本缺失次要版本时报告失败", async () => {
    const sys = createFakeSys({
      platform: "windows",
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "mise" && args[0] === "ls") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              java: [{ version: "zulu-21.0.13.0.3", installed: true, active: true }],
            }),
            stderr: "",
          };
        }
        if (cmd === "java" && args[0] === "-version") {
          return {
            exitCode: 0,
            stdout: "",
            stderr: 'openjdk version "21.0.13.0.3"\nOpenJDK Runtime Environment Zulu21.54+109-CA\n',
          };
        }
        if (cmd === "where" && args[0] === "java") {
          return { exitCode: 0, stdout: "C:\\Users\\test\\AppData\\Local\\mise\\shims\\java.exe\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const report = await checkMachine(
      {
        sources: ["team.kit.yaml"],
        packages: {},
        runtimes: {
          java: { versions: ["zulu-21", "zulu-17"], from: "team.kit.yaml" },
          go: { versions: ["1.23"], from: "team.kit.yaml" },
        },
        tools: { "npm:@salesforce/cli": { version: "2", from: "team.kit.yaml" } },
      },
      sys,
    );

    expect(report.ok).toBe(false);
    const text = formatCheckReport(report);
    expect(text).toContain("✗ 3 项和清单不一致");
    expect(text).toContain("  java   缺少 zulu-17（zulu-21 正常）");
    expect(text).toContain("  go     未安装（要求 1.23）");
    expect(text).toContain("  sf     未安装（要求 2）");
    // 三项合成一步
    expect(text).toContain("  1. 运行 kp apply <清单> 补装 java zulu-17、go 1.23、sf 2。");
    expect(text).not.toContain("  2. ");
  });

  test("版本一致但不是 mise 管理的：显示 ⚠，不影响 ok", async () => {
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd, args) => {
        if (cmd === "mise") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (cmd === "python") return { exitCode: 0, stdout: "Python 3.12.10\r\n", stderr: "" };
        if (cmd === "where" && args[0] === "python") {
          return { exitCode: 0, stdout: "C:\\Users\\test\\AppData\\Local\\Programs\\Python\\Python312\\python.exe\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    const report = await checkMachine(
      { sources: ["t.yaml"], packages: {}, runtimes: { python: { versions: ["3.12"], from: "t.yaml" } }, tools: {} },
      sys,
      { ...EMPTY_STATE, miseInstalled: true },
    );
    expect(report.ok).toBe(true);
    expect(report.runtimes[0]?.warning).toContain("不是 kitport 装的");
    const text = formatCheckReport(report);
    expect(text).toBe(
      [
        "环境检查（清单：t.yaml）",
        "",
        "⚠ 1 项版本正确，但不是 kitport 装的",
        "",
        "  python   3.12.10（单独安装）",
        "",
        "  现在可以正常使用。但团队以后升级版本时，它不会跟着更新。",
        "  想交给 kitport 管理：卸载单独安装的那一份，再运行 kp apply <清单>。",
      ].join("\n"),
    );
  });

  test("Java 清单写 mise 记录的 Zulu 版本号也能匹配", async () => {
    // 本机实测：mise ls 记录 zulu-21.54.201.0，java -version 显示 OpenJDK 版本 21.0.13.1
    const javaOut = `openjdk version "21.0.13.1" 2026-11-17 LTS\nOpenJDK Runtime Environment Zulu21.54+201-CA (build 21.0.13.1+2-LTS)\nOpenJDK 64-Bit Server VM Zulu21.54+201-CA (build 21.0.13.1+2-LTS, mixed mode, sharing)\n`;
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd, args) => {
        if (cmd === "java") return { exitCode: 0, stdout: "", stderr: javaOut };
        if (cmd === "where" && args[0] === "java") {
          return { exitCode: 0, stdout: "C:\\Users\\test\\AppData\\Local\\mise\\installs\\java\\zulu-21.54.201.0\\bin\\java.exe\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    for (const wanted of ["zulu-21.54.201.0", "zulu-21", "21"]) {
      const report = await checkMachine(
        { sources: ["t.yaml"], packages: {}, runtimes: { java: { versions: [wanted], from: "t.yaml" } }, tools: {} },
        sys,
        { ...EMPTY_STATE, miseInstalled: true, miseTools: { java: [{ version: "zulu-21.54.201.0", installed: true, active: true }] } },
      );
      expect({ wanted, ok: report.ok }).toEqual({ wanted, ok: true });
      expect(report.runtimes[0]?.warning).toBeUndefined();
    }
    const wrong = await checkMachine(
      { sources: ["t.yaml"], packages: {}, runtimes: { java: { versions: ["zulu-21.50.19"], from: "t.yaml" } }, tools: {} },
      sys,
      EMPTY_STATE,
    );
    expect(wrong.ok).toBe(false);
  });

  test("命令超时时说明超时，不误报为找不到命令", async () => {
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd, args) => {
        if (cmd === "sf") return { exitCode: -1, stdout: "", stderr: "", timedOut: true };
        if (cmd === "where" && args[0] === "sf") {
          return { exitCode: 0, stdout: "C:\\Users\\test\\AppData\\Local\\mise\\shims\\sf.cmd\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    const report = await checkMachine(
      { sources: ["t.yaml"], packages: {}, runtimes: {}, tools: { "npm:@salesforce/cli": { version: "2", from: "t.yaml" } } },
      sys,
      EMPTY_STATE,
    );
    expect(report.ok).toBe(false);
    const text = formatCheckReport(report);
    expect(text).toContain("  sf   检查超时（运行 sf --version 超过 15 秒没有结果）");
    expect(text).toContain("  1. 检查 sf 时超时（第一次运行有些工具比较慢），请稍后重新运行 kp check <清单>。");
    expect(text).not.toContain("未找到命令");
    expect(sys.execCalls.find((c) => c.command === "sf")?.options.timeoutMs).toBe(15000);
  });
});

describe("formatCheckReport 分组与合并修复步骤", () => {
  test("同一管理器引起的 ✗ 和 ⚠ 合成一步；单独安装、找不到命令各成一步；界面不出现 mise", async () => {
    const out: Record<string, [string, string]> = {
      node: ["v24.22.1\n", "C:\\nvm4w\\nodejs\\node.exe"],
      sf: ["@salesforce/cli/2.160.6 win32-x64 node-v24.22.1\n", "C:\\nvm4w\\nodejs\\sf.cmd"],
      python: ["Python 3.11.9\n", "C:\\Python311\\python.exe"],
    };
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd, args) => {
        if (cmd === "where" && out[args[0]!]) return { exitCode: 0, stdout: `${out[args[0]!]![1]}\r\n`, stderr: "" };
        if (out[cmd]) return { exitCode: 0, stdout: out[cmd]![0], stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    const report = await checkMachine(
      {
        sources: ["team.kit.yaml"],
        packages: { zed: { winget: "ZedIndustries.Zed", from: "team.kit.yaml" } },
        runtimes: {
          node: { versions: ["22.11.0"], from: "team.kit.yaml" },
          python: { versions: ["3.12"], from: "team.kit.yaml" },
          go: { versions: ["1.23"], from: "team.kit.yaml" },
        },
        tools: { "npm:@salesforce/cli": { version: "2", from: "team.kit.yaml" } },
      },
      sys,
      {
        ...EMPTY_STATE,
        miseInstalled: true,
        miseTools: {
          node: [{ version: "22.11.0", installed: true, active: true }],
          python: [{ version: "3.12.7", installed: true, active: true }],
          go: [{ version: "1.23.4", installed: true, active: true }],
        },
      },
    );
    const text = formatCheckReport(report, { manifestRef: "team.kit.yaml" });
    expect(text).toBe(
      [
        "环境检查（清单：team.kit.yaml）",
        "",
        "✗ 4 项和清单不一致",
        "",
        "  zed      未安装",
        "  node     要求 22.11.0，实际 24.22.1（nvm 装的）",
        "  python   要求 3.12，实际 3.11.9（单独安装）",
        "  go       当前终端找不到",
        "",
        "  怎么修：",
        "  1. PATH 里 nvm 排在 kitport 前面，影响 node、sf。",
        "     把 C:\\nvm4w\\nodejs 移到 PATH 后面，或卸载 nvm，然后打开新终端。",
        "  2. python 用的是单独安装的 C:\\Python311\\python.exe。",
        "     把 C:\\Python311 移到 PATH 后面，或卸载它，然后打开新终端。",
        "  3. kitport 已装好 go，但当前终端找不到。请打开新终端再试；还不行就运行 kp apply team.kit.yaml。",
        "  4. 运行 kp apply team.kit.yaml 补装 zed。",
        "",
        "⚠ 1 项版本正确，但不是 kitport 装的",
        "",
        "  sf   2.160.6（nvm 装的，上面第 1 步会一起解决）",
        "",
        "  现在可以正常使用。但团队以后升级版本时，它不会跟着更新。",
        "  想交给 kitport 管理：卸载单独安装的那一份，再运行 kp apply team.kit.yaml。",
      ].join("\n"),
    );
    expect(text.toLowerCase()).not.toContain("mise");
  });

  test("kitport 已装好但没设为默认版本（没有全局配置）：提示 kp apply 设为默认，不说「打开新终端」", async () => {
    const out: Record<string, [string, string]> = {
      node: ["v24.22.1\n", "C:\\nvm4w\\nodejs\\node.exe"],
    };
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd, args) => {
        if (cmd === "where" && out[args[0]!]) return { exitCode: 0, stdout: `${out[args[0]!]![1]}\r\n`, stderr: "" };
        if (out[cmd]) return { exitCode: 0, stdout: out[cmd]![0], stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    const report = await checkMachine(
      {
        sources: ["team.kit.yaml"],
        packages: {},
        runtimes: {
          node: { versions: ["22.11.0"], from: "team.kit.yaml" },
          go: { versions: ["1.23"], from: "team.kit.yaml" },
        },
        tools: {},
      },
      sys,
      {
        ...EMPTY_STATE,
        miseInstalled: true,
        miseTools: {
          node: [{ version: "22.11.0", installed: true, active: false }],
          go: [{ version: "1.23.4", installed: true, active: false }],
        },
      },
    );
    const text = formatCheckReport(report, { manifestRef: "team.kit.yaml" });
    expect(text).toContain("  1. PATH 里 nvm 排在 kitport 前面，影响 node。");
    expect(text).toContain("  2. 运行 kp apply team.kit.yaml 把 node 22.11.0、go 1.23 设为默认版本（kitport 已装好，但还没设为默认）。");
    expect(text).not.toContain("当前终端找不到。请打开新终端");
  });

  test("kitport 已装清单版本但当前生效的是 kitport 的另一个版本时，提示运行 kp apply 切换", async () => {
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd, args) => {
        if (cmd === "node" && args[0] === "-v") return { exitCode: 0, stdout: "v20.10.0\n", stderr: "" };
        if (cmd === "where" && args[0] === "node") {
          return { exitCode: 0, stdout: "C:\\Users\\test\\AppData\\Local\\mise\\shims\\node.exe\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    const report = await checkMachine(
      { sources: ["team.kit.yaml"], packages: {}, runtimes: { node: { versions: ["22.11.0"], from: "team.kit.yaml" } }, tools: {} },
      sys,
      {
        ...EMPTY_STATE,
        miseInstalled: true,
        miseTools: {
          node: [
            { version: "22.11.0", installed: true, active: false },
            { version: "20.10.0", installed: true, active: true },
          ],
        },
      },
    );
    expect(report.ok).toBe(false);
    const text = formatCheckReport(report, { manifestRef: "team.kit.yaml" });
    expect(text).toContain("  node   要求 22.11.0，实际 20.10.0（kitport 装的）");
    expect(text).toContain("  1. 运行 kp apply team.kit.yaml 切换默认版本到 node 22.11.0。");
  });
});

const EMPTY_STATE = {
  platform: "windows" as const,
  wingetAvailable: true,
  wingetIds: new Set<string>(),
  brewAvailable: false,
  brewFormulas: new Set<string>(),
  brewCasks: new Set<string>(),
  miseInstalled: false,
  miseTools: {},
  warnings: [],
};

describe("parseZuluBuildVersion / actualVersionMatches 末尾 .0", () => {
  test("从 java -version 输出解析 Zulu 版本号", () => {
    expect(parseZuluBuildVersion("OpenJDK Runtime Environment Zulu21.54+201-CA (build 21.0.13.1+2-LTS)")).toBe("zulu-21.54.201");
    expect(parseZuluBuildVersion('openjdk version "21.0.2"')).toBeUndefined();
  });
  test("末尾的 .0 不影响比较", () => {
    expect(actualVersionMatches("zulu-21.54.201.0", "zulu-21.54.201")).toBe(true);
    expect(actualVersionMatches("22.11.0", "22.11")).toBe(true);
    expect(actualVersionMatches("22.11.0", "22.1")).toBe(false);
    expect(actualVersionMatches("zulu-21.54.201.0", "zulu-21.54.20")).toBe(false);
  });
});

describe("判定不误报", () => {
  const SHIMS = "C:\\Users\\test\\AppData\\Local\\mise\\shims";
  const checkOne = (
    item: { runtimes?: Record<string, string[]>; tools?: Record<string, string> },
    miseTools: Record<string, { version: string; installed: boolean; active: boolean }[]>,
    run: (cmd: string) => { exitCode: number; stdout: string; stderr: string } | undefined,
  ) => {
    const sys = createFakeSys({
      platform: "windows",
      commands: (cmd, args) => {
        if (cmd === "where") return { exitCode: 0, stdout: `${SHIMS}\\${args[0]}.exe\r\n`, stderr: "" };
        return run(cmd) ?? { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    return checkMachine(
      {
        sources: ["t.yaml"],
        packages: {},
        runtimes: Object.fromEntries(Object.entries(item.runtimes ?? {}).map(([k, versions]) => [k, { versions, from: "t.yaml" }])),
        tools: Object.fromEntries(Object.entries(item.tools ?? {}).map(([k, version]) => [k, { version, from: "t.yaml" }])),
      },
      sys,
      { ...EMPTY_STATE, miseInstalled: true, miseTools },
    );
  };

  test("mise 没设默认版本时的报错里带着版本号，不能当成实际版本", async () => {
    // mise 2026.12.10 实测输出
    const miseError = (bin: string, spec: string) => ({
      exitCode: 1,
      stdout: "",
      stderr: `mise ERROR No version is set for shim: ${bin}. Run \`mise use -g ${spec}\` to set a default, or \`mise x ${spec} -- ${bin}\` to run it once.\nmise ERROR Version: 2026.12.10 windows-x64 (2026-12-16)\n`,
    });
    const report = await checkOne(
      { runtimes: { node: ["22.11.0"] }, tools: { "npm:@salesforce/cli": "2" } },
      {
        node: [{ version: "22.11.0", installed: true, active: false }],
        "npm:@salesforce/cli": [{ version: "2.162.7", installed: true, active: false }],
      },
      (cmd) => (cmd === "node" ? miseError("node", "node@22.11.0") : miseError("sf", "npm:@salesforce/cli@2.162.7")),
    );
    expect(report.ok).toBe(false);
    const text = formatCheckReport(report);
    expect(text).toContain("  node   已装好 22.11.0，但没设为默认版本");
    expect(text).toContain("  1. 运行 kp apply <清单> 把 node 22.11.0、sf 2 设为默认版本");
    expect(text).not.toContain("打开新终端");
  });

  test("不认识的运行环境和工具：没设为默认、缺并存版本都算不一致（与 kp apply 的计划相同）", async () => {
    const report = await checkOne(
      { runtimes: { rust: ["1.83"], ruby: ["3.3", "3.2"] }, tools: { "npm:prettier": "3" } },
      {
        rust: [{ version: "1.83.0", installed: true, active: false }],
        ruby: [{ version: "3.3.6", installed: true, active: true }],
        "npm:prettier": [{ version: "3.4.2", installed: true, active: false }],
      },
      () => undefined,
    );
    expect([...report.runtimes, ...report.tools].map((i) => [i.name, i.failure])).toEqual([
      ["rust", "not-default"],
      ["ruby", "missing-extra"],
      ["npm:prettier", "not-default"],
    ]);
    expect(formatCheckReport(report)).toContain("补装 ruby 3.2。");
  });

  test("Java：mise 支持的各发行版写法、Java 8、完整版本号都能匹配；发行版不同仍判为不一致", async () => {
    const out = (version: string, runtime: string) => ({ exitCode: 0, stdout: "", stderr: `openjdk version "${version}"\n${runtime}\n` });
    const cases: [wanted: string, installed: string, ReturnType<typeof out>, ok: boolean][] = [
      ["zulu-8", "zulu-8.82.0.21", out("1.8.0_432", "OpenJDK Runtime Environment (Zulu 8.82.0.21-CA-win64) (build 1.8.0_432-b06)"), true],
      ["zulu-8.82.0.21", "zulu-8.82.0.21", out("1.8.0_432", "OpenJDK Runtime Environment (Zulu 8.82.0.21-CA-win64) (build 1.8.0_432-b06)"), true],
      ["temurin-21.0.5+11.0.LTS", "temurin-21.0.5+11.0.LTS", out("21.0.5", "OpenJDK Runtime Environment Temurin-21.0.5+11 (build 21.0.5+11-LTS)"), true],
      ["temurin-21.0.5", "temurin-21.0.5+11.0.LTS", out("21.0.5", "OpenJDK Runtime Environment Temurin-21.0.5+11 (build 21.0.5+11-LTS)"), true],
      ["corretto-21.0.5.11.1", "corretto-21.0.5.11.1", out("21.0.5", "OpenJDK Runtime Environment Corretto-21.0.5.11.1 (build 21.0.5+11-LTS)"), true],
      ["graalvm-community-21", "graalvm-community-21.0.2", out("21.0.2", "OpenJDK Runtime Environment GraalVM CE 21.0.2+13.1 (build 21.0.2+13-jvmci)"), true],
      ["oracle-graalvm-21", "oracle-graalvm-21.0.2", out("21.0.2", "Java(TM) SE Runtime Environment Oracle GraalVM 21.0.2+13.1"), true],
      ["liberica-21", "liberica-21.0.5+11", out("21.0.5", "OpenJDK Runtime Environment (build 21.0.5+11-LTS)"), true],
      ["21", "graalvm-community-21.0.2", out("21.0.2", "OpenJDK Runtime Environment GraalVM CE 21.0.2+13.1"), true],
      ["liberica-21", "liberica-21.0.5+11", out("17.0.9", "OpenJDK Runtime Environment (build 17.0.9+9)"), false],
      ["temurin-21", "temurin-21.0.5+11.0.LTS", out("21.0.13", "OpenJDK Runtime Environment Zulu21.54+109-CA"), false],
    ];
    for (const [wanted, installed, java, ok] of cases) {
      const report = await checkOne({ runtimes: { java: [wanted] } }, { java: [{ version: installed, installed: true, active: true }] }, () => java);
      expect({ wanted, actual: java.stderr, ok: report.ok }).toEqual({ wanted, actual: java.stderr, ok });
    }
  });
});
