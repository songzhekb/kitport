// kp reset：清空测试环境，方便从头再测一遍。
// 只默认删除有记录的「kitport 装的」；其他的只列出来，用户按编号明确指定才删。不碰 nvm 等版本管理器，也不删 kp 本身和备份。
import { defaultFixFor, versionMatches } from "./apply.ts";
import { backupStamp, failureReason, joinFor } from "./common.ts";
import { removeShimsFromPath, restoreWindowsAppsOrder, type DepsState } from "./deps.ts";
import { backupMiseConfig } from "./install.ts";
import type { ResolvedManifest } from "./manifest.ts";
import type { MachineState } from "./scan.ts";
import type { InstalledRecord } from "./state.ts";
import type { Sys } from "./sys.ts";

export interface ResetItem {
  record: InstalledRecord;
  label: string;
  /** 有记录表明是 kitport 装的 */
  recorded: boolean;
  /** 运行环境 / 工具：实际安装的完整版本 */
  exactVersion?: string;
  /** 软件：用哪个安装器卸载 */
  installer?: "winget" | "brew" | "cask";
}

export interface ResetInput {
  deps: DepsState;
  machine: MachineState;
  ghLoggedIn: boolean;
  installed: InstalledRecord[];
  /** 上次的清单；用来列出其中本机已有的软件 */
  manifest?: ResolvedManifest;
}

/** 列出可以删除的内容，有记录的排在前面；顺序也是执行顺序（mise 要最后删，否则删不了它装的版本） */
export function planReset({ deps, machine, ghLoggedIn, installed, manifest }: ResetInput): ResetItem[] {
  const has = (kind: InstalledRecord["kind"], name?: string) =>
    installed.some((r) => r.kind === kind && (r.name ?? "").toLowerCase() === (name ?? "").toLowerCase());
  const items: ResetItem[] = [];

  for (const [name, entries] of Object.entries(machine.miseTools)) {
    const kind = name.includes(":") ? "tool" : "runtime";
    for (const entry of entries.filter((e) => e.installed)) {
      const record = installed.find(
        (r) => r.kind === kind && r.name?.toLowerCase() === name.toLowerCase() && r.version !== undefined && versionMatches(r.version, entry),
      );
      items.push({
        record: record ?? { kind, name, version: entry.version },
        label: `${name} ${entry.version}`,
        recorded: record !== undefined,
        exactVersion: entry.version,
      });
    }
  }

  const packages = new Map<string, ResetItem>();
  const addPackage = (label: string, name: string, installer: ResetItem["installer"]) => {
    const present =
      installer === "winget" ? machine.wingetIds : installer === "cask" ? machine.brewCasks : machine.brewFormulas;
    const key = name.toLowerCase();
    if (!present.has(key) || packages.has(key)) return;
    packages.set(key, { record: { kind: "package", name }, label, recorded: has("package", name), installer });
  };
  for (const [id, spec] of Object.entries(manifest?.packages ?? {})) {
    if (machine.platform === "windows" && spec.winget) addPackage(`${id}（${spec.winget}）`, spec.winget, "winget");
    else if (machine.platform === "macos" && spec.brew) addPackage(id, spec.brew, "brew");
    else if (machine.platform === "macos" && spec.cask) addPackage(id, spec.cask, "cask");
  }
  // 换过清单时，之前装的也要能删
  for (const r of installed) {
    if (r.kind !== "package" || !r.name) continue;
    addPackage(r.name, r.name, machine.platform === "windows" ? "winget" : machine.brewCasks.has(r.name.toLowerCase()) ? "cask" : "brew");
  }
  items.push(...packages.values());

  const order = installed.find((r) => r.kind === "path-order");
  if (order) items.push({ record: order, label: "PATH 的顺序（恢复成 kitport 调整前的样子）", recorded: true });
  if (deps.miseShimsEnabled) items.push({ record: { kind: "shims" }, label: "PATH 里的 mise 目录（改动前先备份）", recorded: has("shims") });
  if (deps.miseInstalled) items.push({ record: { kind: "mise" }, label: "mise（删掉后，它装的版本都不能再用）", recorded: has("mise") });
  if (ghLoggedIn) items.push({ record: { kind: "login" }, label: "gh 的 GitHub 登录状态", recorded: has("login") });
  if (deps.ghInstalled) items.push({ record: { kind: "gh" }, label: "gh（GitHub CLI）", recorded: has("gh") });

  return [...items.filter((i) => i.recorded), ...items.filter((i) => !i.recorded)];
}

