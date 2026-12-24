// 本机和清单比有哪些变化，怎样存到清单。
import { isDeepStrictEqual } from "node:util";
import {
  appName,
  formatManifest,
  formatStored,
  ownItems,
  parseManifest,
  parseSettings,
  readInitChoices,
  readSyncedSettings,
  removeFromSettings,
  sameAppIds,
  sameMajor,
  saveInitChoices,
  saveLastManifest,
  saveSyncedKit,
  saveSyncedSettings,
  saveVaultChoices,
  saveVaultsSeen,
  settingsRules,
  type KitContent,
  type KitItem,
  type StoredAppSettings,
  type Sys,
  type VaultSettings,
} from "@kitport/core";
import { names } from "./io.ts";
import { impliedChoices, kitFrom, type KitText, type Scans } from "./local-kit.ts";
import { isSame, mergeIntoRepo, notInKit, type MergedKit } from "./merge-local.ts";
import { changeNames, localChanges, type LocalChange } from "./push-view.ts";
import type { SaveTarget } from "./save-target.ts";
import { choiceIdOf, pickAsBefore, scannedItems, settingsName, type Choices } from "./scan-view.ts";
import { padTo } from "./screen.ts";
import type { RestoreRow } from "./settings-sync.ts";
import type { Join } from "./sync-input.ts";
import { localKey } from "./sync-rows.ts";
import { columnWidth } from "./views.ts";

/** 其他电脑删掉、没有加回的，以后也不加；只是换了版本的仍然接着同步 */
export const notKept = (deleted: MergedKit["deleted"]): Choices => Object.fromEntries(deleted.filter((d) => !d.replaced).map((d) => [d.id, false]));

/** 保存后要记下的，以后才看得出是哪边改的 */
interface Saved {
  choices: Choices;
  /** 合并过哪些 Obsidian 仓库 */
  vaults: VaultSettings[];
  /** 保存后整份清单 */
  kit: string;
  /** 其中本机存的 */
  mine: string;
  /** 这次发现卸载了、清单里还保留着的 */
  gone: KitItem[];
  removed: KitItem[];
  /** 哪些软件的设置和清单比较过；其他的记录不变 */
  apps: string[];
  /** 其中和清单一致的 */
  settings: StoredAppSettings[];
  /** 见 SyncedKit.later；第一次保存时没有 */
  later?: string[];
}

export async function rememberSaved(sys: Sys, target: SaveTarget, saved: Saved): Promise<void> {
  await saveInitChoices(sys, saved.choices);
  await saveVaultsSeen(sys, saved.vaults);
  await saveLastManifest(sys, target.ref);
  // 卸载过的只提示一次，但第一次 kp sync 时仍然不能默认装回来；重新装上的不算
  const own = parseManifest(saved.mine, "清单").manifest;
  const gone = [...new Set([...(target.record.gone ?? []), ...saved.gone.map((i) => `${i.kind}:${i.key}`)])].filter((id) => {
    const [kind, key] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
    return !Object.hasOwn(own?.[kind as "packages" | "runtimes" | "tools"] ?? {}, key);
  });
  // 只记本机保存的：其他电脑的设置还没还原到本机，记了以后就不会再还原
  const before = await readSyncedSettings(sys);
  const update = (old: StoredAppSettings[]) => [...removeFromSettings(old, saved.removed).filter((o) => !saved.apps.includes(o.app)), ...saved.settings];
  const records = update(before);
  if (before.length + records.length > 0) await saveSyncedSettings(sys, records);
  // 和清单一样的仓库算在用清单的设置：其他电脑以后改了，照常跟着更新
  const isUsed = (v: VaultSettings) => saved.settings.some((s) => settingsRules[s.app]?.vaults && isDeepStrictEqual(s.files, v.files));
  await saveVaultChoices(sys, saved.vaults.filter(isUsed).map((v) => v.path), true);
  await saveSyncedKit(sys, { place: target.syncedAs, kit: saved.kit, mine: saved.mine, settings: update(target.record.settings ?? []), ...(gone.length > 0 && { gone }), ...(target.record.synced && { synced: true }), ...(target.record.failed && { failed: target.record.failed }), ...(saved.later && { later: [...(target.record.later ?? []).filter((k) => k.startsWith("restore:")), ...saved.later] }), ...(target.versions && { versions: target.versions }) });
}

