// kp reset：清空测试环境，方便从头再测一遍。
// 在终端里勾选（默认勾选有记录的「kitport 装的」）；不是终端时按编号选。不碰 nvm 等版本管理器，也不删 kp 本身和备份。
import { defaultFixFor, versionMatches } from "./apply.ts";
import { backupStamp, failureReason, joinFor, wingetFailure, wingetUninstall } from "./common.ts";
import { MISE_DATA_DIR, removeShimsFromPath, restoreWindowsAppsOrder, type DepsState } from "./deps.ts";
import { backupMiseConfig } from "./install.ts";
import type { ResolvedManifest } from "./manifest.ts";
import type { MachineState } from "./scan.ts";
import { saveRemovedMiseDir, type InstalledRecord } from "./state.ts";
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
    if (machine.platform === "windows" && spec.winget) addPackage(id, spec.winget, "winget");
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
  if (order) items.push({ record: order, label: "PATH 的顺序", recorded: true });
  if (deps.miseShimsEnabled) items.push({ record: { kind: "shims" }, label: "PATH 里的 mise 目录", recorded: has("shims") });
  if (deps.miseInstalled) items.push({ record: { kind: "mise" }, label: "mise", recorded: has("mise") });
  // 只删 kitport 设的。mise 还在时跟着 mise 一起删，单独删会让它找不到装好的版本；
  // mise 装着但当前终端找不到时先不列出
  const miseDir = installed.find((r) => r.kind === "mise-dir");
  if (miseDir && (deps.miseInstalled || !machine.wingetIds.has("jdx.mise"))) {
    items.push({ record: miseDir, label: "开发环境的位置设置", recorded: !deps.miseInstalled || has("mise") });
  }
  if (ghLoggedIn) items.push({ record: { kind: "login" }, label: "GitHub 登录", recorded: has("login") });
  if (deps.ghInstalled) items.push({ record: { kind: "gh" }, label: "gh", recorded: has("gh") });

  return [...items.filter((i) => i.recorded), ...items.filter((i) => !i.recorded)];
}

const isPath = (i: ResetItem) => i.record.kind === "shims" || i.record.kind === "path-order";
const isMiseDir = (i: ResetItem) => i.record.kind === "mise-dir";
/** PATH 另外说明；位置设置和 mise 一起删时不单独说 */
const labels = (items: ResetItem[]) => {
  const withMise = items.some((i) => i.record.kind === "mise");
  return items.filter((i) => !isPath(i) && !(withMise && isMiseDir(i))).map((i) => i.label);
};

/** 可以按编号选择的一行；gh 和它的登录状态、mise 和它的 PATH、位置设置各合成一行 */
export interface ResetChoice {
  label: string;
  /** 分两列显示时用：名称和补充说明（版本等） */
  name: string;
  detail?: string;
  recorded: boolean;
  items: ResetItem[];
}

/** kitport 装的排在前面，编号从 1 开始，两组连续 */
export function resetChoices(items: ResetItem[]): ResetChoice[] {
  const removesMise = items.some((i) => i.recorded && i.record.kind === "mise");
  return [true, false].flatMap((recorded) => {
    const group = items.filter((i) => i.recorded === recorded);
    const find = (kind: InstalledRecord["kind"]) => group.find((i) => i.record.kind === kind);
    const [mise, gh, login] = [find("mise"), find("gh"), find("login")];
    const paths = group.filter(isPath);
    const dirs = group.filter(isMiseDir);
    return group.flatMap((i): ResetChoice[] => {
      if (i === mise) return [{ label: "mise（版本管理工具）", name: "mise", detail: "版本管理工具", recorded, items: [...paths, i, ...dirs] }];
      if (isMiseDir(i) && mise) return [];
      if (isPath(i)) return mise || i !== paths[0] ? [] : [{ label: "恢复用户 PATH", name: "恢复用户 PATH", recorded, items: paths }];
      if (i === login && gh) return [];
      if (i === gh && login) return [{ label: "gh（包括 GitHub 登录）", name: "gh", detail: "包括 GitHub 登录", recorded, items: [login, gh] }];
      // 不选它，也会因为 mise 被删而不能用
      const byMise = i.record.kind === "runtime" || i.record.kind === "tool";
      const note = byMise && !recorded && removesMise ? "（由 mise 安装）" : "";
      // npm:pnpm 只显示 pnpm
      const columns = byMise ? { name: i.record.name!.replace(/^[^:]+:/, ""), detail: `${i.exactVersion}${note}` } : { name: i.label };
      return [{ label: `${i.label}${note}`, ...columns, recorded, items: [i] }];
    });
  });
}

