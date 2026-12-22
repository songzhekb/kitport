import { describe, expect, test } from "bun:test";
import { createFakeSys, type FakeSysOptions } from "../src/fake-sys.ts";
import { parseManifest } from "../src/manifest.ts";
import { detectJavaVendor, scanRuntimes } from "../src/scan-runtimes.ts";

const JAVA = "java -XshowSettings:properties -version";
const MISE_SHIMS = "C:\\Users\\test\\AppData\\Local\\mise\\shims";

/** 模拟 `java -XshowSettings:properties -version`（写在 stderr） */
function javaOutput(o: { vendor: string; version: string; build?: string; vm?: string; first?: string; path?: string }): string {
  return [
    "Property settings:",
    "    java.library.path = C:\\Windows",
    `        ${o.path ?? "C:\\Tools"}`,
    "    java.specification.vendor = Oracle Corporation",
    `    java.vendor = ${o.vendor}`,
    "    java.vendor.url = https://example.com/",
    ...(o.build ? [`    java.vendor.version = ${o.build}`] : []),
    `    java.vm.name = ${o.vm ?? "OpenJDK 64-Bit Server VM"}`,
    "",
    `${o.first ?? "openjdk"} version "${o.version}" 2026-10-24`,
    "OpenJDK Runtime Environment (build 1)",
  ].join("\r\n");
}

const zulu21 = javaOutput({ vendor: "Azul Systems, Inc.", version: "21.0.5", build: "Zulu21.38+21-CA" });
const pkg = (name: string, version: string, extra = {}) => JSON.stringify({ name, version, ...extra });
const scan = (options: FakeSysOptions) => scanRuntimes(createFakeSys(options));

