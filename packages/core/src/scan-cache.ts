// 同一轮里重复的只读查询只运行一次（winget export、Get-AppxPackage、各语言的版本等，每个要 0.5～4 秒）。
// 默认关闭，startScanCache 以后才生效。会改变本机的操作在 Sys 这一层识别：开始和结束时都清空，不靠调用方记得。
import type { ExecOptions, ExecResult, Sys } from "./sys.ts";

interface Round {
  /** startScanCache 可以嵌套，全部结束才算结束 */
  depth: number;
  entries: Map<string, Promise<unknown>>;
  /** 正在进行的、会改变本机的操作有几个；大于 0 时不存 */
  changing: number;
  restore: () => void;
}

const rounds = new WeakMap<Sys, Round>();

/** 只看版本号的参数，如 node -v、java -XshowSettings:properties -version、go version */
const VERSION_ARG = /^(?:-v|-V|--?version|version|-XshowSettings:properties)$/;

/** 这些命令的第一个参数是下面几个时只读 */
const READ_ONLY_SUBCOMMANDS: Record<string, string[]> = {
  winget: ["export", "show", "list", "search", "download"],
  brew: ["info", "list"],
  mise: ["ls", "bin-paths"],
  npm: ["config get", "prefix", "root", "ls"],
  reg: ["query"],
  gh: ["auth", "api"],
};

/** 和装了什么软件无关的命令 */
const HARMLESS = new Set(["where", "which", "tasklist", "taskkill", "explorer"]);

/** PowerShell 脚本里出现这些时，当作会改变本机 */
const POWERSHELL_CHANGES = /\b(?:Set|New|Remove|Add|Install|Uninstall|Start|Stop|Invoke|Enable|Disable|Register|Move|Copy|Rename|Expand)-(?!Object\b|Type\b)[A-Z]|SetValue|DeleteValue|SetEnvironmentVariable|CreateSubKey|\b(?:winget|msiexec|mise|npm|iex)\b/i;

/** 确定不会改变已装软件的命令。认不出的一律当作会改变：最多多查一次，不会用到旧结果 */
export function isReadOnlyCommand(command: string, args: string[] = []): boolean {
  if (args.length > 0 && args.every((a) => VERSION_ARG.test(a))) return true;
  const name = command.toLowerCase().replace(/\.exe$/, "");
  if (HARMLESS.has(name)) return true;
  if (name === "powershell") return args.includes("-Command") && !POWERSHELL_CHANGES.test(args.slice(args.indexOf("-Command") + 1).join(" "));
  const known = Object.hasOwn(READ_ONLY_SUBCOMMANDS, name) ? READ_ONLY_SUBCOMMANDS[name]! : [];
  return known.some((sub) => sub === args.slice(0, sub.split(" ").length).join(" "));
}

/** 换掉 sys 上会改变本机的方法，返回恢复原样的函数 */
function watchChanges(sys: Sys, round: Round): () => void {
  const { exec, execInteractive, refreshPath, writeUserEnv, removeUserEnv, removeDir, setEnv } = sys;
  // 开始时清：操作中途失败也不留旧的；结束时再清：进行中查到的可能只反映了一半
  const change = async <T>(run: () => Promise<T>): Promise<T> => {
    round.changing++;
    round.entries.clear();
    try {
      return await run();
    } finally {
      round.changing--;
      round.entries.clear();
    }
  };
  const watched: Partial<Sys> = {
    exec: (command, args, options) => {
      const run = () => exec.call(sys, command, args, options);
      return isReadOnlyCommand(command, args) ? run() : change(run);
    },
    execInteractive: (command, args, options) => {
      const run = () => execInteractive.call(sys, command, args, options);
      return isReadOnlyCommand(command, args) ? run() : change(run);
    },
    refreshPath: () => change(() => refreshPath.call(sys)),
    writeUserEnv: (name, value, kind) => change(() => writeUserEnv.call(sys, name, value, kind)),
    removeUserEnv: (name) => change(() => removeUserEnv.call(sys, name)),
    removeDir: (path) => change(() => removeDir.call(sys, path)),
    setEnv: (name, value) => {
      const before = sys.env(name);
      setEnv.call(sys, name, value);
      // 每次扫描都会按保存的值重设 MISE_DATA_DIR，没有变就不清
      if (sys.env(name) !== before) round.entries.clear();
    },
  };
  Object.assign(sys, watched);
  return () => void Object.assign(sys, { exec, execInteractive, refreshPath, writeUserEnv, removeUserEnv, removeDir, setEnv });
}

/** 开始一轮：之后同一个 sys 上重复的只读查询用第一次的结果。返回结束函数 */
export function startScanCache(sys: Sys): () => void {
  let round = rounds.get(sys);
  if (round) round.depth++;
  else {
    round = { depth: 1, entries: new Map(), changing: 0, restore: () => {} };
    round.restore = watchChanges(sys, round);
    rounds.set(sys, round);
  }
  const mine = round;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    if (--mine.depth > 0) return;
    rounds.delete(sys);
    mine.restore();
  };
}

/** 本机变了（装了、卸载了软件，改了 PATH）：之后重新查 */
export function clearScanCache(sys: Sys): void {
  rounds.get(sys)?.entries.clear();
}

/** 没有开始一轮时直接运行 run。抛异常的、isGood 返回 false 的不留，下次重新查；每次返回的都是一份新的数据 */
export async function cached<T>(sys: Sys, key: string, run: () => Promise<T>, isGood: (value: T) => boolean = () => true): Promise<T> {
  const round = rounds.get(sys);
  if (!round || round.changing > 0) return run();
  const { entries } = round;
  let entry = entries.get(key) as Promise<T> | undefined;
  if (!entry) {
    // 可能已经清空并换成了新的查询，只删自己这一个
    const forget = () => void (entries.get(key) === mine && entries.delete(key));
    const mine: Promise<T> = run().then(
      (value) => {
        if (!isGood(value)) forget();
        return value;
      },
      (error) => {
        forget();
        throw error;
      },
    );
    entry = mine;
    entries.set(key, entry);
  }
  return structuredClone(await entry);
}

/** 运行只读命令；同一轮里成功过的不再运行 */
export function cachedExec(sys: Sys, command: string, args: string[], options: Pick<ExecOptions, "cwd" | "env" | "timeoutMs">): Promise<ExecResult> {
  const { cwd, env, timeoutMs } = options;
  return cached(sys, JSON.stringify(["exec", command, args, cwd, env, timeoutMs]), () => sys.exec(command, args, options), (res) => res.exitCode === 0);
}