export function formatResetPlan(choices: ResetChoice[]): string {
  const rows = (recorded: boolean) =>
    choices.flatMap((c, n) => (c.recorded === recorded ? [`${n + 1}. ${c.label}`] : []));
  const [mine, others] = [rows(true), rows(false)];
  return [...(mine.length > 0 ? ["kitport 装的：", ...mine] : []), ...(others.length > 0 ? ["其他已有的：", ...others] : [])].join("\n");
}

/** 选好以后、输入 yes 之前再说一遍要删什么 */
export function describeResetPick(items: ResetItem[]): string {
  const names = labels(items).join("、");
  if (!names) return "将恢复用户 PATH";
  return `将删除：${names}${items.some(isPath) ? "，并恢复用户 PATH" : ""}`;
}

export interface ResetResult {
  item: ResetItem;
  error?: string;
  backupPath?: string;
}

const UNINSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const ORDER: InstalledRecord["kind"][] = ["runtime", "tool", "path-order", "shims", "mise", "mise-dir", "package", "login", "gh"];

/** 按执行顺序排列（mise 要在它装的版本之后删） */
export function inResetOrder<T>(list: T[], itemOf: (entry: T) => ResetItem): T[] {
  return [...list].sort((a, b) => ORDER.indexOf(itemOf(a).record.kind) - ORDER.indexOf(itemOf(b).record.kind));
}

export async function executeReset(
  items: ResetItem[],
  sys: Sys,
  machine: MachineState,
  options: {
    onProgress?: (text: string) => void;
    onStart?: (item: ResetItem) => void;
    onEnd?: (item: ResetItem, error?: string) => void;
    /** 正在处理的这一项要用户留意的事 */
    onNote?: (text: string) => void;
    now?: Date;
  } = {},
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
  const removeWinget = async (name: string): Promise<string | undefined> => {
    const onElevate = () => options.onNote?.("需要管理员权限：如果弹出 Windows 授权窗口，请选「是」");
    const res = await wingetUninstall(sys, name, { timeoutMs: UNINSTALL_TIMEOUT_MS, onElevate });
    if (res.notFound) return "找不到 winget";
    return res.exitCode === 0 ? undefined : wingetFailure(res, UNINSTALL_TIMEOUT_MS);
  };
  const removePackage = (name: string, installer: ResetItem["installer"]) =>
    installer === "winget"
      ? removeWinget(name)
      : run("brew", installer === "cask" ? ["uninstall", "--cask", name] : ["uninstall", name]);
  const native: ResetItem["installer"] = sys.platform === "windows" ? "winget" : "brew";

  const ordered = inResetOrder(items, (i) => i);
  for (const [i, item] of ordered.entries()) {
    options.onProgress?.(`[${i + 1}/${ordered.length}] 正在${isPath(item) ? "恢复用户 PATH" : `删除 ${item.label}`}…`);
    options.onStart?.(item);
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
      case "mise-dir":
        // 前面几步要靠它找到位置，所以最后删；mise 没删掉时还要用
        if (results.some((r) => r.item.record.kind === "mise" && r.error)) {
          error = "mise 还在，先保留";
          break;
        }
        try {
          await sys.removeUserEnv(MISE_DATA_DIR);
          const dir = sys.env(MISE_DATA_DIR)?.trim();
          sys.setEnv(MISE_DATA_DIR, undefined);
          if (dir) await saveRemovedMiseDir(sys, dir);
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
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
    options.onEnd?.(item, error);
  }
  return results;
}

/** retry：重新安装要运行的命令；listed：画面上已经逐项列出删了什么，不再重复 */
export function formatResetResult(results: ResetResult[], retry: string, listed = false): string {
  const ok = results.filter((r) => !r.error).map((r) => r.item);
  const failed = results.filter((r) => r.error);
  const names = labels(ok);
  const lines: string[] = [];
  if (names.length > 0 && !listed) lines.push(`✓ 已删除：${names.join("、")}`);
  if (ok.some(isPath) && !failed.some((r) => isPath(r.item))) lines.push("✓ 用户 PATH 已恢复原样");
  for (const r of failed) lines.push(`✗ ${r.item.label} 没有成功：${r.error}`);
  lines.push(failed.length > 0 ? "处理好后重新运行 kp reset，会继续处理剩下的。" : `想重新安装，直接运行 ${retry}`);
  const backup = results.find((r) => r.backupPath)?.backupPath;
  if (backup) lines.push(`改动前的 PATH 备份在 ${backup.replace(/[\\/][^\\/]+$/, "")}`);
  return lines.join("\n");
}
