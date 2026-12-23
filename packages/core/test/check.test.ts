import { describe, expect, test } from "bun:test";
import {
  actualVersionMatches,
  checkMachine,
  classifyExecutableOrigin,
  checkDetails,
  createFakeSys,
  formatCheckReport,
  formatShadowedVersions,
  isConfirmed,
  onlySelected,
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
      "清单：team.kit.yaml\n✓ 软件和开发环境都和清单一致（4 项）",
    );
  });

  test("node 由 nvm 管理、版本不同：只提醒，不算不一致，不建议卸载或调整 PATH", async () => {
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

    expect(report.ok).toBe(true);
    expect(report.runtimes[0]?.origin?.kind).toBe("nvm");
    expect(report.runtimes[0]?.miseHasDefault).toBe(true);

    const text = formatCheckReport(report);
    expect(text).toBe(
      [
        "清单：team.kit.yaml",
        "⚠ node 正在用 nvm 的 24.22.1，清单的 22.11.0 没有生效",
      ].join("\n"),
    );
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
    expect(text).toContain("• java：缺少 zulu-17");
    expect(text).toContain("• go：未安装（要求 1.23）");
    expect(text).toContain("• sf：未安装（要求 2）");
    // 三项合成一步
    expect(text).toEndWith("怎么修：运行 kp apply");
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
        "清单：t.yaml",
        "⚠ python 3.12.10 版本正确，但不是 kitport 装的",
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
    expect(text).toContain("• sf：运行没有反应（C:\\Users\\test");
    expect(text).toContain("怎么修：在终端里运行 sf --version");
    expect(text).not.toContain("未找到命令");
    expect(sys.execCalls.find((c) => c.command === "sf")?.options.timeoutMs).toBe(15000);
  });
});

