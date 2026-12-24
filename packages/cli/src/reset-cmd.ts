// kp reset：删除 kitport 装过的内容。kp uninstall 也用。
import {
  addStoreApps,
  describeResetPick,
  detectDepsState,
  executeReset,
  forgetSyncedApps,
  formatResetPlan,
  formatResetResult,
  inResetOrder,
  isGhLoggedIn,
  parseNumbers,
  planReset,
  readInstalled,
  readLastManifest,
  removeInstalled,
  resetChoices,
  saveLastManifest,
  scanMachine,
  type ResetChoice,
  type ResetItem,
  type ResetResult,
  type Sys,
} from "@kitport/core";
import { canAsk, CANCELLED, cancelledLook, defaultAsk, quoteArg, SCANNING, withBusy, type CliIO } from "./io.ts";
import { loadManifestForCli } from "./manifest-target.ts";
import { isOwnKit } from "./own-kit.ts";
import { pickReset, showResetProgress } from "./reset-view.ts";

/** yes 删除 kitport 装的全部；输入编号就只删选中的，还要再输入 yes。取消或看不懂时返回 undefined */
async function askWhatToReset(recorded: ResetItem[], choices: ResetChoice[], io: CliIO): Promise<ResetItem[] | undefined> {
  let picked: ResetItem[] | undefined;
  for (let misses = 0; misses < 3; ) {
    const target = picked ?? recorded;
    const question = picked
      ? `${describeResetPick(picked)}\nyes 确认，编号重选，回车取消：`
      : recorded.length > 0
        ? "yes 删除 kitport 装的，编号只删选中的（如 1 3-5），回车取消："
        : "输入编号选择要删除的（如 1 3-5），回车取消：";
    const answer = await (io.ask ?? defaultAsk)(question);
    const text = answer.trim().toLowerCase();
    if (text === "" || text === "n" || text === "no") return undefined;
    if (text === "yes" && target.length > 0) return target;
    const numbers = parseNumbers(text, choices.length);
    if (numbers) picked = numbers.flatMap((n) => choices[n - 1]!.items);
    else {
      misses++;
      io.err(text === "y" ? "删除后不能撤销，请输入完整的 yes。" : `没看懂「${answer.trim()}」。`);
    }
  }
  return undefined;
}

/** 清空测试环境：删有记录的「kitport 装的」全部，或只删按编号选中的；删除前必须输入 yes */
export async function handleReset(args: string[], sys: Sys, io: CliIO): Promise<number> {
  const yes = args.includes("--yes") || args.includes("-y");
  const unknown = args.filter((a) => a !== "--yes" && a !== "-y");
  if (unknown.length > 0) {
    io.err(`未知参数：${unknown.join(" ")}\n用法：kp reset [--yes]`);
    return 1;
  }

  const last = await readLastManifest(sys);
  const removed = await removeApps(yes, "kp reset", sys, io);
  if (typeof removed === "number") return removed;
  const { results, listed } = removed;
  if (results.length === 0) {
    await saveLastManifest(sys, undefined);
    io.out("没有需要删除的内容，已经是干净的环境。");
    return 0;
  }
  io.out(formatResetResult(results, last && (await isOwnKit(last, sys)) ? "kp sync" : last ? `kp apply ${quoteArg(last)}` : "kp sync", listed));
  return results.every((r) => !r.error) ? 0 : 1;
}

/** 选择并删除 kitport 装过的内容。没有可删的时 results 为空；取消或不能继续时返回退出码。listed：画面上已经列出删了什么 */
export async function removeApps(yes: boolean, command: string, sys: Sys, io: CliIO): Promise<{ results: ResetResult[]; listed: boolean } | number> {
  const last = await readLastManifest(sys);
  // 上次的清单读不到也能继续，只是列不出其中本机已有的软件
  const quiet: CliIO = { ...io, err: () => {}, out: () => {}, screen: undefined };
  const [deps, scanned, installed, ghLoggedIn, loaded] = await withBusy(io, SCANNING, () => Promise.all([
    detectDepsState(sys),
    scanMachine(sys),
    readInstalled(sys),
    isGhLoggedIn(sys),
    last ? loadManifestForCli(last, "", sys, quiet) : Promise.resolve(undefined),
  ]));
  const storeIds = [...Object.values(loaded?.resolved?.packages ?? {}).map((p) => p.winget), ...installed.map((r) => (r.kind === "package" ? r.name : undefined))];
  const machine = await addStoreApps(sys, scanned, storeIds);
  for (const w of machine.warnings) io.err(`⚠ ${w}，下面的列表可能不完整。`);
  const items = planReset({ deps, machine, ghLoggedIn, installed, manifest: loaded?.resolved });
  if (items.length === 0) return { results: [], listed: false };
  const choices = resetChoices(items);
  const recorded = items.filter((i) => i.recorded);
  if (yes && recorded.length === 0) {
    io.err("没有记录是 kitport 装的内容，--yes 不会删除其他内容。请不加 --yes 运行，按编号选择。");
    return 1;
  }
  const { screen } = io;
  // 有画面时，勾选页和进度里会列出来
  if (!screen || (!yes && io.isInteractive?.() === false)) io.out(formatResetPlan(choices));
  let picked: ResetItem[] | undefined = recorded;
  if (!yes) {
    if (recorded.length === 0 && io.isInteractive && !io.isInteractive()) {
      io.err("没有记录是 kitport 装的内容。要删除其他内容，请在终端里运行 kp reset，按编号选择。");
      return 1;
    }
    if (!canAsk(command, io)) return 1;
    picked = screen
      ? (await pickReset(choices, screen))?.flatMap((c) => c.items)
      : await askWhatToReset(recorded, choices, io);
    if (!picked) {
      io.out(CANCELLED, cancelledLook(CANCELLED));
      return 0;
    }
  }

  const targets = picked;
  const chosen = inResetOrder(choices.filter((c) => targets.includes(c.items[0]!)), (c) => c.items[0]!);
  screen?.step("删除");
  const view = screen && showResetProgress(chosen, screen);
  let results: ResetResult[];
  try {
    results = await executeReset(targets, sys, machine, view ?? { onProgress: io.status ?? io.err, onNote: io.err });
  } finally {
    if (view) view.finish();
    else io.status?.(undefined);
  }
  await removeInstalled(sys, results.filter((r) => !r.error).map((r) => r.item.record));
  // 只删其中几个时还会接着用这份清单
  if (recorded.length > 0 && recorded.every((r) => picked.includes(r))) {
    await saveLastManifest(sys, undefined);
    await forgetSyncedApps(sys);
  }
  return { results, listed: view !== undefined };
}