/** 本机的变化，和怎样存到清单 */
export interface LocalPlan {
  target: SaveTarget;
  rows: LocalChange[];
  /** 以前就没选的 */
  hidden: LocalChange[];
  /** 清单里有、本机没选的，可以从清单删除 */
  removable: LocalChange[];
  /** 其他电脑从清单删掉、本机还有的 */
  deleted: string[];
  losesComments: boolean;
  /** 从来没保存过的电脑，原来就有、没有存到清单的有几项 */
  others: number;
  /** 按勾选的合并；ticked 为空时什么都不改。seen：在页面上看过的（localKey），没勾的也记下来 */
  merge: (ticked: LocalChange[], seen: Set<string>) => { plan: MergedKit; remember: Saved };
}

const without = (choices: Choices, ids: string[]): Choices => Object.fromEntries(Object.entries(choices).filter(([id]) => !ids.includes(id)));
const hashOf = (value: unknown) => Bun.hash(JSON.stringify(value)).toString(36);
/** 没勾的一项记成什么：内容以后又变了，就算新的变化 */
export const laterRestore = (row: RestoreRow) => `restore:${row.key}#${hashOf(row.stored)}`;

/** 只看不改。target.record 是上次同步时的记录，later 是上次没勾的 */
export async function planLocalChanges(target: SaveTarget, scans: Scans, sys: Sys, join?: Join): Promise<LocalPlan | { error: string }> {
  const { file, settings: storedFile, record } = target;
  const old = file && parseManifest(file.text, "清单").manifest;
  const stored = storedFile ? parseSettings(storedFile.text) : [];
  const later = record.later ?? [];
  const items = scannedItems(scans.scan, scans.env, scans.settings);
  // 看不懂时下面合并会说明原因
  const missing = old && stored ? notInKit(items, old, stored).map((i) => i.id) : [];
  // 清单里是别的大版本，不算已经有
  const other = old ? scans.env.runtimes.filter((r) => old.runtimes[r.name]?.every((v) => !sameMajor(r.name, v, r.version))).map((r) => `runtime:${r.name}`) : [];
  const inKit = (id: string) => !missing.includes(id) && !other.includes(id);
  const saved = await readInitChoices(sys);
  const implied = Object.fromEntries(Object.entries(await impliedChoices(sys)).filter(([id]) => !id.startsWith("settings:") || stored?.some((s) => `settings:${s.app}` === id)));
  // 从清单装上的，以后本机升级、卸载了才认得出来。从来没保存过的电脑，原来就有的不列出来，免得一下子冒出很多
  const settled: Choices = { ...implied, ...saved, ...Object.fromEntries(items.filter((i) => saved?.[i.id] === undefined && (!saved || inKit(i.id))).map((i) => [i.id, inKit(i.id)])) };
  const fresh = pickAsBefore(scans.scan, scans.env, scans.settings, saved ? settled : implied).fresh.map((f) => f.id);
  const shown = saved ? [...fresh, ...later.filter((id) => items.some((i) => i.id === id) && !inKit(id))] : [];
  const optional = scannedItems({ ...scans.scan, apps: [] }, { ...scans.env, runtimes: [], tools: [] }, { ...scans.settings, apps: [] }).map((i) => i.id);
  const hidden = saved ? items.map((i) => i.id).filter((id) => settled[id] !== true && !inKit(id) && !shown.includes(id) && !optional.includes(id) && id !== "app:winget:github.cli") : [];
  const candidates: Choices = { ...settled, ...Object.fromEntries([...shown, ...hidden].map((id) => [id, true])) };

  const chosen = kitFrom(scans, candidates, sys, [...hidden, ...shown.filter((id) => !fresh.includes(id))]);
  const full = mergeIntoRepo(chosen, scans, target, { useMine: [], skip: [] });
  if ("error" in full) return full;
  if (!old || !stored) return { error: "看不懂清单" };
  const mine = parseManifest(chosen.kit, "清单").manifest!;
  const mySettings = (chosen.settings !== undefined && parseSettings(chosen.settings)) || [];
  const failed = record.failed ?? [];
  const nameOf = (g: KitItem) => `${g.kind}:${g.key.replace(/^(.+)@[^@]*$/, g.kind === "runtimes" ? "$1" : "$&")}`;
  // 没装成功的，不是用户卸载的
  const gone = full.gone.filter((g) => !failed.includes(nameOf(g)));
  const changesFor = (items: KitItem[]) =>
    localChanges(
      { kit: old, settings: stored },
      { kit: parseManifest(full.next.kit, "清单").manifest!, settings: (full.next.settings !== undefined && parseSettings(full.next.settings)) || [] },
      { conflicts: full.conflicts.map((c) => c.app), gone: items },
      scans.scan,
    );
  const all = changesFor(gone);
  // 只是补上其他系统的安装 ID，不是本机的变化
  const quiet = all.filter((r) => r.type === "updated" && r.key.startsWith("packages:") && r.ids.length > 0 && !missing.includes(r.ids[0]!)).map((r) => r.key);
  const laterKey = (r: LocalChange) => (r.type === "added" ? (r.ids[0] ?? r.key) : `${r.key}#${hashOf(mySettings.find((s) => `settings:${s.app}` === r.key)?.files ?? r.detail)}`);
  const visible = all.filter((r) => !quiet.includes(r.key));
  const isHidden = (r: LocalChange) => r.type === "added" && r.ids.some((id) => hidden.includes(id));
  const rows = visible.filter((r) => !isHidden(r)).map((r) => (r.type !== "gone" && later.includes(laterKey(r)) ? { ...r, on: false } : r));
  const extras = join ? onlyIn(join, { kit: old, settings: stored }, rows, record.base, (kind, key, kit) => items.some((i) => i.id === choiceIdOf(kind, key, kit, scans.scan))) : [];
  rows.push(...extras);
  const hiddenRows = visible.filter((r) => isHidden(r) && !extras.some((e) => e.key === r.key));
  const removable = changesFor(full.undecided.filter((i) => i.kind !== "settings" && !full.gone.some((g) => isSame(g, i)))).filter((r) => r.type === "gone");

  const merge = (ticked: LocalChange[], seen: Set<string>) => {
    const left = [...rows, ...hiddenRows].filter((r) => !ticked.includes(r));
    const skip = left.filter((r) => r.type !== "gone").map((r) => r.key);
    const removals = ticked.flatMap((r) => (r.type === "gone" ? r.items : []));
    const plan = mergeIntoRepo(chosen, scans, target, {
      useMine: ticked.filter((r) => r.type === "conflict").map((r) => r.key.slice("settings:".length)),
      skip: [...skip, ...quiet],
      removals,
    }) as MergedKit;
    // 软件从清单删掉了、本机还留着设置文件的：设置也删，而且不再当成本机要存的
    const orphans = removals.filter((i) => i.kind === "settings" && !plan.removed.some((o) => isSame(o, i)));
    if (orphans.length > 0 && plan.next.settings !== undefined) {
      plan.next.settings = formatStored(removeFromSettings(parseSettings(plan.next.settings)!, orphans));
      plan.synced.settings = removeFromSettings(plan.synced.settings, orphans);
      plan.removed = [...plan.removed, ...orphans];
    }
    if (join) plan.next = addFrom(plan.next, join.from, ticked.filter((r) => extras.includes(r)));
    const wasSeen = (r: LocalChange) => seen.has(localKey(r));
    const decided = seen.size > 0;
    const dropped = [
      ...rows.filter((r) => r.type === "gone" && (wasSeen(r) || ticked.includes(r))).flatMap((r) => r.items.map(nameOf)),
      ...left.filter((r) => r.type === "added").map((r) => r.key),
      ...(decided ? plan.changes.deleted.filter((d) => !d.replaced).map((d) => `${d.kind}:${d.key}`) : []),
    ];
    // 还没告诉用户的删除、没有存的，记录都不动，下次还看得出来
    const untouched = [...skip, ...(decided ? [] : plan.changes.deleted.map((d) => `${d.kind}:${d.key}`))].flatMap((key) => (key.startsWith("settings:") ? [key.slice("settings:".length)] : []));
    const apps = mySettings.map((s) => s.app).filter((app) => !untouched.includes(app));
    const own = ownItems(record.prior, mine, old, { skip: (kind, key) => skip.includes(`${kind}:${key}`), drop: (kind, key) => dropped.includes(`${kind}:${key}`) });
    const added = left.filter((r) => r.type === "added");
    // 没看过的新变化不记，下次还默认勾选
    const unseen = added.filter((r) => !isHidden(r) && !wasSeen(r) && !later.includes(laterKey(r))).flatMap((r) => r.ids);
    const remember: Saved = {
      choices: { ...without(candidates, [...orphans.map((i) => `settings:${i.key}`), ...unseen]), ...(decided && notKept(plan.deleted)), ...Object.fromEntries(added.flatMap((r) => r.ids.filter((id) => !unseen.includes(id)).map((id) => [id, false]))) },
      vaults: untouched.some((app) => settingsRules[app]?.vaults) ? [] : chosen.vaults,
      kit: plan.next.kit,
      mine: formatManifest(own),
      gone: rows.filter((r) => r.type === "gone" && wasSeen(r) && !ticked.includes(r)).flatMap((r) => r.items),
      removed: plan.removed,
      apps,
      settings: plan.synced.settings,
      later: left.filter((r) => r.type !== "gone" && r.type !== "conflict" && !isHidden(r) && !extras.includes(r) && (wasSeen(r) || later.includes(laterKey(r)))).map(laterKey),
    };
    return { plan, remember };
  };
  const others = saved ? 0 : fresh.filter((id) => !inKit(id)).length;
  return { target, rows, hidden: hiddenRows, removable, deleted: full.deleted.map((d) => d.name), losesComments: full.losesComments, others, merge };
}

