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
    expect(text).toContain("✓ git  已安装");
    expect(text).toContain("✓ node 22.11.0  实际 22.11.0");
    expect(text).toContain("✓ rust 1.83  mise 已安装（未检查实际版本）");
    expect(text).toContain("✓ npm:pnpm@9  实际 9.15.0");
    expect(text).toContain("✓ 全部一致");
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
    expect(text).toContain("✗ node 22.11.0  实际版本为 24.22.1，来自 nvm（清单要求 22.11.0）");
    expect(text).toContain("mise 已安装 node 22.11.0，但 PATH 中 nvm");
    expect(text).toContain("✗ 发现 1 项不一致");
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
    expect(text).toContain("缺少并存版本：zulu-17");
    expect(text).toContain("未找到命令 go");
    expect(text).toContain("未找到命令 sf");
    expect(text).toContain("✗ 发现 3 项不一致");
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
    expect(report.runtimes[0]?.warning).toContain("不是 mise 管理的");
    const text = formatCheckReport(report);
    expect(text).toContain("⚠ python 3.12  实际 3.12.10");
    expect(text).toContain("注意：版本一致，但来自 C:\\Users\\test\\AppData\\Local\\Programs\\Python\\Python312\\python.exe，不是 mise 管理的，换电脑时不会同步。");
    expect(text).toContain("⚠ 全部一致（1 项通过，其中 1 项不是 mise 管理的）。");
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
    expect(text).toContain("运行 sf --version 超过 15 秒没有结果");
    expect(text).toContain("请稍后重新运行 kp check");
    expect(text).not.toContain("未找到命令");
    expect(sys.execCalls.find((c) => c.command === "sf")?.options.timeoutMs).toBe(15000);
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