describe("formatCheckReport 分组与合并修复步骤", () => {
  test("nvm 管理的只提醒；单独安装、找不到命令各成一步；界面不出现 mise", async () => {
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
    const text = formatCheckReport(report);
    expect(text).toBe(
      [
        "清单：team.kit.yaml",
        "✗ 3 项和清单不一致",
        "• zed：未安装",
        "• python：要求 3.12，现在用的是 3.11.9（C:\\Python311\\python.exe）",
        "• go：已装好，但当前终端找不到",
        "怎么修：",
        "1. 运行 kp apply，处理 zed",
        "2. python：卸载原来那份，或把 C:\\Python311 移到 PATH 的最后",
        "3. 打开新终端再试 go；还不行就运行 kp apply",
        "⚠ node 正在用 nvm 的 24.22.1，清单的 22.11.0 没有生效",
        "✓ 其余 1 项正常",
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
    const text = formatCheckReport(report);
    expect(text).toContain("• go：已装好 1.23，但没设为默认版本\n怎么修：运行 kp apply\n");
    expect(text).not.toContain("打开新终端");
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
    const text = formatCheckReport(report);
    expect(text).toContain("• node：要求 22.11.0，现在用的是 20.10.0（kitport 装的）");
    expect(text).toContain("怎么修：运行 kp apply");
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
    expect(text).toContain("• node：已装好 22.11.0，但没设为默认版本");
    expect(text).toContain("怎么修：运行 kp apply");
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
    expect(formatCheckReport(report)).toContain("• ruby：缺少 3.2\n");
    expect(formatCheckReport(report)).toEndWith("怎么修：运行 kp apply");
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

// 真机反馈（2026-12-22）
describe("运行不到真正的程序", () => {
  const STUB = "C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe";
  const python = (installed: boolean) =>
    checkMachine(
      { sources: ["t.yaml"], packages: {}, runtimes: { python: { versions: ["3.12"], from: "t.yaml" } }, tools: {} },
      createFakeSys({
        platform: "windows",
        // 实测 Windows 11 占位程序的输出和退出码
        commands: { "python --version": { exitCode: 49, stderr: "Python " }, "where python": { stdout: `${STUB}\r\n` } },
      }),
      { ...EMPTY_STATE, miseInstalled: true, miseTools: installed ? { python: [{ version: "3.12.16", installed: true, active: true }] } : {} },
    );

  test("被 Windows 自带的假 python 挡住：说明怎么关掉，不说「打开新终端再试」；装完时也提醒", async () => {
    const report = await python(true);
    const text = formatCheckReport(report);
    expect(text).toContain("已装好，但被 Windows 自带的假 python 挡住了");
    expect(text).toContain("关闭 python.exe、python3.exe");
    expect(text).not.toContain("当前终端找不到");
    expect(formatShadowedVersions(report)).toContain("应用执行别名");
  });

  test("python 还没装：先安装，再关掉占位程序", async () => {
    const text = formatCheckReport(await python(false));
    expect(text).toContain("1. 运行 kp apply，处理 python\n2. 按 Win 键搜索「应用执行别名」，关闭 python.exe、python3.exe");
  });

  test("超时后再试一次；仍超时时写出实际运行的文件", async () => {
    const check = async (alwaysSlow: boolean) => {
      let calls = 0;
      const report = await checkMachine(
        { sources: ["t.yaml"], packages: {}, runtimes: {}, tools: { "npm:pnpm": { version: "9", from: "t.yaml" } } },
        createFakeSys({
          platform: "windows",
          commands: (cmd) => {
            if (cmd === "where") return { exitCode: 0, stdout: "C:\\x\\pnpm.cmd\r\n", stderr: "" };
            calls++;
            return alwaysSlow || calls === 1 ? { exitCode: -1, stdout: "", stderr: "", timedOut: true } : { exitCode: 0, stdout: "9.15.9\n", stderr: "" };
          },
        }),
        { ...EMPTY_STATE, miseInstalled: true, miseTools: { "npm:pnpm": [{ version: "9.15.9", installed: true, active: true }] } },
      );
      return { report, calls };
    };
    expect((await check(false)).report.ok).toBe(true);
    const slow = await check(true);
    expect(slow.calls).toBe(2);
    expect(formatCheckReport(slow.report)).toContain("• pnpm：运行没有反应（C:\\x\\pnpm.cmd）");
  });
});

test("几项都是当前终端找不到时，合成一条处理步骤", async () => {
  const sys = createFakeSys({ platform: "windows", commands: () => ({ exitCode: -1, stdout: "", stderr: "", notFound: true }) });
  const from = "team.kit.yaml";
  const report = await checkMachine(
    { sources: [from], packages: {}, tools: {}, runtimes: { node: { versions: ["22.11.0"], from }, go: { versions: ["1.23"], from } } },
    sys,
    {
      ...EMPTY_STATE,
      miseInstalled: true,
      miseTools: { node: [{ version: "22.11.0", installed: true, active: true }], go: [{ version: "1.23.4", installed: true, active: true }] },
    },
  );
  expect(formatCheckReport(report)).toContain("怎么修：打开新终端再试 node、go；还不行就运行 kp apply");
});

describe("PATH 修复建议", () => {
  const SYSTEM = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\\Path";
  const USER = "HKCU\\Environment\\Path";
  const DIR = "C:\\Program Files\\nodejs";
  const run = (registry: Record<string, string>, active = true) =>
    checkMachine(
      { sources: ["t.yaml"], packages: {}, runtimes: { node: { versions: ["22.11.0"], from: "t.yaml" } }, tools: {} },
      createFakeSys({
        platform: "windows",
        env: { NODE_DIR: DIR },
        registry,
        commands: { "node -v": { stdout: "v24.22.1\n" }, "where node": { stdout: `${DIR}\\node.exe\r\n` } },
      }),
      { ...EMPTY_STATE, miseInstalled: true, miseTools: { node: [{ version: "22.11.0", installed: true, active }] } },
    );

  test("在系统 PATH 里：说明要改系统 PATH；两边都有时两边都要改", async () => {
    const system = formatCheckReport(await run({ [SYSTEM]: `C:\\Windows;${DIR}\\` }));
    expect(system).toContain("现在用的是 24.22.1（C:\\Program Files\\nodejs\\node.exe）");
    expect(system).toContain("怎么修：node：卸载原来那份，或从系统 PATH 里删掉 C:\\Program Files\\nodejs（需要管理员权限）");
    const both = formatCheckReport(await run({ [SYSTEM]: "%NODE_DIR%", [USER]: DIR }));
    expect(both).toContain("（需要管理员权限），再在用户 PATH 里把它移到最后");
  });

  test("只在用户 PATH 里：移到最后即可，不要求管理员权限", async () => {
    const text = formatCheckReport(await run({ [SYSTEM]: "C:\\Windows", [USER]: `${DIR};C:\\x` }));
    expect(text).toContain("把 C:\\Program Files\\nodejs 移到用户 PATH 的最后");
    expect(text).not.toContain("管理员");
  });

  test("formatShadowedVersions：只报 kp apply 解决不了的；还没设为默认时不报", async () => {
    const text = formatShadowedVersions(await run({ [SYSTEM]: DIR }))!;
    // 怎么处理放在 kp check 里
    expect(text).toBe("⚠ node 正在用本机原来的 24.22.1，清单的 22.11.0 没有生效\n想用清单的 node，运行 kp check 查看处理方法。");
    // 已经说明了没有生效，其他都确认过，不用再让用户运行 kp check 确认
    expect(isConfirmed(await run({ [SYSTEM]: DIR }))).toBe(true);
    expect(isConfirmed(await run({ [SYSTEM]: DIR }, false))).toBe(false);
    expect(formatShadowedVersions(await run({ [SYSTEM]: DIR }, false))).toBeUndefined();
  });

  test("fnm、Volta、pyenv 也只告知情况，如实写明清单的版本还没有装", async () => {
    const cases = [
      ["macos", "node", "v24.0.0", "/Users/a/.nvm/versions/node/v24.0.0/bin/node"],
      ["macos", "node", "v24.0.0", "/Users/a/.fnm/aliases/default/bin/node"],
      ["macos", "node", "v24.0.0", "/Users/a/.volta/bin/node"],
      ["macos", "python", "Python 3.11.9", "/Users/a/.pyenv/shims/python"],
      ["macos", "sf", "@salesforce/cli/2.1.0", "/Users/a/.nvm/versions/node/v24.0.0/bin/sf"],
    ] as const;
    for (const [platform, cmd, version, path] of cases) {
      const tool = cmd === "sf";
      const report = await checkMachine(
        {
          sources: ["t.yaml"],
          packages: {},
          runtimes: tool ? {} : { [cmd]: { versions: ["22"], from: "t.yaml" } },
          tools: tool ? { "npm:@salesforce/cli": { version: "22", from: "t.yaml" } } : {},
        },
        createFakeSys({
          platform,
          commands: (c) => ({ exitCode: 0, stdout: c === "which" ? `${path}\n` : `${version}\n`, stderr: "" }),
        }),
        { ...EMPTY_STATE, platform },
      );
      expect(report.ok).toBe(true);
      // 这里没有装过清单的版本，要如实说明
      expect(formatCheckReport(report)).toContain("清单的 22 还没有装");
    }
  });
});

test("已经用 npm 全局装好同样版本的工具算正常，版本不对仍算没装", async () => {
  const sys = createFakeSys({
    commands: { "npm config get prefix": { stdout: "C:\\n\r\n" }, "mise ls --json": { stdout: "{}" } },
    files: { "C:\\n\\node_modules\\foo\\package.json": JSON.stringify({ name: "foo", version: "2.1.0" }) },
  });
  const check = async (version: string) =>
    (await checkMachine({ sources: ["a"], packages: {}, runtimes: {}, tools: { "npm:foo": { version, from: "a" } } }, sys)).ok;
  expect(await check("2")).toBe(true);
  expect(await check("3")).toBe(false);
});

describe("onlySelected：用 kp sync 选过要装什么", () => {
  const setup = async (nodeDir = "C:\\Program Files\\nodejs") => {
    const sys = createFakeSys({
      platform: "windows",
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [{ PackageIdentifier: "Git.Git" }] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "mise" && args[0] === "ls") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (cmd === "node") return { exitCode: 0, stdout: "v24.1.0\n", stderr: "" };
        if (cmd === "where" && args[0] === "node") return { exitCode: 0, stdout: `${nodeDir}\\node.exe\r\n`, stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    const from = "team.kit.yaml";
    return checkMachine(
      {
        sources: [from],
        packages: { git: { winget: "Git.Git", from }, jq: { winget: "jqlang.jq", from }, zed: { winget: "ZedIndustries.Zed", from } },
        runtimes: { node: { versions: ["22"], from }, go: { versions: ["1.23"], from } },
        tools: {},
      } as Parameters<typeof checkMachine>[0],
      sys,
    );
  };

  test("没装的都是没有选：不算不一致，也不建议安装；自己装的其他版本也一样", async () => {
    const report = onlySelected(await setup(), []);
    expect(report.ok).toBe(true);
    expect(formatCheckReport(report)).toBe("清单：team.kit.yaml\n本机没有选：jq、zed、node、go\n✓ 其余 1 项正常");
    expect(checkDetails(report)).toMatchObject({ rows: [], fixes: [], unselectedText: "本机没有选：jq、zed、node、go", okText: "其余 1 项正常" });
  });

  test("上次没装成功的照常算，用 kp sync 处理", async () => {
    const report = onlySelected(await setup(), ["packages:jq", "runtimes:go", "tools:node"]);
    expect(report.ok).toBe(false);
    const text = formatCheckReport(report);
    expect(text).toContain("✗ 2 项和清单不一致\n• jq：未安装\n• go：未安装（要求 1.23）\n怎么修：运行 kp sync\n本机没有选：zed、node\n");
    expect(checkDetails(report).fixes).toEqual(["运行 kp sync 安装"]);
  });

  test("装过但版本旧了：仍然不一致", async () => {
    const report = onlySelected(await setup("C:\\Users\\test\\AppData\\Local\\mise\\shims"), []);
    expect(report.ok).toBe(false);
    expect(formatCheckReport(report)).toContain("• node：要求 22，现在用的是 24.1.0");
  });

  test("只有设置也一样时才说都一致", async () => {
    const report = { ...onlySelected(await setup(), []), unselected: [] };
    expect(checkDetails(report, "same").okText).toBe("软件、开发环境和设置都和清单一致");
    for (const state of ["differ", undefined] as const) expect(checkDetails(report, state).okText).toBe("软件和开发环境都和清单一致（1 项）");
  });
});
