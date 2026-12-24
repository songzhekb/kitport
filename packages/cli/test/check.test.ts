import { describe, expect, test } from "bun:test";
import { createFakeSys, formatBundle, formatStored, saveSyncedKit, saveSyncedSettings, saveVaultChoices, type StoredAppSettings } from "@kitport/core";
import { resolve } from "node:path";
import { simulatedMachine, type FakeRepos } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";
import { fakeScreen } from "./fake-screen.ts";

function captureIO() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (text: string) => out.push(text),
      err: (text: string) => err.push(text),
    },
  };
}

describe("CLI kp check", () => {
  test("缺少清单地址时返回 1", async () => {
    const { err, io } = captureIO();
    const code = await runCli(["check"], createFakeSys(), io);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("请写上清单，例如 kp check owner/repo");
  });

  test("全部一致时退出码为 0", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      files: {
        [filePath]: `schema_version: 1
packages:
  git: { winget: Git.Git }
runtimes:
  node: "22.11.0"
`,
      },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [{ PackageIdentifier: "Git.Git" }] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "mise" && args[0] === "ls") {
          return { exitCode: 0, stdout: JSON.stringify({ node: [{ version: "22.11.0", installed: true, active: true }] }), stderr: "" };
        }
        if (cmd === "node" && args[0] === "-v") return { exitCode: 0, stdout: "v22.11.0\n", stderr: "" };
        if (cmd === "where" && args[0] === "node") {
          return { exitCode: 0, stdout: "C:\\Users\\test\\AppData\\Local\\mise\\shims\\node.exe\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, io } = captureIO();
    const code = await runCli(["check", "./team.kit.yaml"], sys, io);
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("✓ 软件和开发环境都和清单一致（2 项）");
  });

  test("存在不一致时退出码为 1", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({
      platform: "windows",
      files: {
        [filePath]: `schema_version: 1
runtimes:
  node: "22.11.0"
`,
      },
      commands: async (cmd, args) => {
        if (cmd === "winget" && args[0] === "export") {
          await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages: [] }] }));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "node" && args[0] === "-v") return { exitCode: 0, stdout: "v24.22.1\n", stderr: "" };
        if (cmd === "where" && args[0] === "node") {
          return { exitCode: 0, stdout: "C:\\Program Files\\nodejs\\node.exe\r\n", stderr: "" };
        }
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      },
    });

    const { out, io } = captureIO();
    const code = await runCli(["check", "./team.kit.yaml"], sys, io);
    expect(code).toBe(1);
    const text = out.join("\n");
    expect(text).toContain("• node：要求 22.11.0，现在用的是 24.22.1（C:\\Program Files\\nodejs\\node.exe）");
    // kp check 读到清单就会记住地址，修法里不用再写
    expect(text).toContain("1. 运行 kp apply，处理 node\n");
  });

  test("记住上次的清单：不写地址时用它，换个目录也能找到", async () => {
    const filePath = resolve(process.cwd(), "team.kit.yaml");
    const sys = createFakeSys({ platform: "windows", files: { [filePath]: "schema_version: 1\n" } });
    expect(await runCli(["check", "./team.kit.yaml"], sys, captureIO().io)).toBe(0);
    expect(JSON.parse(await sys.readFile("C:\\Users\\test\\.kitport\\state.json"))).toMatchObject({ lastManifest: filePath });
    const { out, err, io } = captureIO();
    expect(await runCli(["check"], sys, io)).toBe(0);
    expect(err).toEqual(["正在检查本机环境…"]);
    expect(out.join("\n")).toContain("清单：team.kit.yaml");
  });

  test("读取失败的地址不会被记住；记录损坏时当作没有", async () => {
    const sys = createFakeSys({ platform: "windows", files: { "C:\\Users\\test\\.kitport\\state.json": "{oops" } });
    expect(await runCli(["check", "nofile.yaml"], sys, captureIO().io)).toBe(1);
    const { err, io } = captureIO();
    expect(await runCli(["check"], sys, io)).toBe(1);
    expect(err.join("\n")).toContain("还没有清单？运行 kp sync 生成一份");
  });
});

