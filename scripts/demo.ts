// 在模拟电脑上运行真实的 kp：界面、按键、流程都是真的，电脑是内存里的，不会安装或删除任何东西。
// 用法：bun run demo [场景]（new / nvm / fail / store-python），进入后输入 apply、check、reset、exit
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { createFakeSys, type ExecOptions, type ExecResult, type FakeSys } from "../packages/core/src/index.ts";
import { runCli } from "../packages/cli/src/main.ts";

const HOME = "C:\\Users\\demo";
const LOCAL = `${HOME}\\AppData\\Local`;
const SHIMS = `${LOCAL}\\mise\\shims`;
const APPS = `${LOCAL}\\Microsoft\\WindowsApps`;
const PATH_KEY = "HKCU\\Environment\\Path";
const FULL: Record<string, string> = { "3.12": "3.12.10", "9": "9.15.4" };
const COMMAND_OF: Record<string, string> = { "npm:pnpm": "pnpm" };

export const SCENARIOS: Record<string, { about: string; nvm?: boolean; fail?: string; storePython?: boolean }> = {
  new: { about: "全新电脑" },
  nvm: { about: "已经用 nvm 装了 node 20", nvm: true },
  fail: { about: "安装 jq 时失败", fail: "jqlang.jq" },
  "store-python": { about: "Windows 自带的假 python 排在前面", storePython: true },
};

const MANIFEST = `schema_version: 1
runtimes:
  node: "22.11.0"
  python: "3.12"
tools:
  "npm:pnpm": "9"
packages:
  zed: { winget: ZedIndustries.Zed }
  jq: { winget: jqlang.jq }
`;

const ok = (stdout = ""): ExecResult => ({ exitCode: 0, stdout, stderr: "" });
const failed = (stderr: string): ExecResult => ({ exitCode: 1, stdout: "", stderr });
const notFound: ExecResult = { exitCode: -1, stdout: "", stderr: "", notFound: true };

/** delay：下载进度每前进 20% 等多少毫秒。清单已经放好并记住，apply / check 可以不写地址 */
export function simulatedMachine(name: string, delay = 120): FakeSys {
  const s = SCENARIOS[name]!;
  const manifest = resolve("demo.kit.yaml");
  const packages = new Set<string>();
  const tools = new Map<string, { version: string; requested: string; active: boolean }[]>();
  const has = (id: string) => packages.has(id.toLowerCase());

  const download = async (options: ExecOptions) => {
    for (let p = 0; p <= 100; p += 20) {
      options.onOutput?.(`\x1b]9;4;1;${p}`);
      await Bun.sleep(delay);
    }
  };
  /** 新终端里运行 command 时，按 PATH 顺序找到的版本 */
  const resolveCommand = async (command: string) => {
    if (command === "node" && s.nvm) return { path: "C:\\nvm4w\\nodejs\\node.exe", version: "20.11.0" };
    const path = String((await sys.readUserEnv("Path")).value).split(";");
    for (const dir of path) {
      if (dir === APPS && command === "python" && s.storePython) return { path: `${APPS}\\python.exe`, version: undefined };
      if (dir !== SHIMS) continue;
      const tool = [...tools].find(([n]) => (COMMAND_OF[n] ?? n) === command);
      const active = tool?.[1].find((v) => v.active);
      if (active) return { path: `${SHIMS}\\${command}.exe`, version: active.version };
    }
    return undefined;
  };
  const add = (spec: string, active: boolean) => {
    const at = spec.lastIndexOf("@");
    const [tool, requested] = [spec.slice(0, at), spec.slice(at + 1)];
    const version = FULL[requested] ?? requested;
    const list = tools.get(tool) ?? [];
    if (active) for (const v of list) v.active = false;
    const existing = list.find((v) => v.version === version);
    if (existing) existing.active ||= active;
    else list.push({ version, requested, active });
    tools.set(tool, list);
  };

  const winget = async (args: string[], options: ExecOptions) => {
    if (args[0] === "export") {
      const Packages = [...packages].map((PackageIdentifier) => ({ PackageIdentifier }));
      await sys.writeFile(args[2]!, JSON.stringify({ Sources: [{ Packages }] }));
    } else if (args[0] === "install" || args[0] === "uninstall") {
      const id = args[args.indexOf("--id") + 1]!;
      await download(options);
      if (args[0] === "uninstall") packages.delete(id.toLowerCase());
      else if (id === s.fail) return failed("安装程序哈希不匹配");
      else packages.add(id.toLowerCase());
    }
    return ok("v1.12.0");
  };
  const mise = async (args: string[], options: ExecOptions) => {
    if (!has("jdx.mise")) return notFound;
    if (args[0] === "ls") {
      return ok(JSON.stringify(Object.fromEntries([...tools].map(([n, list]) => [n, list.map((v) => ({
        version: v.version, requested_version: v.requested, installed: true, active: v.active,
      }))]))));
    }
    if (args[0] === "install") {
      await download(options);
      for (const spec of args.slice(1)) add(spec, false);
    } else if (args[0] === "use" && args.includes("--remove")) {
      for (const v of tools.get(args.at(-1)!) ?? []) v.active = false;
    } else if (args[0] === "use") {
      if (!tools.has(args.at(-1)!.replace(/@[^@]+$/, ""))) await download(options);
      add(args.at(-1)!, true);
    } else if (args[0] === "uninstall") {
      const spec = args.at(-1)!;
      const [tool, version] = [spec.slice(0, spec.lastIndexOf("@")), spec.slice(spec.lastIndexOf("@") + 1)];
      const left = (tools.get(tool) ?? []).filter((v) => v.version !== version);
      if (left.length > 0) tools.set(tool, left);
      else tools.delete(tool);
    }
    return ok("2026.12.0 windows-x64");
  };

  const sys: FakeSys = createFakeSys({
    platform: "windows",
    homeDir: HOME,
    env: { LOCALAPPDATA: LOCAL, PATH: s.nvm ? "C:\\nvm4w\\nodejs" : "" },
    registry: { [PATH_KEY]: APPS },
    files: { [manifest]: MANIFEST, [`${HOME}\\.kitport\\state.json`]: JSON.stringify({ lastManifest: manifest }) },
    http: () => ({ ok: true, status: 200, body: "" }),
    commands: async (command, args, options) => {
      if (command === "winget") return winget(args, options);
      if (command === "mise") return mise(args, options);
      if (command === "where") {
        const found = await resolveCommand(args[0]!);
        return found ? ok(found.path) : failed("找不到");
      }
      const found = await resolveCommand(command);
      if (!found) return notFound;
      if (!found.version) return failed("Python was not found");
      return ok(command === "python" ? `Python ${found.version}` : found.version);
    },
  });
  return sys;
}

if (import.meta.main) {
  const name = process.argv[2] ?? "new";
  const scenario = SCENARIOS[name];
  if (!scenario) {
    console.error(`没有场景 ${name}。可用：${Object.entries(SCENARIOS).map(([k, v]) => `${k}（${v.about}）`).join("、")}`);
    process.exit(1);
  }
  const sys = simulatedMachine(name);
  console.log(`模拟电脑：${scenario.about}。不会改动这台电脑。输入 apply、check、reset，或 exit 退出。\nreset 之后重新安装：apply demo.kit.yaml`);
  for (;;) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const line = (await rl.question("demo> kp ")).trim().replace(/^kp\s+/, "");
    rl.close();
    if (line === "exit" || line === "") break;
    await runCli(line.split(/\s+/), sys);
  }
  process.exit(0);
}
