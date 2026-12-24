// kp sync：决定用哪份清单、保存还是还原。
import {
  addVersion,
  bundlePlace,
  clearScanCache,
  compareBundle,
  documentsDir,
  findKitFiles,
  formatStored,
  isGhLoggedIn,
  isGitHubRef,
  kitFilePath,
  listFonts,
  readBundle,
  readInitDraft,
  readInstalled,
  readLastAction,
  readLastFileId,
  readLastManifest,
  readSyncedKit,
  startScanCache,
  tidyKitBackups,
  type KitBundle,
  type Sys,
} from "@kitport/core";
import type { NetCheckMemo } from "./github-access.ts";
import { findGitHubKit } from "./github-kit.ts";
import { handleInit } from "./init-cmd.ts";
import { chooseDir, takeDir } from "./install-dir.ts";
import { CANCELLED, cancelledLook, chooseOne, quoteArg, type CliIO } from "./io.ts";
import { chooseKitFile, findOnlyKit, FOUND_NEW, isDownloaded, ownFile, readGivenKit, savedTime, tellFile, WHICH_KIT } from "./kit-files.ts";
import type { KitText } from "./local-kit.ts";
import { isOwnKit } from "./own-kit.ts";
import { runSync } from "./run-sync.ts";
import { copyKit, findNewPlace, stayPut } from "./storage-switch.ts";
import type { SyncInput } from "./sync-input.ts";
import type { Direction } from "./sync-rows.ts";

/** kp sync：第一次先问保存还是还原；以后两边的变化放在一页里，先还原、再保存 */
/** 同一轮里只扫一遍本机；换了 kp 存备份的地方，顺便收好以前留在清单旁边的 */
export async function syncOnce(args: string[], sys: Sys, io: CliIO): Promise<number> {
  const endScan = startScanCache(sys);
  try {
    let synced = false;
    const code = await handleSync(args, sys, io, () => (synced = true));
    // 参数写错、取消、预览时什么都不动
    const last = synced ? await readLastManifest(sys) : undefined;
    if (last !== undefined) {
      const docs = await kitFilePath(sys);
      await tidyKitBackups(sys, docs);
      if (!isGitHubRef(last) && last !== docs) await tidyKitBackups(sys, last);
    }
    return code;
  } finally {
    endScan();
  }
}