describe("scanRuntimes：运行环境", () => {
  test("记录当前在用的版本和来源，结果能直接写进清单", async () => {
    const sys = createFakeSys({
      commands: {
        "node -v": { stdout: "v22.11.0\r\n" },
        "where node": { stdout: "C:\\nvm4w\\nodejs\\node.exe\r\n" },
        [JAVA]: { stderr: zulu21 },
        "where java": { stdout: "C:\\Program Files\\Zulu\\zulu-21\\bin\\java.exe\r\n" },
        "python --version": { stdout: "Python 3.12.10\r\n" },
        "where python": { stdout: "C:\\Python312\\python.exe\r\n" },
        "go version": { stdout: "go version go1.23.4 windows/amd64\r\n" },
        "where go": { stdout: "C:\\Program Files\\Go\\bin\\go.exe\r\n" },
      },
    });
    const result = await scanRuntimes(sys);
    expect(result).toEqual({
      runtimes: [
        { name: "node", version: "22.11.0", origin: "nvm", label: "Node 22.11.0" },
        { name: "java", version: "zulu-21", origin: undefined, label: "Java Zulu 21.0.5" },
        { name: "python", version: "3.12", actual: "3.12.10", origin: undefined, label: "Python 3.12.10" },
        { name: "go", version: "1.23.4", origin: undefined, label: "Go 1.23.4" },
      ],
      tools: [],
      warnings: [],
    });
    expect(sys.execCalls.every((c) => c.options.cwd === sys.homeDir)).toBe(true);

    const yaml = ["schema_version: 1", "runtimes:", ...result.runtimes.map((r) => `  ${r.name}: "${r.version}"`)].join("\n");
    expect(parseManifest(yaml, "kit.yaml").errors).toEqual([]);
  });

  test("都没装时结果为空，没有警告", async () => {
    expect(await scan({})).toEqual({ runtimes: [], tools: [], warnings: [] });
  });

  test("Windows 自带的假 python 不算装了", async () => {
    const result = await scan({
      commands: {
        "python --version": { exitCode: 9009, stderr: "Python was not found; run without arguments to install" },
        "where python": { stdout: "C:\\Users\\test\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe\r\n" },
      },
    });
    expect(result).toEqual({ runtimes: [], tools: [], warnings: [] });
  });

  test("macOS：只有 python3 命令时也能认出", async () => {
    const result = await scan({
      platform: "macos",
      commands: {
        "which python3": { stdout: "/opt/homebrew/bin/python3\n" },
        "python3 --version": { stdout: "Python 3.13.1\n" },
      },
    });
    expect(result.runtimes).toEqual([{ name: "python", version: "3.13", actual: "3.13.1", origin: "Homebrew", label: "Python 3.13.1" }]);
  });

  test("macOS：系统自带的 python3 不算，也不运行它", async () => {
    const sys = createFakeSys({
      platform: "macos",
      commands: { "which python3": { stdout: "/usr/bin/python3\n" }, "python3 --version": { stdout: "Python 3.9.6\n" } },
    });
    expect((await scanRuntimes(sys)).runtimes).toEqual([]);
    expect(sys.execCalls.some((c) => c.command === "python3")).toBe(false);
  });

  test("一项超时、一项出错，不影响其他项", async () => {
    const result = await scan({
      commands: (cmd) => {
        if (cmd === "node") return { exitCode: -1, stdout: "", stderr: "", timedOut: true };
        if (cmd === "go") throw new Error("boom");
        if (cmd === "python") return { exitCode: 0, stdout: "Python 3.12.10", stderr: "" };
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });
    expect(result.runtimes.map((r) => r.name)).toEqual(["python"]);
    expect(result.warnings).toEqual(["Node 没有列入：读取版本超时", "Go 没有列入：扫描失败"]);
  });
});

describe("scanRuntimes：Java 发行版", () => {
  test("按厂商信息识别", () => {
    const id = (o: Parameters<typeof javaOutput>[0]) => detectJavaVendor(javaOutput(o))?.id;
    expect(id({ vendor: "Eclipse Adoptium", version: "21.0.5", build: "Temurin-21.0.5+11" })).toBe("temurin");
    expect(id({ vendor: "Amazon.com Inc.", version: "1.8.0_432" })).toBe("corretto");
    expect(id({ vendor: "BellSoft", version: "21.0.5" })).toBe("liberica");
    expect(id({ vendor: "IBM Corporation", version: "21.0.5", vm: "Eclipse OpenJ9 VM" })).toBe("semeru-openj9");
    expect(id({ vendor: "Oracle Corporation", version: "21.0.5", first: "java" })).toBe("oracle");
    expect(id({ vendor: "Oracle Corporation", version: "21.0.2" })).toBe("openjdk");
    expect(id({ vendor: "Oracle Corporation", version: "21.0.5", first: "java", build: "Oracle GraalVM 21.0.5+9.1" })).toBe("oracle-graalvm");
    // 厂商名相同，但是另外的发行版
    expect(id({ vendor: "Eclipse Adoptium", version: "21.0.5", build: "Mandrel-23.1.5.0-Final" })).toBeUndefined();
  });

  test("认不出发行版时不列入，写进 warnings；不受 PATH 里其他厂商名影响", async () => {
    const stderr = javaOutput({ vendor: "Homebrew", version: "21.0.5", path: "C:\\Program Files\\Zulu\\bin;C:\\Microsoft\\bin" });
    const result = await scan({ commands: { [JAVA]: { stderr } } });
    expect(result.runtimes).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("Java 21.0.5 没有列入：认不出是哪个发行版");
  });

  test("mise 装不了的旧版本不列入", async () => {
    const stderr = javaOutput({ vendor: "Oracle Corporation", version: "1.8.0_202", first: "java" });
    const result = await scan({ commands: { [JAVA]: { stderr } } });
    expect(result.runtimes).toEqual([]);
    expect(result.warnings).toEqual(["Java Oracle 8.0.202 没有列入：kitport 装不了这个发行版的 Java 8"]);
  });

  test("mise 装的以它记录的发行版为准", async () => {
    const java = [
      { version: "temurin-17.0.10+7", installed: true, active: false },
      { version: "zulu-javafx-21.38.21.0", installed: true, active: true },
    ];
    const result = await scan({
      commands: {
        [JAVA]: { stderr: zulu21 },
        "where java": { stdout: `${MISE_SHIMS}\\java.exe\r\n` },
        "mise ls --json": { stdout: JSON.stringify({ java }) },
      },
    });
    expect(result.runtimes).toEqual([{ name: "java", version: "zulu-javafx-21", origin: "mise", label: "Java Zulu 21.0.5" }]);
  });
});

describe("scanRuntimes：命令行工具", () => {
  test("Windows：读全局目录，含 @scope，排除 npm 和 corepack", async () => {
    const root = "C:\\nvm4w\\nodejs\\node_modules";
    const result = await scan({
      commands: { "npm config get prefix": { stdout: "C:\\nvm4w\\nodejs\r\n" } },
      files: {
        [`${root}\\npm\\package.json`]: pkg("npm", "10.9.0"),
        [`${root}\\corepack\\package.json`]: pkg("corepack", "0.29.4"),
        [`${root}\\pnpm\\package.json`]: pkg("pnpm", "9.15.0"),
        [`${root}\\@salesforce\\cli\\package.json`]: pkg("@salesforce/cli", "2.162.7"),
        [`${root}\\.pnpm-abc123\\package.json`]: pkg("pnpm", "9.0.0"),
        [`${root}\\leftover\\README.md`]: "",
        [`${root}\\broken\\package.json`]: "{",
        [`${root}\\my-local\\package.json`]: pkg("my-local", "1.0.0", { private: true }),
      },
    });
    expect(result.tools).toEqual([
      { name: "npm:@salesforce/cli", version: "2.162.7" },
      { name: "npm:pnpm", version: "9.15.0" },
    ]);
    expect(result.warnings).toEqual([
      "npm 全局工具 broken 没有列入：读不出名称和版本",
      "npm 全局工具 my-local 没有列入：它没有公开发布，其他电脑上装不了",
    ]);
  });

  test("macOS：全局目录在 lib 下面", async () => {
    const result = await scan({
      platform: "macos",
      commands: { "npm config get prefix": { stdout: "/opt/homebrew\n" } },
      files: { "/opt/homebrew/lib/node_modules/typescript/package.json": pkg("typescript", "5.7.2") },
    });
    expect(result.tools).toEqual([{ name: "npm:typescript", version: "5.7.2" }]);
  });

  test("合并 mise 里生效的工具，没生效的和别名版本不列入", async () => {
    const root = "C:\\nodejs\\node_modules";
    const result = await scan({
      commands: {
        "npm config get prefix": { stdout: "C:\\nodejs\r\n" },
        "mise ls --json": {
          stdout: JSON.stringify({
            node: [{ version: "20.18.0", installed: true, active: true }],
            "npm:pnpm": [{ version: "9.15.0", installed: true, active: true }],
            "npm:yarn": [{ version: "1.22.22", installed: true, active: false }],
            ruby: [{ version: "3.3.6", installed: true, active: true }],
            rust: [{ version: "stable", installed: true, active: true }],
          }),
        },
      },
      files: { [`${root}\\pnpm\\package.json`]: pkg("pnpm", "8.0.0") },
    });
    expect(result.tools).toEqual([{ name: "npm:pnpm", version: "9.15.0" }]);
    expect(result.runtimes).toEqual([{ name: "ruby", version: "3.3.6", origin: "mise", label: "ruby 3.3.6" }]);
    expect(result.warnings).toEqual(["rust 没有列入：版本「stable」不是具体的版本号"]);
  });

  test("npm、mise 出错时写进 warnings", async () => {
    const result = await scan({
      commands: { "npm config get prefix": { exitCode: -1, timedOut: true }, "mise ls --json": { exitCode: 1, stderr: "mise ERROR" } },
    });
    expect(result.tools).toEqual([]);
    expect(result.warnings).toEqual(["npm 全局工具没有列入：查询全局目录超时", "无法读取 mise 管理的工具：退出码 1"]);
  });
});

test("npm link 链接的本地项目不列入：别人可能在 npm 上发布了同名的包", async () => {
  const root = "C:\\n\\node_modules";
  const result = await scan({
    commands: { "npm config get prefix": { stdout: "C:\\n\r\n" } },
    files: { [`${root}\\mine\\package.json`]: pkg("mine", "1.0.0"), [`${root}\\pnpm\\package.json`]: pkg("pnpm", "9.15.4") },
    links: [`${root}\\mine`],
  });
  expect(result.tools).toEqual([{ name: "npm:pnpm", version: "9.15.4" }]);
  expect(result.warnings).toEqual(["npm 全局工具 mine 没有列入：它是用 npm link 链接的本地项目"]);
});