/** 原来那份清单里有、新地方和本机都没有的。known：新地方上次有、现在没有了，是别处删掉的 */
function onlyIn({ from, had }: Join, now: { kit: KitContent; settings: StoredAppSettings[] }, rows: LocalChange[], known: KitContent | undefined, isInstalled: (kind: KitItem["kind"], key: string, kit: KitContent) => boolean): LocalChange[] {
  const kit = parseManifest(from.kit, "清单").manifest!;
  const { packages, runtimes, tools } = kit;
  const installed = (kind: KitItem["kind"], key: string) => isInstalled(kind, key, kit);
  const settings = (from.settings !== undefined && parseSettings(from.settings)) || [];
  const listed = (key: string) => rows.some((r) => r.key === key);
  const idsOf = (kit: KitContent) => Object.values(kit.packages).flatMap((p) => [p.winget, ...(p.winget ? sameAppIds(p.winget) : []), p.brew, p.cask]).flatMap((id) => id?.toLowerCase() ?? []);
  const taken = [...idsOf(now.kit), ...(known ? idsOf(known) : [])];
  const row = (item: KitItem, here: boolean, also: KitItem[] = []): LocalChange => ({ type: "added", key: `${item.kind}:${item.key}`, ids: [], items: [item, ...also], on: true, name: item.name, detail: here ? had : `${had}，本机没装` });
  const missing = settings.filter((s) => !now.settings.some((o) => o.app === s.app) && !listed(`settings:${s.app}`)).map((s): KitItem => ({ kind: "settings", key: s.app, name: `${settingsName({ app: s.app })} 的设置` }));
  const apps = Object.entries(packages)
    .filter(([key, p]) => !listed(`packages:${key}`) && ![p.winget, p.brew, p.cask].some((id) => id !== undefined && taken.includes(id.toLowerCase())))
    // 软件和它的设置一起存
    .map(([key, p]) => row({ kind: "packages", key, name: appName(key) }, installed("packages", key), missing.filter((s) => s.key === key)));
  const versions = Object.entries(runtimes).flatMap(([name, all]) => {
    const has = [...(now.kit.runtimes[name] ?? []), ...(known?.runtimes[name] ?? [])];
    const left = all.filter((v) => !has.some((o) => sameMajor(name, o, v)));
    return left.length > 0 && !listed(`runtimes:${name}`) ? [row({ kind: "runtimes", key: name, name: `${name} ${left.join("、")}`, detail: left.join(" ") }, installed("runtimes", name))] : [];
  });
  const commands = Object.keys(tools).filter((name) => now.kit.tools[name] === undefined && known?.tools[name] === undefined && !listed(`tools:${name}`)).map((name) => row({ kind: "tools", key: name, name: name.replace(/^[^:]+:/, "") }, installed("tools", name)));
  const alone = missing.filter((s) => !apps.some((a) => a.key === `packages:${s.key}`)).map((s) => ({ ...row(s, true), detail: had }));
  return [...apps, ...versions, ...commands, ...alone];
}

