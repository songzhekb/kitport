// 同步的那一页：还原、保存、从清单删除放在一起选，先还原、再保存。
import {
  addVersion,
  bundlePlace,
  compareBundle,
  failedKey,
  formatManifest,
  inspectRepo,
  parseManifest,
  readBundle,
  readInitChoices,
  readLastManifest,
  readSyncedKit,
  saveLastAction,
  saveLastManifest,
  saveSyncedKit,
  settingsSyncedWith,
  type KitBundle,
  type SyncedKit,
  type Sys,
} from "@kitport/core";
import { handleApply, type InstallRows, type SyncContext } from "./apply-cmd.ts";
import { cancelledText, type NetCheckMemo } from "./github-access.ts";
import { askUntilValid, cancelledLook, confirm, names, SCANNING, withBusy, type CliIO } from "./io.ts";
import { chooseKitFile, keepKitFile, ownFile } from "./kit-files.ts";
import { doneLines, laterRestore, planLocalChanges, rememberSaved, savedText, type LocalPlan } from "./local-changes.ts";
import { scanLocal, type KitText, type Scans } from "./local-kit.ts";
import { changeNames } from "./push-view.ts";
import { fileTargetAt, recordOf, repoTarget, shortPath, type SaveTarget } from "./save-target.ts";
import { paint, type Tone } from "./screen.ts";
import { prepareSettings, type Restore, type RestoreRow } from "./settings-sync.ts";
import { asFiles, choosePlace, copyKit, declinedIn, findNewPlace, stayPut, tellCopied, tellMoved } from "./storage-switch.ts";
import type { MoveKind, NewPlace, SyncInput } from "./sync-input.ts";
import { pickSync, type SyncRow } from "./sync-page.ts";
import { installKey, localKey, settingKey, syncRows } from "./sync-rows.ts";
import { askKey, type KeyHint, type Note } from "./views.ts";

/** 一页里「选择其他清单」那一行 */
const PICK_FILE = "pick-file";
const ALL_SAME = "软件和设置都和清单一致";
const NO_FILE = "没有找到新的清单文件";
const EMPTY_KIT = "schema_version: 1\n";

/** 文件方式：两台电脑各自存过、还没互传时，从两边都知道的那个版本开始比，本机后来加的才不会被当成别处删掉了 */
function sinceShared(synced: SyncedKit, bundle: KitBundle): SyncedKit {
  const { base } = compareBundle(bundle, synced.versions);
  if (synced.versions === undefined || base?.savedAt === synced.versions[0]?.savedAt) return synced;
  const kit = base?.kit ?? EMPTY_KIT;
  const [mine, shared] = [synced.mine, kit].map((text) => (text === undefined ? undefined : parseManifest(text, "清单").manifest));
  const both = <T>(a: Record<string, T>, b: Record<string, T>) => Object.fromEntries(Object.entries(a).filter(([key]) => Object.hasOwn(b, key)));
  return {
    ...synced,
    kit,
    settings: base?.settings ?? [],
    ...(mine && shared && { mine: formatManifest({ packages: both(mine.packages, shared.packages), runtimes: both(mine.runtimes, shared.runtimes), tools: both(mine.tools, shared.tools) }) }),
  };
}