async function handleSync(args: string[], sys: Sys, io: CliIO, onSynced: () => void, byHand = false): Promise<number> {
  const usage = "用法：kp sync [文件] [--choose] [--save] [--restore] [--dry-run] [--yes] [--dir 位置]";
  const taken = takeDir(args);
  const { dir } = taken;
  const [choose, onlySave, onlyRestore] = ["--choose", "--save", "--restore"].map((a) => taken.rest.includes(a));
  const rest = taken.rest.filter((a) => !["--choose", "--save", "--restore"].includes(a));
  const [given, ...extra] = rest.filter((a) => !a.startsWith("-"));
  const unknown = [...rest.filter((a) => a.startsWith("-") && !["--dry-run", "--yes", "-y"].includes(a)), ...extra];
  if (unknown.length > 0) {
    io.err(`未知参数：${unknown.join(" ")}\n${usage}`);
    return 1;
  }
  const yes = args.includes("--yes") || args.includes("-y");
  const dryRun = args.includes("--dry-run");
  const clash = choose && (given !== undefined || yes) ? `--choose 不能和${given !== undefined ? "文件" : " --yes "}一起用` : onlySave && onlyRestore ? "--save 不能和 --restore 一起用" : onlySave && (given !== undefined || yes) ? `--save 不能和${given !== undefined ? "文件" : " --yes "}一起用` : undefined;
  if (clash) {
    io.err(`${clash}\n${usage}`);
    return 1;
  }
  const only: Direction = onlySave ? "save" : onlyRestore ? "restore" : "both";
  const memo: NetCheckMemo = { recordsBefore: (await readInstalled(sys)).length };
  const interactive = io.isInteractive?.() !== false && !yes;
  const canAskUser = interactive && !dryRun;
  const last = await readLastManifest(sys);
  // 后面一定会用到的先查着，和扫描同时进行；一个接一个，不同时开很多 PowerShell
  if (sys.platform === "windows" && last !== undefined && !byHand) void documentsDir(sys).then(() => listFonts(sys)).catch(() => {});
  const lastRepo = last !== undefined && isGitHubRef(last) ? last.slice("github:".length) : undefined;
  let lastPath = last !== undefined && lastRepo === undefined ? last : undefined;
  let lastBundle = lastPath === undefined ? undefined : await readBundle(sys, lastPath);
  if (lastPath !== undefined && lastBundle === undefined) {
    // U 盘换了盘符，或原来的文件不在了
    const id = await readLastFileId(sys);
    const moved = id === undefined ? undefined : (await findKitFiles(sys, lastPath, id))[0];
    if (moved) [lastPath, lastBundle] = [await ownFile(moved.path, undefined, sys), moved.bundle];
  }
  const flags = { yes, dryRun, dir, command: given === undefined ? "kp sync" : `kp sync ${quoteArg(given)}`, onSynced };
  const run = (input: SyncInput) => runSync({ ...input, only }, flags, last, memo, sys, io);
  const other = () => {
    clearScanCache(sys);
    return handleSync(args, sys, io, onSynced, true);
  };
  /** 原来的账号读不到了：用本机记着的那份清单接着换 */
  const moveHere = async (): Promise<number> => {
    const record = (await readSyncedKit(sys, last!))!;
    const from: KitText = { kit: record.kit, ...(record.settings && { settings: formatStored(record.settings) }) };
    const found = await findNewPlace("github", last, memo, sys, io, true);
    if (found?.target) return (await copyKit(from, record, { ...found, target: found.target }, sys, io)) ? 0 : 1;
    if (!found) {
      await stayPut(undefined, memo, sys, io);
      return 1;
    }
    return run({ target: found.address, source: found.source, twoWay: true, join: { from, record, title: "和 GitHub 上的清单对一遍", lacks: "GitHub 上没有", had: "原清单有", moved: found.moved } });
  };

  // 选好了还没保存的要接着保存
  const hasDraft = given === undefined && interactive && (await readInitDraft(sys)) !== undefined;
  const usual = given === undefined && !choose && !hasDraft;
  if (typeof lastBundle === "object" && lastPath !== undefined && (usual || given !== undefined)) {
    const mine = lastBundle;
    const known = await readSyncedKit(sys, bundlePlace(mine));
    if (known && given === undefined) {
      const versions = known.versions ?? addVersion(undefined, mine);
      const news = (await findKitFiles(sys, lastPath, mine.id)).filter((f) => compareBundle(f.bundle, versions).isNew).sort((a, b) => (a.bundle.savedAt < b.bundle.savedAt ? 1 : -1))[0];
      if (news) {
        tellFile(news.path, news.bundle, io, (await isDownloaded(news.path, sys)) ? FOUND_NEW : undefined);
        return run({ target: news.path, source: news.bundle, twoWay: true, received: true, own: await ownFile(news.path, lastPath, sys) });
      }
      return run({ target: lastPath, source: mine, twoWay: true, own: lastPath });
    }
  }
  if (lastBundle === "newer" && usual && !interactive) {
    io.err("✗ 上次的清单是新版 kp 保存的，运行 kp update 升级后再试。");
    return 1;
  }

  const usedRepo = usual && lastRepo !== undefined && (await isOwnKit(last!, sys)) ? lastRepo : undefined;
  if (interactive && given === undefined && usedRepo === undefined) {
    const rows = [{ name: "保存本机的软件和环境配置", action: "save" as const }, { name: "还原到本机", action: "restore" as const }];
    const before = !choose && !hasDraft && last !== undefined ? await readLastAction(sys) : undefined;
    const action = byHand ? "restore" : only !== "both" ? only : (await chooseOne("要做什么？", rows, rows.find((r) => r.action === before) ?? rows[0]!, "下一步", io))?.action;
    if (!action) {
      io.out(CANCELLED, cancelledLook(CANCELLED));
      return 0;
    }
    if (action === "save") {
      if (dir !== undefined && !dryRun) {
        const { error } = await chooseDir(dir, false, sys, io);
        if (error) {
          io.err(error);
          return 1;
        }
      }
      return handleInit(dryRun ? ["--dry-run"] : [], sys, io, choose);
    }
  }

  let place: "file" | "github" | "account" = given !== undefined || lastBundle ? "file" : "github";
  let found: { path: string; bundle: KitBundle } | undefined;
  let foundOnline = false;
  if (interactive && given === undefined && usedRepo === undefined) {
    const usedBefore = last !== undefined && (await isOwnKit(last, sys));
    const auto = choose || usedBefore || byHand ? undefined : await findOnlyKit(sys, io);
    if (auto === "github") foundOnline = true;
    else if (auto) [place, found] = ["file", auto];
    else {
      const rows = [
        { key: "file" as const, name: "文件", detail: "选择保存的 kitport.json" },
        { key: "github" as const, name: "GitHub", detail: lastRepo ?? "登录保存时用的账号" },
        // 换账号会改动 gh，预览时不提供
        ...(lastRepo !== undefined && !dryRun ? [{ key: "account" as const, name: "其他 GitHub 账号", detail: "" }] : []),
      ];
      const row = await chooseOne("清单保存在哪里？", rows, rows[lastRepo === undefined ? 0 : 1]!, "下一步", io);
      if (!row) {
        io.out(CANCELLED, cancelledLook(CANCELLED));
        return 0;
      }
      place = row.key;
    }
  }

  if (place === "file") {
    const received = typeof lastBundle === "object" ? lastBundle : undefined;
    // 不能提问时用上次那份
    const chosen = found ?? (given !== undefined ? await readGivenKit(given, sys, io) : interactive ? await chooseKitFile(received, dryRun, sys, io) : received && { path: lastPath!, bundle: received });
    if (chosen === undefined) {
      io.err("✗ 上次的清单是新版 kp 保存的，运行 kp update 升级后再试。");
      return 1;
    }
    if (typeof chosen === "number") return chosen;
    tellFile(chosen.path, chosen.bundle, io, found && "在「下载」里找到清单");
    const known = received && received.id === chosen.bundle.id ? await readSyncedKit(sys, bundlePlace(received)) : undefined;
    // 选文件时已经问过；直接写了路径的照用
    if (given !== undefined && received && received.id === chosen.bundle.id && !compareBundle(chosen.bundle, known?.versions ?? addVersion(undefined, received)).isNew && received.savedAt !== chosen.bundle.savedAt) {
      io.out(`⚠ 这份清单比本机上次用的旧，上次用的是 ${savedTime(received)} 保存的。`);
    }
    return run({ target: chosen.path, source: chosen.bundle, twoWay: known !== undefined && !choose, received: true, own: await ownFile(chosen.path, received && lastPath, sys), ...(found && { other }) });
  }

  // 没人能回答时，不为了找清单去装 gh
  if (yes && !dryRun && lastRepo === undefined && !(await isGhLoggedIn(sys, undefined))) {
    io.err(WHICH_KIT);
    return 1;
  }
  // 自己找到的不再问是不是这个账号
  const repo = await findGitHubKit({ yes, dryRun, canSwitch: canAskUser && !foundOnline, switchFirst: place === "account", ...(canAskUser && usedRepo !== undefined && { moveHere }) }, memo, sys, io);
  if (typeof repo === "number") return repo;
  // 选的是别的仓库（如换了账号）时只还原
  return run({ target: `github:${repo.fullName}`, source: repo.fullName, twoWay: usedRepo !== undefined && repo.fullName.toLowerCase() === usedRepo.toLowerCase(), ...(foundOnline && { other }) });
}
