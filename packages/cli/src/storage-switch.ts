// 切换同步方式：换个地方存清单（文件、GitHub、别的账号）。
import {
  addVersion,
  bundlePlace,
  compareBundle,
  createKitRepo,
  currentAccount,
  DEFAULT_KIT_REPO_NAME,
  findDownloadedKits,
  findKitRepos,
  formatGitHubCheckResult,
  formatManifest,
  formatStored,
  inspectRepo,
  kitFilePath,
  parseManifest,
  parseSettings,
  readBundle,
  readSyncedKit,
  replaceKitFile,
  saveLastManifest,
  saveSyncedKit,
  switchGhAccount,
  type SyncedKit,
  type Sys,
} from "@kitport/core";
import { ensureGitHubReachable, setUpGitHubAccess, switchAccount, type NetCheckMemo } from "./github-access.ts";
import { pickKitRepo } from "./github-kit.ts";
import { chooseOne, withBusy, type CliIO } from "./io.ts";
import { FOUND_NEW, ownFile, tellFile } from "./kit-files.ts";
import { doneLines } from "./local-changes.ts";
import { describeKit, type KitText } from "./local-kit.ts";
import type { LocalChange } from "./push-view.ts";
import { chooseRepo, fileTargetAt, repoTarget, shortPath, type SaveTarget } from "./save-target.ts";
import type { Join, Moved, MoveKind, NewPlace } from "./sync-input.ts";
import { pickOne, type ChoiceRow } from "./views.ts";

/** 切换同步方式：选新的地方；选现在用的或按 q 时为 undefined。now 是现在的位置 */
export async function choosePlace(isFile: boolean, now: string, io: CliIO): Promise<MoveKind | undefined> {
  const using = `现在用的，${now}`;
  const rows: (ChoiceRow & { kind?: MoveKind })[] = isFile
    ? [{ name: "文件", detail: using }, { name: "GitHub", detail: "不用再传文件", kind: "github" }]
    : [{ name: "GitHub", detail: using }, { name: "文件", detail: "不用登录，要自己传文件", kind: "file" }, { name: "其他 GitHub 账号", detail: "", kind: "account" }];
  return (await pickOne(io.screen!, { title: "切换同步方式", rows, selected: rows[0]!, enter: () => "确定", quit: "返回" }))?.kind;
}

/** 登录并找到新的位置。sure：账号刚选过，不用再问。不换、不能换时为 undefined，原因已经说明 */
export async function findNewPlace(kind: MoveKind, last: string | undefined, memo: NetCheckMemo, sys: Sys, io: CliIO, sure = false): Promise<NewPlace | undefined> {
  if (kind === "file") return newFilePlace(sys, io);
  if (!(await withBusy(io, "正在检查网络…", () => ensureGitHubReachable(sys, memo, false)))) {
    io.err(formatGitHubCheckResult(memo.failure!, "kp sync"));
    return undefined;
  }
  if ((await setUpGitHubAccess("kp sync", "改用 GitHub 要登录", false, memo, sys, io)) !== undefined) return undefined;
  const { proxyUrl } = memo;
  const loginOf = async () => {
    const account = await currentAccount(sys, { proxyUrl });
    if (!account.ok) io.err(`✗ ${account.message}`);
    return account.ok ? account.login : undefined;
  };
  let login = await loginOf();
  if (login === undefined) return undefined;
  // 没有换成时换回这个账号
  memo.login ??= login;
  /** 换账号；没有换成时为 false */
  const change = async () => {
    const before = login!;
    await switchAccount(before, proxyUrl, sys, io);
    login = await loginOf();
    if (login === undefined || login === before) return false;
    memo.switched = true;
    return true;
  };
  if (kind === "account" && !(await change())) return undefined;
  let known = sure || kind === "account" || memo.justLoggedIn === true;
  const existing = (name: string, moved: Moved): NewPlace => {
    io.out(`✓ 找到你的清单 ${name}`, { step: "读取清单", detail: name });
    return { moved, address: `github:${name}`, source: name };
  };
  for (;;) {
    const found = await withBusy(io, "正在查找你的清单…", () => findKitRepos(sys, { proxyUrl }));
    if (!found.ok) {
      io.err(`✗ ${found.message}`);
      return undefined;
    }
    const moved: Moved = kind === "account" || sure ? { end: `已改用 ${login} 的 GitHub` } : { end: "已改用 GitHub" };
    const repos = found.repos.filter((r) => `github:${r.fullName}`.toLowerCase() !== last?.toLowerCase());
    let name = DEFAULT_KIT_REPO_NAME;
    if (repos.length > 0) {
      const picked = await pickKitRepo(repos, !known, undefined, io);
      if (!picked) return undefined;
      if (picked === "switch") {
        if (!(await change())) return undefined;
        known = true;
        continue;
      }
      name = picked.fullName;
    } else if (!known) {
      // 电脑上原来登录的可能是别的账号，不能悄悄在那里建仓库
      const rows = [{ name: login!, other: false }, { name: "其他 GitHub 账号", other: true }];
      const row = await chooseOne("存到哪个 GitHub 账号？", rows, rows[0]!, "下一步", io);
      if (!row) return undefined;
      known = true;
      if (row.other) {
        if (!(await change())) return undefined;
        continue;
      }
    }
    if (repos.length > 0) {
      const res = await withBusy(io, "正在查看 GitHub 上的仓库…", () => inspectRepo(sys, name, { proxyUrl }));
      if (!res.ok || res.info.status !== "kitport") {
        io.err(`✗ ${res.ok ? `${name} 是公开的，不能用来保存清单。请先在 GitHub 上改为私有` : res.message}`);
        return undefined;
      }
      const { file, settings } = res.info;
      return file ? existing(name, moved) : { moved, target: await repoTarget({ fullName: name, settings }, proxyUrl, sys) };
    }
    const repo = await chooseRepo(login!, name, proxyUrl, sys, io);
    if (!repo) return undefined;
    if (repo.file) return existing(repo.fullName, moved);
    return { moved, target: await repoTarget(repo, proxyUrl, sys, () => createKitRepo(sys, { name: repo.name, proxyUrl })) };
  }
}

