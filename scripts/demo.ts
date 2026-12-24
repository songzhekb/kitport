// 在模拟电脑上运行真实的 kp：界面、按键、流程都是真的，电脑是内存里的，不会安装或删除任何东西。
// 用法：bun run demo [场景]（new / nvm / fail / two-drives / many-drives / pick-cancel / store-python），进入后输入 sync、apply、check、reset、exit
import { createHash } from "node:crypto";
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

export const SCENARIOS: Record<string, { about: string; nvm?: boolean; fail?: string; storePython?: boolean; /** 盘符、剩余空间 */ drives?: string[]; /** 在选择文件夹的窗口里依次选了什么；空字符串是取消，没有时窗口弹不出来 */ picks?: string[] }> = {
  new: { about: "全新电脑" },
  nvm: { about: "已经用 nvm 装了 node 20", nvm: true },
  fail: { about: "安装 jq 时失败", fail: "jqlang.jq" },
  "two-drives": { about: "有 D 盘的全新电脑", drives: ["D: 800"] },
  "many-drives": { about: "有 D、E 盘的全新电脑", drives: ["D: 200", "E: 500"], picks: ["D:\\My Tools", "D:\\Tools"] },
  "pick-cancel": { about: "有 D 盘，在选择位置的窗口里点了取消", drives: ["D: 200"], picks: [""] },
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

/** 每台模拟电脑都从微软商店装了 Snipaste */
const STORE_FAMILY = "45479liulios.17062D84F7C46_p7pnf6hceqser";
const STORE_PACKAGES = JSON.stringify({
  region: "JP",
  language: "zh-CN",
  packages: [
    { name: "45479liulios.17062D84F7C46", family: STORE_FAMILY, title: "Snipaste" },
    { name: "Microsoft.WindowsCalculator", family: "Microsoft.WindowsCalculator_8wekyb3d8bbwe", title: "计算器" },
  ],
});
const STORE_REPLY = JSON.stringify({
  Products: [{ ProductId: "9P1WXPKB68KX", LocalizedProperties: [{ ProductTitle: "Snipaste" }], Properties: { PackageFamilyName: STORE_FAMILY } }],
});

const ok = (stdout = ""): ExecResult => ({ exitCode: 0, stdout, stderr: "" });
const failed = (stderr: string): ExecResult => ({ exitCode: 1, stdout: "", stderr });
const notFound: ExecResult = { exitCode: -1, stdout: "", stderr: "", notFound: true };

/** 模拟的安装文件哈希：同一个软件每次都一样 */
const installerSha = (id: string) => createHash("sha256").update(id.toLowerCase()).digest("hex");

/** 假 GitHub 上的仓库；传同一个给两台模拟电脑，就能测「第二台电脑找到清单」 */
export type FakeRepos = Map<string, { description: string; file?: string; settings?: string }>;

/** delay：下载进度每前进 20% 等多少毫秒。清单已经放好并记住，apply / check 可以不写地址 */
export function simulatedMachine(name: string, delay = 120, repos: FakeRepos = new Map(), logins = ["alice", "bob"]): FakeSys {
  const s = SCENARIOS[name]!;
  const manifest = resolve("demo.kit.yaml");
  const packages = new Set<string>();
  const tools = new Map<string, { version: string; requested: string; active: boolean }[]>();
  /** mise 换了位置时在新位置 */
  const shims = () => (sys.env("MISE_DATA_DIR") ? `${sys.env("MISE_DATA_DIR")}\\shims` : SHIMS);
  const picks = [...(s.picks ?? [])];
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
      if (dir !== shims()) continue;
      const tool = [...tools].find(([n]) => (COMMAND_OF[n] ?? n) === command);
      const active = tool?.[1].find((v) => v.active);
      if (active) return { path: `${shims()}\\${command}.exe`, version: active.version };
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
    } else if (args[0] === "download") {
      const value = (name: string) => args[args.indexOf(name) + 1]!;
      const id = value("--id");
      // 微软商店的软件不能提前下载，和真的一样
      if (/^9[a-z0-9]{11}$/i.test(id)) return failed("无法下载此程序包");
      await download(options);
      const base = `${value("--download-directory")}\\${id}`;
      await sys.writeFile(`${base}.exe`, `installer of ${id}`);
      await sys.writeFile(`${base}.yaml`, [
        `PackageIdentifier: ${id}`,
        "PackageVersion: 1.0.0",
        "Installers:",
        "- InstallerType: exe",
        `  InstallerSha256: ${installerSha(id)}`,
        "",
      ].join("\n"));
    } else if (args[0] === "install" || args[0] === "uninstall") {
      const id = args[args.indexOf("--id") + 1]!;
      // 安装文件已经在 winget 的临时文件夹里：不再下载，用完删掉
      const ready = `${sys.tempDir}\\WinGet\\${id}.1.0.0\\${installerSha(id)}`;
      if (args[0] === "install" && (await sys.exists(ready))) {
        await Bun.sleep(delay);
        await sys.removeFile(ready);
      } else await download(options);
      // 9 开头的商店软件和 Zed 当作不支持换位置，和真的一样不报错
      const at = args.indexOf("--location");
      if (at >= 0 && id !== "ZedIndustries.Zed") await sys.writeFile(`${args[at + 1]}\\app.exe`, "");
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

  /** 假的 GitHub：每次登录依次登录 logins 里的下一个账号（默认先 alice 后 bob）。没有装 gh 时找不到命令，和真的一样 */
  const accounts: string[] = [];
  let next = 0;
  let active: string | undefined;
  const gh = (args: string[], options: ExecOptions): ExecResult => {
    if (!has("github.cli")) return notFound;
    if (args[0] === "auth") {
      if (args[1] === "login") {
        active = logins[Math.min(next++, logins.length - 1)]!;
        if (!accounts.includes(active)) accounts.push(active);
      }
      if (args[1] === "logout") {
        accounts.splice(accounts.indexOf(active!), 1);
        active = accounts[0];
        return ok();
      }
      if (args[1] === "switch") {
        const user = args[args.indexOf("--user") + 1]!;
        if (!accounts.includes(user)) return failed(`not logged in to github.com account ${user}`);
        active = user;
      }
      if (!active) return failed("not logged in");
      return ok(["github.com", ...accounts.map((a) => `  ✓ Logged in to github.com account ${a} (keyring)\n  - Active account: ${a === active}`)].join("\n"));
    }
    if (args[0] !== "api") return ok("gh version 2.80.0");
    if (!active) return { exitCode: 4, stdout: "", stderr: "gh auth login" };
    const missing: ExecResult = { exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
    const path = args.find((a) => /^(user|repos)\b/.test(a)) ?? "";
    const body = options.stdin ? JSON.parse(options.stdin) : undefined;
    const raw = (name: string) => JSON.stringify({ full_name: name, private: true, description: repos.get(name)!.description, pushed_at: null, updated_at: "2026-12-22T00:00:00Z" });
    if (path === "user") return ok('HTTP/2.0 200 OK\r\nX-Oauth-Scopes: repo\r\n\r\n' + JSON.stringify({ login: active }));
    if (path === "user/repos") {
      repos.set(`${active}/${body.name}`, { description: body.description });
      return ok(raw(`${active}/${body.name}`));
    }
    if (path.startsWith("user/repos?")) return ok([...repos.keys()].filter((r) => !logins.some((l) => l !== active && r.startsWith(`${l}/`))).map(raw).join("\n"));
    const [, name, contents] = path.match(/^repos\/([^/]+\/[^/]+)(?:\/contents\/(kit\.yaml|settings\.json).*)?$/) ?? [];
    const repo = repos.get(name ?? "");
    if (!repo) return missing;
    if (!contents) return ok(raw(name!));
    const sha = (text: string) => String(Bun.hash(text));
    const slot = contents === "settings.json" ? "settings" : "file";
    if (body) {
      const text = Buffer.from(body.content, "base64").toString("utf8");
      repo[slot] = text;
      return ok(JSON.stringify({ content: { sha: sha(text) } }));
    }
    const text = repo[slot];
    if (text === undefined) return missing;
    if (args.some((a) => a.includes("raw"))) return ok(text);
    return ok(JSON.stringify({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64"), sha: sha(text) }));
  };

  const sys: FakeSys = createFakeSys({
    platform: "windows",
    homeDir: HOME,
    env: { LOCALAPPDATA: LOCAL, PATH: s.nvm ? "C:\\nvm4w\\nodejs" : "" },
    registry: { [PATH_KEY]: APPS },
    files: { "C:\\": "", ...Object.fromEntries((s.drives ?? []).map((d) => [`${d.slice(0, 2)}\\`, ""])), [manifest]: MANIFEST, [`${HOME}\\.kitport\\state.json`]: JSON.stringify({ lastManifest: manifest }) },
    http: (url) => ({ ok: true, status: 200, body: url.includes("displaycatalog") ? STORE_REPLY : "" }),
    commands: async (command, args, options) => {
      if (command === "winget") return winget(args, options);
      if (command === "mise") return mise(args, options);
      if (command === "gh") return gh(args, options);
      if (command === "powershell" && args.join(" ").includes("FolderPicker")) {
        const folder = picks.shift();
        return folder === undefined ? { exitCode: 1, stdout: "", stderr: "" } : ok(`${folder}\r\n`);
      }
      if (command === "powershell" && args.join(" ").includes("Win32_LogicalDisk")) return ok(["C: 120", ...(s.drives ?? [])].join("\r\n"));
      if (command === "powershell" && /shell:Downloads/.test(args.join(" ")) && !args.join(" ").includes("OpenFileDialog")) return ok(`${HOME}\\Downloads\r\n`);
      if (command === "powershell" && args.join(" ").includes("MyDocuments")) return ok(`${HOME}\\Documents\r\n`);
      if (command === "powershell") return ok(args.join(" ").includes("SystemFontFamilies") ? "Consolas\r\nSegoe UI\r\n" : STORE_PACKAGES);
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
  console.log(`模拟电脑：${scenario.about}。不会改动这台电脑，GitHub 也是假的。输入 sync、apply、check、reset，或 exit 退出。\nreset 之后重新安装：apply demo.kit.yaml`);
  for (;;) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const line = (await rl.question("demo> kp ")).trim().replace(/^kp\s+/, "");
    rl.close();
    if (line === "exit" || line === "") break;
    await runCli(line.split(/\s+/), sys);
  }
  process.exit(0);
}