export function formatResetPlan(items: ResetItem[]): string {
  const row = (i: ResetItem) => `  ${String(items.indexOf(i) + 1).padStart(2)}  ${i.label}`;
  const [mine, others] = [items.filter((i) => i.recorded), items.filter((i) => !i.recorded)];
  const lines = ["清空测试环境（kp 本身、备份、nvm 等版本管理器都不会动）"];
  if (mine.length > 0) lines.push("", "kitport 装的：", ...mine.map(row));
  if (others.length > 0) lines.push("", "本机已有，没有记录是 kitport 装的（默认保留；v0.0.2 及以前装的也在这里）：", ...others.map(row));
  return lines.join("\n");
}

export interface ResetResult {
  item: ResetItem;
  error?: string;
  backupPath?: string;
}

const UNINSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const ORDER: InstalledRecord["kind"][] = ["runtime", "tool", "path-order", "shims", "mise", "package", "login", "gh"];

export async function executeReset(
  items: ResetItem[],
  sys: Sys,
  machine: MachineState,
  options: { onProgress?: (line: string) => void; now?: Date } = {},
): Promise<ResetResult[]> {
  const results: ResetResult[] = [];
  const stamp = backupStamp(options.now);
  const backupDir = joinFor(sys.platform, sys.homeDir, ".kitport", "backups");
  let configBackedUp = false;
  const run = async (command: string, args: string[]): Promise<string | undefined> => {
    const res = await sys.exec(command, args, { cwd: sys.homeDir, timeoutMs: UNINSTALL_TIMEOUT_MS });
    if (res.notFound) return `找不到 ${command}`;
    return res.exitCode === 0 ? undefined : failureReason(res, UNINSTALL_TIMEOUT_MS);
  };
  const removePackage = (name: string, installer: ResetItem["installer"]) =>
    installer === "winget"
      ? run("winget", ["uninstall", "--id", name, "-e", "--silent", "--accept-source-agreements"])
      : run("brew", installer === "cask" ? ["uninstall", "--cask", name] : ["uninstall", name]);
  const native: ResetItem["installer"] = sys.platform === "windows" ? "winget" : "brew";

  const ordered = [...items].sort((a, b) => ORDER.indexOf(a.record.kind) - ORDER.indexOf(b.record.kind));
  for (const [i, item] of ordered.entries()) {
    options.onProgress?.(`[${i + 1}/${ordered.length}] 正在删除 ${item.label}…`);
    const { kind, name } = item.record;
    let error: string | undefined;
    let backupPath: string | undefined;
    switch (kind) {
      case "runtime":
      case "tool": {
        if (!configBackedUp) {
          try {
            backupPath = await backupMiseConfig(sys, backupDir, stamp);
            configBackedUp = true;
          } catch (e) {
            error = `备份 mise 的全局配置失败，没有删除：${e instanceof Error ? e.message : String(e)}`;
            break;
          }
        }
        error = await run("mise", ["uninstall", `${name}@${item.exactVersion}`]);
        // 正在用作默认版本时，同时从全局配置里去掉，否则 mise 会一直提示缺少这个版本
        const entries = machine.miseTools[name!] ?? [];
        if (!error && defaultFixFor(entries, item.exactVersion!) === undefined) await run("mise", ["use", "--global", "--remove", name!]);
        break;
      }
      case "path-order":
        // 要在去掉 mise 目录之前：原来可能就排在它前面
        ({ error, backupPath } = await restoreWindowsAppsOrder(sys, backupDir, stamp, name!));
        break;
      case "shims":
        ({ error, backupPath } = await removeShimsFromPath(sys, backupDir, stamp));
        break;
      case "mise":
        error = await removePackage(native === "winget" ? "jdx.mise" : "mise", native);
        break;
      case "package":
        error = await removePackage(name!, item.installer);
        break;
      case "login":
        if ((await sys.execInteractive("gh", ["auth", "logout", "--hostname", "github.com"])) !== 0) error = "gh auth logout 没有成功";
        break;
      case "gh":
        error = await removePackage(native === "winget" ? "GitHub.cli" : "gh", native);
        break;
    }
    results.push({ item, error, backupPath });
  }
  return results;
}

export function formatResetResult(results: ResetResult[]): string {
  const lines = results.map((r) => (r.error ? `  ✗ ${r.item.label}：${r.error}` : `  ✓ ${r.item.label}`));
  for (const r of results) if (r.backupPath) lines.push(`  原设置已备份到：${r.backupPath}`);
  const failed = results.filter((r) => r.error).length;
  lines.push("", failed > 0 ? `${failed} 项没有删掉，其余已删除。` : "✓ 已清空。", "⚠ 请打开一个新的终端窗口，再重新测试。");
  return lines.join("\n");
}
