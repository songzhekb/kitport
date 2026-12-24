// 把本机的内容合并进已有的清单，说明会改什么。
import {
  formatManifest,
  formatStored,
  mergeManifests,
  mergeSettings,
  ownershipOf,
  parseManifest,
  parseSettings,
  removeFromManifest,
  removeFromSettings,
  sameAppIds,
  type DeletedItem,
  type KitChanges,
  type KitContent,
  type KitItem,
  type SettingsConflict,
  type StoredAppSettings,
} from "@kitport/core";
import { names } from "./io.ts";
import type { ChosenKit, KitText, Scans } from "./local-kit.ts";
import type { SaveTarget } from "./save-target.ts";
import { choiceIdOf, pickAsBefore, presentOf, settingsName, type Fresh } from "./scan-view.ts";

/** 合并进已有清单时会改什么。更新和删除的找不回来，全部列出来 */
export function describeChanges({ added, updated }: KitChanges, removed: KitItem[]): string[] {
  return [
    ...(added.length > 0 ? [`新增 ${added.length} 项：${names(added)}`] : []),
    ...(updated.length > 0 ? [`更新 ${updated.length} 项：${updated.join("、")}`] : []),
    ...(removed.length > 0 ? [`从清单删除 ${removed.length} 项（所有电脑）：${itemNames(removed)}`] : []),
  ];
}

const itemNames = (items: KitItem[]) => items.map((i) => (i.kind === "settings" ? `${i.name} 的设置` : i.name)).join("、");

/** 没有改的，说明原因 */
export function describeUntouched({ newer, conflicts, settingsUpdated, deleted, gone }: Pick<MergedKit, "newer" | "conflicts" | "settingsUpdated" | "deleted" | "gone">): { text: string; warn?: boolean }[] {
  const appNames = (apps: string[]) => apps.map((app) => settingsName({ app })).join("、");
  const [also, only] = [newer.filter((a) => settingsUpdated.includes(a)), newer.filter((a) => !settingsUpdated.includes(a))];
  const open = conflicts.filter((c) => !c.used);
  const whole = open.filter((c) => c.items.length === 0 || !settingsUpdated.includes(c.app));
  return [
    ...(only.length > 0 ? [{ text: `清单里 ${appNames(only)} 的设置较新，运行 kp sync 取回` }] : []),
    ...(also.length > 0 ? [{ text: `其他电脑也改过 ${appNames(also)} 的设置，运行 kp sync 取回` }] : []),
    ...(whole.length > 0 ? [{ text: `清单里已有不同的 ${appNames(whole.map((c) => c.app))} 设置，没有改动`, warn: true }] : []),
    ...open.filter((c) => !whole.includes(c)).map((c) => ({ text: `${appNames([c.app])} 的 ${c.items.join("、")} 两边都改过，清单里的没有改动`, warn: true })),
    ...(deleted.length > 0 ? [{ text: `其他电脑已从清单删除：${names(deleted.map((d) => d.name))}，没有加回` }] : []),
    ...(gone.length > 0 ? [{ text: `本机已卸载：${itemNames(gone)}，清单里还保留着` }] : []),
  ];
}

export interface MergedKit {
  /** 清单里有、本机没选的，还没有选择删除 */
  undecided: KitItem[];
  /** 其中上次本机存过、现在已经卸载的 */
  gone: KitItem[];
  removed: KitItem[];
  next: KitText;
  changes: KitChanges;
  /** 清单里较新的设置 */
  newer: string[];
  conflicts: (SettingsConflict & { used: boolean })[];
  /** 哪些软件的设置有更新 */
  settingsUpdated: string[];
  /** 其他电脑从清单删掉、没有加回的；id 是 choices 的键 */
  deleted: (Pick<DeletedItem, "name" | "replaced"> & { id: string })[];
  fresh: Fresh[];
  /** 保存后要记下的 */
  synced: { mine: string; settings: StoredAppSettings[] };
  losesComments: boolean;
}

/** 用户在保存页另外选的 */
export interface Extra {
  /** 要从清单里删除的；还没有选过时没有 */
  removals?: KitItem[];
  /** 用本机的换掉清单里的 */
  useMine: string[];
  /** 双向时：这些不改，清单里保持原样（写法见 LocalChange.key）；只删 removals 里的，其他没选的都不算删除 */
  skip?: string[];
}