/** 还原、保存、从清单删除放在一页里选，然后先还原、再保存 */
export async function runSync(input: SyncInput, flags: { yes: boolean; dryRun: boolean; dir?: string; command: string; /** 用户确认、还原做完以后 */ onSynced: () => void }, last: string | undefined, memo: NetCheckMemo, sys: Sys, io: CliIO): Promise<number> {
  const { target, source, twoWay, only = "both", join } = input;
  const { yes, dryRun, dir } = flags;
  const canAskUser = io.isInteractive?.() !== false && !yes && !dryRun;
  const screen = canAskUser ? io.screen : undefined;
  const place = typeof source === "string" ? target : bundlePlace(source);
  const known = await readSyncedKit(sys, place);
  // 0.3.5 及以前没有记版本：上次用的那份就是最新的
  if (known && typeof source !== "string" && known.versions === undefined && last !== undefined) {
    const before = await readBundle(sys, last);
    if (typeof before === "object" && before.id === source.id) known.versions = addVersion(undefined, before);
  }
  const versions = typeof source === "string" ? undefined : addVersion(known?.versions, source);
  const synced = known && typeof source !== "string" ? sinceShared(known, source) : known;
  // 第一次用这个地方时没有记录：原来那份里有、本机没装的，都是用户以前没装或卸载过的
  const forInstall: SyncedKit | undefined = synced ?? (join && { place, kit: EMPTY_KIT, gone: declinedIn(join) });
  const baseSettings = synced?.settings ?? (await settingsSyncedWith(sys, place));

  // 不能提问又没加 --yes 时，下面会说明并停下，不用看设置
  const settings =
    (yes || dryRun || canAskUser) &&
    (await prepareSettings(sys, source, { proxyUrl: memo.proxyUrl, yes, dryRun, saveWith: twoWay ? undefined : "要存到清单，再运行一次 kp sync" }, {
      out: io.out,
      err: io.err,
      busy: (text, run) => withBusy(io, text, run),
      confirm: (prompt, fallback) => confirm(prompt, io, fallback),
      ask: (prompt, parse) => askUntilValid(prompt, parse, io),
      canPrompt: canAskUser,
      screen: io.screen,
    }));

  /** 清单里现在的内容和本机的变化 */
  let saveTo: SaveTarget | undefined;
  let looked = false;
  const readTarget = async (): Promise<SaveTarget | string> => {
    if (typeof source !== "string") return fileTargetAt(input.own!, source, versions, sys);
    const found = await inspectRepo(sys, source, { proxyUrl: memo.proxyUrl });
    if (!found.ok) return `没有检查本机的变化：${found.message}`;
    // 还原时已经提醒过这个仓库是公开的
    if (found.info.status === "public") return "public";
    if (found.info.status !== "kitport" || !found.info.file) return `${source} 里没有清单了，没有保存本机的变化`;
    const { repo, file, settings: stored } = found.info;
    return repoTarget({ fullName: repo.fullName, file, settings: stored }, memo.proxyUrl, sys);
  };
  const planLocal = async (record: SyncedKit | undefined, scans: Scans): Promise<LocalPlan | undefined> => {
    if (!saveTo) return undefined;
    // 清单里现在有什么，要当作已经知道的；其他电脑删掉的靠上次的记录认出来
    saveTo.record = {
      ...recordOf(record && { ...record, kit: saveTo.file!.text }, await readInitChoices(sys)),
      ...(synced && { known: parseManifest(synced.kit, "清单").manifest }),
      settings: record?.settings ?? baseSettings,
    };
    const plan = await planLocalChanges(saveTo, scans, sys, join);
    if ("error" in plan) {
      io.err(`✗ ${plan.error}`);
      return undefined;
    }
    return plan;
  };
  /** 读清单、扫描本机；不能存时说明原因 */
  let scans: Scans | undefined;
  const lookLocal = async () => {
    looked = true;
    const [found, scanned] = await withBusy(io, SCANNING, () => Promise.all([readTarget(), scanLocal(sys)]));
    scans = scanned;
    if (typeof found !== "string") saveTo = found;
    else if (found === "public") {
      if (twoWay) io.out("仓库是公开的，不会把本机的变化存进去。");
    } else if (twoWay) io.err(`✗ ${found}`);
  };

  let restore: Restore | undefined;
  let asked = false;
  let picked: { settings: (row: RestoreRow) => boolean; local: Set<string>; seen: Set<string>; later: string[] } | undefined;
  let pageShown = false;
  /** 只保存时没有装的，下次还默认勾选 */
  let waiting: string[] = [];
  /** 两边都改过、这次没有选的 */
  let open: string[] = [];
  /** 没有要选的时，最后说的话 */
  let idle: string | undefined;
  const sayIdle = () => void (idle !== undefined && io.out(`✓ ${idle}`, { end: idle }));
  /** 现在存在哪里，给用户看的 */
  const placeName = async () => (typeof source === "string" ? source : shortPath(input.own!, sys));
  /** 要整份存过去的新地方 */
  let move: (NewPlace & { target: SaveTarget }) | undefined;
  const selection = () => ({ skipped: sync.skipped, installing: sync.installing, place, base: baseSettings });
  const sync: SyncContext = {
    memo,
    command: flags.command,
    synced: forInstall,
    hasSettings: Boolean(settings),
    skipped: [],
    installing: [],
    failedApps: [],
    closing: [],
    place,
    askSettings: async () => {
      if (!settings || asked) return undefined;
      asked = true;
      const answer = await settings({ ...selection(), ...(picked && { choose: async (rows: RestoreRow[]) => rows.filter(picked!.settings) }) });
      if (answer === "cancel") return answer;
      restore = answer;
      return undefined;
    },
    ...(screen && {
      choose: async (install: InstallRows) => {
        let found: { rows: RestoreRow[]; notes: (chosen: RestoreRow[]) => Note[] } = { rows: [], notes: () => [] };
        if (settings) {
          const installing = install.rows.flatMap((r) => install.appOf(r.step) ?? []);
          await settings({ skipped: [], installing, place, base: baseSettings, quiet: true, choose: async (rows, notes) => void (found = { rows, notes }) });
        }
        if (twoWay) await lookLocal();
        const local = twoWay ? await planLocal(synced, scans!) : undefined;
        const later = synced?.later ?? [];
        const { rows, more, tied } = syncRows({
          install: install.rows,
          appOf: install.appOf,
          settings: found.rows,
          local: local ?? { rows: [], hidden: [], removable: [] },
          offline: install.offline,
          isLater: (r) => later.includes(laterRestore(r)),
          failed: synced?.failed ?? [],
          twoWay,
          only,
          join,
        });
        const settingOf = new Map(found.rows.map((r) => [settingKey(r), r]));
        const chosenSettings = (ticked: Set<string>) => found.rows.filter((r) => ticked.has(settingKey(r)) || ticked.has(tied.get(settingKey(r)) ?? ""));
        let ticked = new Set<string>();
        if (rows.length > 0) {
          // 用户传来的文件可能放在别处，kp 找不到
          const byFile = twoWay && typeof source !== "string" && !input.received;
          if (input.other) rows.push({ key: PICK_FILE, side: "remove", section: "remove", group: "不是这份清单？", name: "选择其他清单", on: false });
          const has = (side: SyncRow["side"]) => rows.some((r) => r.on && r.side === side);
          const fresh = rows.some((r) => r.on || r.section === "conflict" || r.section === "remove");
          let entry: MoveKind | undefined;
          const answer = await pickSync(screen, {
            title: join ? join.title : !twoWay ? "选择要还原的内容" : !fresh ? "没有新的变化，这些还没有同步" : has("restore") && has("save") ? "清单和本机都有变化" : has("restore") ? "清单有更新" : has("save") ? "本机有变化" : "有几项需要你选择",
            rows,
            more,
            enter: twoWay ? "同步" : "还原",
            enterEmpty: "结束",
            actions: {
              ...(byFile && { o: { label: "选择文件", run: async () => Boolean((sync.next = () => pickAnother())) } }),
              ...(twoWay && !join && { c: { label: "切换同步方式", run: async () => (entry = await choosePlace(typeof source !== "string", await placeName(), io)) !== undefined } }),
            },
            notes: (now) => {
              const keys = new Set(now.map((r) => r.key));
              const skipped = install.rows.filter((r) => !keys.has(installKey(r.step))).map((r) => r.step);
              const steps = install.rows.length - skipped.length;
              return [
                ...(install.offline ? [{ text: "现在连不上 GitHub，开发环境装不了", warn: true }] : []),
                ...(steps > 0 ? [...(twoWay && sys.platform === "windows" && install.rows.some((r) => r.step.kind === "package" && keys.has(installKey(r.step))) ? [{ text: "弹出管理员授权时请选「是」" }] : []), ...install.notes(skipped)] : []),
                ...found.notes(chosenSettings(keys)),
                ...(local?.losesComments && now.some((r) => r.side !== "restore" && !r.key.includes(":settings:")) ? [{ text: "kit.yaml 里手写的注释不会保留，可在 GitHub 历史记录里找回。", warn: true }] : []),
                ...(local && local.deleted.length > 0 ? [{ text: `其他电脑从清单删除了 ${names(local.deleted)}，不影响本机` }] : []),
              ];
            },
          });
          if (!answer) return "cancel";
          ticked = new Set(answer.map((r) => r.key));
          if (ticked.has(PICK_FILE)) sync.next = input.other;
          if (sync.next) return "cancel";
          if (entry) {
            const found = await findNewPlace(entry, last, memo, sys, io);
            if (found?.target) move = { ...found, target: found.target };
            else {
              sync.next = () => (found ? joinPlace(found) : stay().then(() => 0));
              return "cancel";
            }
          }
          pageShown = true;
        }
        const keys = new Set(chosenSettings(ticked).map((r) => r.key));
        const conflicts = rows.filter((r) => r.section === "conflict");
        if (ticked.size > 0) open = [...new Set(conflicts.filter((r) => !conflicts.some((o) => o.pair === r.pair && ticked.has(o.key))).map((r) => r.name))];
        if (only === "save") waiting = install.rows.filter((r) => !r.off).map((r) => failedKey(r.step));
        picked = {
          settings: (r) => keys.has(r.key),
          local: ticked,
          seen: new Set(rows.map((r) => r.key)),
          later: [...settingOf].flatMap(([key, r]) => (rows.some((o) => o.key === key && o.section === "restore") && !ticked.has(key) ? [laterRestore(r)] : [])),
        };
        if (twoWay) {
          sync.nothing = "";
          if (rows.length === 0 && !join) idle = only === "restore" ? "没有要还原的" : only === "save" ? "没有要保存的" : more.length === 0 && local ? ALL_SAME : "没有新的变化";
        }
        return install.rows.filter((r) => !ticked.has(installKey(r.step))).map((r) => r.step);
      },
    }),
  };

  const exitCode = await handleApply([target, ...(yes ? ["--yes"] : []), ...(dryRun ? ["--dry-run"] : []), ...(dir !== undefined ? [`--dir=${dir}`] : [])], sys, io, sync);
  if (!sync.cancelled && (await sync.askSettings()) === "cancel") {
    const text = await cancelledText(memo, sys);
    io.out(text, cancelledLook(text));
    sync.cancelled = true;
  }
  if (dryRun) {
    if (!twoWay || !sync.loaded || memo.failure) return exitCode;
    await lookLocal();
    const would = (await planLocal(synced, scans!))?.rows.filter((r) => r.on) ?? [];
    if (would.length > 0) io.out(`会存到清单的本机变化：${changeNames(would)}`);
    return exitCode;
  }
  const oldKit = (): KitText => (saveTo ? { kit: saveTo.file!.text, ...(saveTo.settings && { settings: saveTo.settings.text }) } : { kit: sync.kit! });
  const stay = () => stayPut(memo.login, memo, sys, io);
  /** 新地方已经有清单：先对一遍，确认了才算换过去 */
  const joinPlace = async (found: NewPlace & { target?: undefined }): Promise<number> => {
    const isFile = typeof found.source !== "string";
    const kept = await readSyncedKit(sys, place);
    const had = typeof source === "string" ? "原清单有" : "原文件有";
    const code = await runSync(
      { target: found.address, source: found.source, twoWay: true, received: true, own: found.own, join: { from: oldKit(), record: kept, title: `和${isFile ? "文件里" : " GitHub 上"}的清单对一遍`, lacks: isFile ? "文件里没有" : "GitHub 上没有", had, moved: found.moved } },
      flags, last, memo, sys, io,
    );
    if ((await readLastManifest(sys))?.toLowerCase() === last?.toLowerCase()) await stay();
    return code;
  };
  const pickAnother = async (): Promise<number> => {
    const found = await chooseKitFile(source as KitBundle, false, sys, io);
    if (typeof found === "number") return found;
    return runSync({ target: found.path, source: found.bundle, twoWay: found.bundle.id === (source as KitBundle).id, received: true, own: await ownFile(found.path, input.own, sys), only }, flags, last, {}, sys, io);
  };
  if (sync.next) {
    await saveLastManifest(sys, last);
    return sync.next();
  }
  if (sync.cancelled || !sync.loaded || !sync.failed) {
    // 没有做完：仍然用原来的清单，下次还会列出来
    await saveLastManifest(sys, last);
    return exitCode;
  }

  const savedRecord: SyncedKit = {
    place,
    kit: sync.kit!,
    ...(synced?.mine !== undefined && { mine: synced.mine }),
    ...(synced?.gone && { gone: synced.gone }),
    synced: true,
    failed: [...sync.failed, ...waiting],
    settings: baseSettings,
    later: [...(picked?.later ?? []), ...(synced?.later ?? []).filter((k) => !k.startsWith("restore:"))],
    ...(versions && { versions }),
  };
  await saveSyncedKit(sys, savedRecord);
  /** 还原设置时会往记录里加内容，所以重新读；没写进去时用刚才那份 */
  const latestRecord = async () => (await readSyncedKit(sys, place)) ?? savedRecord;
  flags.onSynced();
  if (typeof source !== "string") {
    const own = await keepKitFile(target, source, input, sys, io);
    await saveLastManifest(sys, own);
    if (saveTo && saveTo.ref !== own) saveTo = await fileTargetAt(own, source, versions, sys);
    input.own = own;
  }
  const restoreFailed = await restore?.(sync.failedApps);
  await saveLastAction(sys, "restore");
  const code = restoreFailed ? 1 : exitCode;
  /** 画面最后的一步：做完了没有，还有什么要用户做 */
  const finishPage = (code: number, left: boolean) => {
    const moved = move?.moved ?? join?.moved;
    if (moved) return tellMoved(moved, code !== 0 || left, sync.closing, io);
    if (!screen || !pageShown || (twoWay && picked!.local.size === 0)) return;
    const what = twoWay ? "同步" : "还原";
    const tone: Tone = code !== 0 || left ? "warn" : "ok";
    screen.end(tone === "ok" ? `${what}完成` : `${what}完成，还有几项没有处理`);
    if (sync.closing.length > 0) screen.print(paint(sync.closing.join("\n"), screen.columns() - 2).split("\n"));
  };
  /** 没有要选的：也能换地方；没有新文件时，文件可能放在别处，只有用户知道 */
  const idlePage = async (code: number): Promise<number> => {
    for (;;) {
      if (!screen || idle === undefined) break;
      const isFile = typeof source !== "string";
      const noFile = isFile && !input.received;
      const key = await askKey(screen, noFile ? NO_FILE : idle, noFile ? `${idle === ALL_SAME ? "本机和上次的清单一致" : idle}。收到了新文件的话，按 o 选择` : undefined, [...(noFile ? [["o", "选择文件"] as KeyHint] : []), ["c", "切换同步方式"]]);
      if (key === "o") return pickAnother();
      if (key !== "c") {
        // 不说「一致」，免得以为新文件已经同步了
        if (noFile) io.out(NO_FILE, { end: NO_FILE, tone: "idle" });
        else sayIdle();
        break;
      }
      const kind = await choosePlace(isFile, await placeName(), io);
      if (kind === undefined) continue;
      const found = await findNewPlace(kind, last, memo, sys, io);
      if (found && !found.target) return joinPlace(found);
      if (!found?.target || !(await copyKit(oldKit(), await latestRecord(), { ...found, target: found.target }, sys, io))) await stay();
      break;
    }
    return code;
  };
  /** 不能存本机的变化时（公开的仓库、连不上）：选了换地方的照样换，其他的也要有个结尾 */
  const leaveEarly = async (code: number): Promise<number> => {
    if (idle !== undefined) return idlePage(code);
    if (move) {
      if (await copyKit(oldKit(), await latestRecord(), move, sys, io)) return code;
      await stay();
      return 1;
    }
    if (pageShown && twoWay && !join && picked!.local.size === 0) io.out("没有改动。", { end: "没有改动", tone: "idle" });
    else finishPage(code, open.length > 0);
    return code;
  };
  if (memo.failure) return leaveEarly(code);

  // 第一次还原：记下本机原来有什么，以后新装的才认得出来
  if (!twoWay && (await readInitChoices(sys))) {
    finishPage(code, false);
    return code;
  }
  if (!looked) await lookLocal();
  else if (sync.changed || restore) scans = await withBusy(io, SCANNING, () => scanLocal(sys));
  const now = await readSyncedKit(sys, place);
  const plan = await planLocal(now, scans!);
  // 公开的仓库不存，不算出错
  if (!plan) return leaveEarly(code);
  const all = [...plan.rows, ...plan.hidden, ...plan.removable];
  const ticked = all.filter((r) => picked?.local.has(localKey(r)));
  const { plan: next, remember } = plan.merge(ticked, new Set([...(picked?.seen ?? [])].filter((k) => !k.startsWith("restore:"))));
  // 换地方时整份存到新地方，原来的不再更新
  const dest = move ? { ...move.target, record: plan.target.record } : plan.target;
  if (move || ticked.length > 0) {
    const problem = await withBusy(io, "正在保存…", () => (move ? move.target.save(asFiles(next.next)) : plan.target.save(next.next)));
    if (problem !== undefined) {
      io.err(`✗ ${problem}`);
      if (move) await stay();
      return 1;
    }
  }
  await rememberSaved(sys, { ...dest, versions: (move ?? plan).target.versions }, remember);
  if (move) tellCopied(oldKit(), move.target, ticked, io);
  else if (ticked.length > 0) {
    const [saved, removed] = [ticked.filter((r) => r.type !== "gone"), ticked.filter((r) => r.type === "gone")];
    const looks = [...(saved.length > 0 ? [{ step: "保存到清单", lines: doneLines(saved) }] : []), ...(removed.length > 0 ? [{ step: "从清单删除", lines: doneLines(removed) }] : [])];
    io.out(savedText(ticked), looks[0]);
    if (looks[1]) io.screen?.step(looks[1].step), io.screen?.print(looks[1].lines.map((l) => paint(l)));
  } else if (!picked && twoWay && plan.rows.length > 0) io.out(`本机有 ${plan.rows.length} 项变化没有存到清单，运行 kp sync 选择`);
  if (pageShown && twoWay && !move && !join && picked!.local.size === 0) io.out("没有改动。", { end: "没有改动", tone: "idle" });
  // 免得以为已经完全一致
  if (open.length > 0) {
    const text = `! 还没有同步：${names(open)}（两边都改过，下次再选）`;
    io.out(text, { lines: [] });
    sync.closing.unshift(text);
  }
  if (plan.others > 0) {
    const text = `本机另外有 ${plan.others} 项没有存到清单，以后同步时按 h 可以选`;
    io.out(text, { lines: [] });
    sync.closing.push(text);
  }
  finishPage(code, open.length > 0);
  return idle === undefined ? code : idlePage(code);
}