async function newFilePlace(sys: Sys, io: CliIO): Promise<NewPlace | undefined> {
  // 另一台先改用文件、传过来的
  for (const { path, bundle } of await findDownloadedKits(sys)) {
    const known = await readSyncedKit(sys, bundlePlace(bundle));
    if (!compareBundle(bundle, known?.versions).isNew) continue;
    tellFile(path, bundle, io, FOUND_NEW);
    const own = await ownFile(path, undefined, sys);
    return { moved: { end: "已改用文件", detail: await shortPath(own, sys) }, address: path, source: bundle, own };
  }
  const path = await kitFilePath(sys);
  const old = await readBundle(sys, path);
  if (old === "newer") {
    io.err(`✗ ${await shortPath(path, sys)} 是新版 kp 保存的，运行 kp update 升级后再试。`);
    return undefined;
  }
  const known = old && (await readSyncedKit(sys, bundlePlace(old)));
  // 以前用文件时留下的：里面有别的内容时先备份再换
  const target = await fileTargetAt(path, old, old && addVersion(known?.versions, old), sys, replaceKitFile);
  return { moved: { end: "已改用文件", detail: target.label }, target };
}

/** 清单文件里是 JSON；存到仓库时和平时一样写成 kit.yaml、settings.json */
export const asFiles = ({ kit, settings }: KitText): KitText => ({ kit: formatManifest(parseManifest(kit, "清单").manifest!), ...(settings !== undefined && { settings: formatStored(parseSettings(settings) ?? []) }) });

const describeText = ({ kit, settings }: KitText) => describeKit(parseManifest(kit, "清单").manifest!, settings);

/** 换不成时：账号换过就换回去，仍然用原来的地方 */
export async function stayPut(login: string | undefined, memo: NetCheckMemo, sys: Sys, io: CliIO): Promise<void> {
  if (login !== undefined && memo.switched) {
    const now = await currentAccount(sys, { proxyUrl: memo.proxyUrl });
    if (now.ok && now.login !== login && (await switchGhAccount(sys, login)) === undefined) memo.switched = false;
  }
  io.out("没有换地方，仍然用原来的清单。", { end: "没有换地方", detail: "仍然用原来的清单", tone: "idle" });
}

/** 新地方还没有清单、也没有别的变化要存：整份存过去，同步的记录也带过去 */
export async function copyKit(from: KitText, record: SyncedKit, { target, moved }: NewPlace & { target: SaveTarget }, sys: Sys, io: CliIO): Promise<boolean> {
  const problem = await withBusy(io, "正在保存…", () => target.save(asFiles(from)));
  if (problem !== undefined) {
    io.err(`✗ ${problem}`);
    return false;
  }
  const { versions: _, ...rest } = record;
  await saveSyncedKit(sys, { ...rest, place: target.syncedAs, kit: from.kit, ...(target.versions && { versions: target.versions }) });
  await saveLastManifest(sys, target.ref);
  tellCopied(from, target, [], io);
  tellMoved(moved, false, [], io);
  return true;
}

/** 整份存过去的那一步；ticked 是同时存的本机变化 */
export function tellCopied(from: KitText, target: SaveTarget, ticked: LocalChange[], io: CliIO): void {
  const isFile = target.place === "file";
  const lines = [`✓ ${isFile ? "GitHub 上的清单" : "原来的清单"}   ${describeText(from)}`, ...doneLines(ticked.filter((r) => r.type !== "gone"))];
  io.out(lines.join("\n"), { step: isFile ? "保存成文件" : "保存到 GitHub", detail: isFile ? undefined : target.name, lines });
}

export function tellMoved({ end, detail }: Moved, left: boolean, lines: string[], io: CliIO): void {
  io.out([`✓ ${end}${detail === undefined ? "" : `：${detail}`}`, ...lines].join("\n"), { end: left ? `${end}，还有几项没有处理` : end, detail, tone: left ? "warn" : "ok", lines });
}

/** 原来那份清单里、本机以前没装或卸载过的；没装成功的除外 */
export function declinedIn({ from, record }: Join): string[] {
  const { packages, runtimes, tools } = parseManifest(from.kit, "清单").manifest!;
  const all = [...Object.keys(packages).map((k) => `packages:${k}`), ...Object.keys(runtimes).map((k) => `runtimes:${k}`), ...Object.keys(tools).map((k) => `tools:${k}`)];
  return [...new Set([...all, ...(record?.gone ?? [])])].filter((k) => !record?.failed?.includes(k));
}