describe("kp check 自己的清单", () => {
  const ROAMING = "C:\\Users\\demo\\AppData\\Roaming";
  const ZED = `${ROAMING}\\Zed\\settings.json`;
  const REF = "github:alice/my-kit";
  const KIT = 'schema_version: 1\npackages:\n  snipaste: { winget: "9P1WXPKB68KX" }\n';
  const zed = (settings: object): StoredAppSettings => ({ app: "zed", platform: "windows", files: { "settings.json": settings } });
  const obsidian = (size: number): StoredAppSettings => ({ app: "obsidian", platform: "windows", files: { "appearance.json": { baseFontSize: size } } });
  const SAME = "✓ 软件、开发环境和设置都和清单一致";

  /** base 是上次同步的设置，没写时没有同步过 */
  async function github(stored: StoredAppSettings[], base?: StoredAppSettings[], kit = KIT) {
    const repos: FakeRepos = new Map([["alice/my-kit", { description: "我的开发环境清单（由 kitport 创建）", file: kit, settings: formatStored(stored) }]]);
    const sys = simulatedMachine("new", 0, repos);
    await sys.exec("winget", ["install", "--id", "GitHub.cli"]);
    await sys.exec("gh", ["auth", "login"]);
    if (base) await saveSyncedSettings(sys, base);
    return sys;
  }
  async function check(sys: Parameters<typeof runCli>[1], target = REF) {
    const { out, err, io } = captureIO();
    const code = await runCli(["check", target], sys, io);
    return { code, text: out.join("\n"), err: err.join("\n") };
  }

  test("说明设置是哪边改的，不影响退出码", async () => {
    const [A, B, C] = ["A", "B", "C"].map((theme) => zed({ theme })) as [StoredAppSettings, StoredAppSettings, StoredAppSettings];
    for (const [stored, base, local, expected] of [
      [A, A, "B", "• Zed：本机改过，运行 kp sync 存到清单"],
      [B, A, "A", "• Zed：清单里的较新，运行 kp sync 取回"],
      [C, A, "B", "• Zed：两边都改过，运行 kp sync 选择"],
    ] as const) {
      const sys = await github([stored], [base]);
      await sys.writeFile(ZED, JSON.stringify({ theme: local }));
      const { code, text } = await check(sys);
      expect(code).toBe(0);
      expect(text).toEndWith(`✓ 软件和开发环境都和清单一致（1 项）\n设置和清单不同：\n${expected}`);
    }
    const sys = await github([A], [A]);
    await sys.writeFile(ZED, '{"theme": "A", "proxy": "本机"}');
    expect((await check(sys)).text).toEndWith(SAME);
  });

  test("没有同步过的软件：本机没有时不提，也不说设置一致", async () => {
    const sys = await github([zed({ theme: "A" }), obsidian(18)], [obsidian(18)]);
    await saveSyncedKit(sys, { place: REF, kit: KIT, synced: true });
    const { text } = await check(sys);
    expect(text).not.toContain("设置");
    await sys.writeFile(ZED, '{"theme": "B"}');
    expect((await check(sys)).text).toContain("• Zed：和清单不同，运行 kp sync 选择");
  });

  test("Obsidian：没用清单设置的仓库和清单不同时，不说本机改过", async () => {
    const sys = await github([obsidian(18)], [obsidian(18)]);
    await sys.writeFile(`${ROAMING}\\obsidian\\obsidian.json`, JSON.stringify({ vaults: { a: { path: "D:\\a" }, b: { path: "D:\\b" } } }));
    for (const [v, size] of [["a", 18], ["b", 9]] as const) {
      await sys.writeFile(`D:\\${v}`, "");
      await sys.writeFile(`D:\\${v}\\.obsidian\\appearance.json`, JSON.stringify({ baseFontSize: size }));
    }
    await saveVaultChoices(sys, ["D:\\a"], true);
    expect((await check(sys)).text).toContain("• Obsidian：有的仓库和清单不同，运行 kp sync 选择");
    await saveVaultChoices(sys, ["D:\\b"], false);
    expect((await check(sys)).text).toEndWith(SAME);
  });

  test("读不到清单里的设置：只看本机改过没有，不报错；不确定是自己的清单时不提", async () => {
    const sys = await github([zed({ theme: "A" })], [zed({ theme: "A" })]);
    await sys.writeFile(ZED, '{"theme": "B"}');
    const { exec } = sys;
    sys.exec = (command, args = [], options) => (args.some((a) => a.endsWith("contents/settings.json")) ? Promise.resolve({ exitCode: 4, stdout: "", stderr: "" }) : exec(command, args, options));
    expect((await check(sys)).text).not.toContain("Zed");
    await saveSyncedKit(sys, { place: REF, kit: KIT, synced: true });
    const { code, text, err } = await check(sys);
    expect(code).toBe(0);
    expect(text).toContain("• Zed：本机改过，运行 kp sync 存到清单");
    expect(err).not.toContain("⚠");
    await sys.writeFile(ZED, '{"theme": "A"}');
    expect((await check(sys)).text).toEndWith("✓ 软件和开发环境都和清单一致（1 项）");
  });

  test("用 kp sync 的电脑：没选的显示一行，没装成功的才算错；换了地方或没有记录时照旧", async () => {
    const kit = `${KIT}  jq: { winget: jqlang.jq }\n  zed: { winget: ZedIndustries.Zed }\n`;
    const sys = await github([], undefined, kit);
    await saveSyncedKit(sys, { place: "github:alice/other", kit, synced: true });
    const before = await check(sys);
    expect(before.code).toBe(1);
    expect(before.text).toContain("怎么修：运行 kp apply");
    await saveSyncedKit(sys, { place: REF, kit, synced: true });
    expect(await check(sys)).toMatchObject({ code: 0, text: expect.stringContaining("\n本机没有选：jq、zed\n✓ 其余 1 项正常") });
    await saveSyncedKit(sys, { place: REF, kit, synced: true, failed: ["packages:jq"] });
    const { code, text } = await check(sys);
    expect(code).toBe(1);
    expect(text).toContain("• jq：未安装\n怎么修：运行 kp sync\n本机没有选：zed\n");
  });

  test("清单文件：和里面的设置比较；有画面时分段显示", async () => {
    const sys = await github([]);
    const path = resolve("C:/kits/kitport.json");
    await sys.writeFile(path, formatBundle({ kit: `${KIT}  jq: { winget: jqlang.jq }\n`, settings: formatStored([zed({ theme: "A" })]) }));
    await sys.writeFile(ZED, '{"theme": "B"}');
    await saveSyncedKit(sys, { place: "file", kit: KIT, synced: true });
    const { screen, printed, steps } = fakeScreen("");
    const { out, io } = captureIO();
    expect(await runCli(["check", path], sys, { ...io, screen })).toBe(0);
    expect(printed.at(-1)).toBe("    本机没有选：jq\n  ✓ 其余 1 项正常");
    expect(steps).toHaveLength(1);
    expect(steps[0]).toStartWith("检查 ");
    expect(out.at(-1)).toBe("设置和清单不同：\n• Zed：和清单不同，运行 kp sync 选择");
  });
});