/** 把本机的内容合并进已有的清单，再去掉取消勾选的和另外选的；仓库里的看不懂时返回原因，不能覆盖 */
export function mergeIntoRepo(chosen: ChosenKit, { scan, env, settings: scanned }: Scans, target: SaveTarget, { removals = [], useMine, skip }: Extra): MergedKit | { error: string } {
  const unreadable = (file: string) => ({ error: `看不懂${target.place === "file" ? ` ${target.label} ` : `仓库里的 ${file}`}，没有保存。可能是新版 kp 保存的，运行 kp update 升级后再试；如果手动改过，请检查格式。` });
  const old = target.file ? parseManifest(target.file.text, "清单").manifest : { schemaVersion: 1, packages: {}, runtimes: {}, tools: {} };
  if (!old) return unreadable("kit.yaml");
  const oldSettings = target.settings ? parseSettings(target.settings.text) : [];
  if (!oldSettings) return unreadable("settings.json");
  const kit = parseManifest(chosen.kit, "清单").manifest!;
  const mine = (chosen.settings !== undefined && parseSettings(chosen.settings)) || [];
  const present = presentOf(scan, env, scanned);
  // 清单整份不在了，不能当成其他电脑逐项删掉的
  const { base, prior, known, priorSettings, settings: baseSettings } = target.file ? target.record : { priorSettings: [] };
  const idOf = (kind: KitItem["kind"], key: string) => choiceIdOf(kind, key, kit, scan) ?? `${kind}:${key}`;
  const addBack = (kind: KitItem["kind"], key: string) => chosen.addBack.includes(idOf(kind, key));

  const merged = mergeManifests(old, kit, { base, prior, known, addBack, skip: (kind, key) => skip?.includes(`${kind}:${key}`) === true });
  const settings = mergeSettings(oldSettings, mine, { base: baseSettings, sameKit: base !== undefined && target.settings !== undefined, addBack, skip: skip?.flatMap((key) => (key.startsWith("settings:") ? [key.slice("settings:".length)] : [])), partial: present.partial, useMine });
  const rest = [...merged.rest, ...settings.rest];
  const owners = new Map(merged.rest.map((i) => [i, ownershipOf(i, old, { prior, present: present.kit, mine: kit })]));
  const goneKit = merged.rest.filter((i) => owners.get(i) === "gone" && present.isGone(i));
  const removed = skip
    ? []
    : [
        ...merged.rest.filter((i) => owners.get(i) === "dropped"),
        ...settings.rest.filter((i) => priorSettings.includes(i.key) && present.settings.includes(i.key)),
      ];
  removed.push(...removals.filter((i) => rest.some((o) => isSame(o, i)) && !removed.some((o) => isSame(o, i))));
  const undecided = rest.filter((i) => !removed.some((o) => isSame(o, i)));
  // 软件卸载了，留在清单里的设置也算
  const gone = [...goneKit, ...settings.rest.filter((i) => priorSettings.includes(i.key) && !present.settings.includes(i.key) && goneKit.some((g) => g.kind === "packages" && g.key === i.key))].filter((i) => undecided.some((o) => isSame(o, i)));

  // 新发现的里面，上次同步时清单里有、现在没有的，也是其他电脑删掉的
  const missing = notInKit(pickAsBefore(scan, env, scanned, chosen.choices).fresh, old, oldSettings);
  const fresh = base ? notInKit(missing, base, baseSettings ?? []) : missing;
  const deleted = [
    ...[...merged.deleted, ...settings.deleted].map(({ kind, key, name, replaced }) => ({ id: idOf(kind, key), name, replaced })),
    ...missing.filter((f) => !fresh.includes(f)).map(({ id, name }) => ({ id, name })),
  ];
  const changed = (c: KitChanges) => c.added.length + c.updated.length > 0;
  // 没有变化的文件保持原样，不重新排版
  const rewrites = !target.file || changed(merged) || removed.some((i) => i.kind !== "settings");
  const rewritesSettings = changed(settings) || removed.some((i) => i.kind === "settings");
  // 被别的版本替换掉的运行环境本机还在用，仍然记着；其他删掉的不再算本机存的
  const notMine = (kind: KitItem["kind"], key: string) => merged.deleted.some((d) => d.kind === kind && d.key === key && !d.replaced);
  const keep = <T>(kind: KitItem["kind"], record: Record<string, T>) => Object.fromEntries(Object.entries(record).filter(([key]) => !notMine(kind, key)));
  return {
    undecided,
    gone,
    removed,
    next: {
      kit: rewrites ? formatManifest(removeFromManifest(merged.content, removed)) : target.file!.text,
      ...((target.settings || mine.length > 0) && { settings: rewritesSettings || !target.settings ? formatStored(removeFromSettings(settings.apps, removed)) : target.settings.text }),
    },
    changes: { added: [...merged.added, ...settings.added], updated: [...merged.updated, ...settings.updated], kept: merged.kept + settings.kept, rest, deleted: [...merged.deleted, ...settings.deleted] },
    newer: settings.newer,
    conflicts: settings.conflicts.map((c) => ({ ...c, used: useMine.includes(c.app) })),
    settingsUpdated: settings.updatedApps,
    deleted,
    fresh,
    synced: { mine: formatManifest({ packages: keep("packages", kit.packages), runtimes: keep("runtimes", kit.runtimes), tools: keep("tools", kit.tools) }), settings: settings.synced },
    losesComments: target.place === "github" && rewrites && /^\s*#|\s#/m.test(target.file?.text ?? ""),
  };
}

export const isSame = (a: KitItem, b: KitItem) => a.kind === b.kind && a.key === b.key;

/** 新发现的里面，清单里还没有的：可能是从其他电脑同步过来的 */
export function notInKit(fresh: Fresh[], kit: KitContent, stored: StoredAppSettings[]): Fresh[] {
  const ids = Object.values(kit.packages).flatMap((p) => [p.winget, ...(p.winget ? sameAppIds(p.winget) : []), p.brew, p.cask]).flatMap((id) => id?.toLowerCase() ?? []);
  return fresh.filter(({ kind, key }) => (kind === "packages" ? !ids.includes(key) : kind === "settings" ? !stored.some((s) => s.app === key) : !Object.hasOwn(kit[kind], key)));
}
