import { describe, expect, test } from "bun:test";
import { SCENARIOS, simulatedMachine } from "../../../scripts/demo.ts";
import { runCli } from "../src/main.ts";

/** 依次运行几条命令，返回每条的退出码和输出 */
async function run(scenario: string, ...commands: string[]) {
  const sys = simulatedMachine(scenario, 0);
  const results: { code: number; out: string }[] = [];
  for (const command of commands) {
    const lines: string[] = [];
    const io = { out: (t: string) => void lines.push(t), err: (t: string) => void lines.push(t), isInteractive: () => false };
    const code = await runCli(command.split(" "), sys, io);
    results.push({ code, out: lines.join("\n") });
  }
  return results;
}
const codes = (results: { code: number }[]) => results.map((r) => r.code);

describe("bun run demo 的模拟电脑", () => {
  test("每个场景都能装完；只有 fail 场景有没装好的", async () => {
    for (const name of Object.keys(SCENARIOS)) {
      const expected = name === "fail" ? 1 : 0;
      expect([name, ...codes(await run(name, "check", "apply --yes", "check"))]).toEqual([name, 1, expected, expected]);
    }
  });

  test("开发工具和软件都装好并确认过时，不再要求运行 kp check；有软件没装好时仍然提示", async () => {
    const [done] = await run("new", "apply --yes");
    expect(done!.out).toContain("请重新打开终端");
    expect(done!.out).not.toContain("kp check");
    const [nvm] = await run("nvm", "apply --yes");
    expect(nvm!.out).toContain("请重新打开终端，再使用 python、pnpm、zed、jq。");
    const [fail] = await run("fail", "apply --yes");
    expect(fail!.out).toContain("kp check");
  });

  test("安装途中被中断：已经装好的有记录，kp reset 能删掉", async () => {
    const sys = simulatedMachine("new", 0);
    const exec = sys.exec;
    // 装到 python 时停住，相当于在这里按 Ctrl+C
    const reached = new Promise<void>((stop) => {
      sys.exec = (command, args = [], options) => {
        if (args[0] !== "install" || !args.some((a) => a.startsWith("python@"))) return exec(command, args, options);
        stop();
        return new Promise(() => {});
      };
    });
    const io = { out: () => {}, err: () => {}, isInteractive: () => false };
    void runCli(["apply", "--yes"], sys, io);
    await reached;
    const { installed } = JSON.parse(await sys.readFile("C:\\Users\\demo\\.kitport\\state.json"));
    expect(installed).toContainEqual({ kind: "mise" });
    expect(installed).toContainEqual({ kind: "runtime", name: "node", version: "22.11.0" });
    expect(installed.some((r: { name?: string }) => r.name === "python")).toBe(false);
  });

  test("清空后回到没装过的样子，可以重新安装", async () => {
    const results = await run("new", "apply --yes", "reset --yes", "check demo.kit.yaml", "apply --yes", "check");
    expect(codes(results)).toEqual([0, 0, 1, 0, 0]);
  });

  test("场景真的模拟出了对应的情况", async () => {
    const [, nvm] = await run("nvm", "apply --yes", "check");
    expect(nvm!.out).toContain("nvm 的 20.11.0");
    const [fail] = await run("fail", "apply --yes");
    expect(fail!.out).toContain("jq");
    // 假 python 挡在前面时，WindowsApps 会被移到最后
    const sys = simulatedMachine("store-python", 0);
    await runCli(["apply", "--yes"], sys, { out: () => {}, err: () => {} });
    const order = (await sys.readUserEnv("Path")).value.split(";").map((p) => p.split("\\").at(-1)!);
    expect(order).toEqual(["shims", "WindowsApps"]);
  });
});
