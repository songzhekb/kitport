// 还原设置前关闭正在运行的软件，写完再打开。只用正常退出的方式，不强行结束：可能有没保存的内容。
import { joinFor } from "./common.ts";
import { type AppSettingsRule, expandDir, settingsDir, type SettingsRules, settingsRules } from "./settings.ts";
import { runningApps } from "./settings-restore.ts";
import type { Sys } from "./sys.ts";

interface AppLocation {
  exe?: string;
  /** explorer 能打开的写法：程序路径，或商店软件的 shell:AppsFolder\\… */
  open?: string;
}

/** 名称来自本机的规则，不来自清单 */
const FIND_EXE_PS = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-Process -Name $env:KITPORT_PROCESS -ErrorAction SilentlyContinue | Where-Object Path | Select-Object -First 1).Path";

async function locate(sys: Sys, rule: AppSettingsRule): Promise<AppLocation> {
  const { store } = rule;
  const at = store && (await settingsDir(rule, sys));
  if (store && at?.dir.toLowerCase().includes(`\\packages\\${store.id.split("!")[0]!.toLowerCase()}\\`)) {
    return { exe: joinFor("windows", expandDir("%LOCALAPPDATA%", sys), "Microsoft", "WindowsApps", store.alias), open: `shell:AppsFolder\\${store.id}` };
  }
  const name = rule.process!.windows!.replace(/\.exe$/i, "");
  const res = await sys.exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", FIND_EXE_PS], { env: { KITPORT_PROCESS: name }, timeoutMs: 15000 });
  const exe = res.exitCode === 0 ? res.stdout.replace(/^\uFEFF/, "").trim() : "";
  // 以管理员身份运行的查不到路径
  return exe ? { exe, open: exe } : {};
}

/** 正常退出这个软件，最多等 waitMs。closed：已经退出；reopen：重新打开，返回有没有成功 */
export async function closeApp(sys: Sys, app: string, options: { waitMs?: number; rules?: SettingsRules } = {}): Promise<{ closed: boolean; reopen: () => Promise<boolean> }> {
  const { waitMs = 8000, rules = settingsRules } = options;
  const rule = rules[app]!;
  const { exe, open } = await locate(sys, rule);
  const reopen = async () => {
    if (open === undefined) return false;
    // 由 explorer 打开：不跟着终端一起关掉，也不会带上终端的管理员权限。它成功时退出码也是 1
    const res = await sys.exec("explorer", [open], { timeoutMs: 10000 });
    return !res.notFound && !res.timedOut;
  };
  // 有自己的退出命令时用它：只在托盘里的软件收不到关闭窗口的通知
  if (rule.exit_args && exe !== undefined) await sys.exec(exe, rule.exit_args, { timeoutMs: 5000 });
  else await sys.exec("taskkill", ["/IM", rule.process!.windows!], { timeoutMs: 5000 });

  const until = Date.now() + waitMs;
  for (;;) {
    if ((await runningApps(sys, [app], rules)).length === 0) return { closed: true, reopen };
    if (Date.now() >= until) return { closed: false, reopen };
    await Bun.sleep(Math.min(300, waitMs));
  }
}