/** 把 rows 里的内容从原来那份清单原样加进去 */
function addFrom(next: KitText, from: KitText, rows: LocalChange[]): KitText {
  const items = rows.flatMap((r) => r.items);
  if (items.length === 0) return next;
  const [now, old] = [parseManifest(next.kit, "清单").manifest!, parseManifest(from.kit, "清单").manifest!];
  for (const { kind, key, detail = "" } of items) {
    if (kind === "packages") now.packages[key] = old.packages[key]!;
    if (kind === "tools") now.tools[key] = old.tools[key]!;
    if (kind === "runtimes") now.runtimes[key] = [...(now.runtimes[key] ?? []), ...detail.split(" ")];
  }
  const added = ((from.settings !== undefined && parseSettings(from.settings)) || []).filter((s) => items.some((i) => i.kind === "settings" && i.key === s.app));
  const settings = added.length > 0 ? formatStored([...((next.settings !== undefined && parseSettings(next.settings)) || []), ...added]) : next.settings;
  return { kit: formatManifest(now), ...(settings !== undefined && { settings }) };
}

/** 存好以后告诉用户存了什么 */
export function savedText(ticked: LocalChange[]): string {
  const [saved, removed] = [ticked.filter((r) => r.type !== "gone"), ticked.filter((r) => r.type === "gone")];
  return [
    ...(saved.length > 0 ? [`✓ 已保存到清单：${changeNames(saved)}`] : []),
    ...(removed.length > 0 ? [`✓ 已从清单删除：${names(removed.map((r) => r.name))}`] : []),
  ].join("\n");
}

/** 画面里一项一行，如「✓ node   20.11.0 → 20.12.0」 */
export function doneLines(rows: LocalChange[]): string[] {
  const width = columnWidth(rows.map((r) => r.name));
  return rows.map((r) => `✓ ${r.detail && r.type !== "gone" ? padTo(r.name, width) + r.detail : r.name}`);
}

/** 第一次存成文件时，接下来要用户做的；以后不再提 */
export function nextStep(target: SaveTarget, cloud: string | undefined): string[] {
  if (target.place !== "file") return [];
  return [cloud ? `清单在 ${target.label}，等 ${cloud} 同步完，再到另一台电脑运行 kp sync` : `下一步：把 ${target.label} 传到另一台电脑，在那里运行 kp sync`];
}
