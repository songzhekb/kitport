// 把本机选好的内容合并进仓库里已有的清单。和上次同步时的比较，看出是哪边改的：只改本机改过的，别的电脑改的不动。
import { appName, isSameApp } from "./apps.ts";
import { versionMatches } from "./apply.ts";
import { stripVendor } from "./check.ts";
import type { Manifest, PackageSpec } from "./manifest.ts";
import type { ManifestContent } from "./manifest-writer.ts";
import { compareVersions } from "./self-update.ts";
import { isObject, settingsRules } from "./settings.ts";
import type { StoredAppSettings } from "./settings-file.ts";

/** 清单里的一项 */
export interface KitItem {
  kind: "packages" | "runtimes" | "tools" | "settings";
  key: string;
  name: string;
  detail?: string;
}

/** 其他电脑已经从清单删掉、本机还有的：没有加回 */
export interface DeletedItem {
  kind: KitItem["kind"];
  /** 本机清单里的键；运行环境是名称 */
  key: string;
  name: string;
  /** 运行环境：清单里换成了别的版本 */
  replaced?: boolean;
}

export interface KitChanges {
  /** 仓库里没有、这次加上的 */
  added: string[];
  /** 仓库里有、内容不同，换成本机的 */
  updated: string[];
  /** 仓库里原来有、没有变化的项数 */
  kept: number;
  /** 仓库里有、这次没选的 */
  rest: KitItem[];
  deleted: DeletedItem[];
}

/** 设置项的先后顺序不算内容；列表的顺序算（如运行环境第一个是默认版本） */
const sortKeys = (_: string, v: unknown) => (isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
const same = (a: unknown, b: unknown) => JSON.stringify(a, sortKeys) === JSON.stringify(b, sortKeys);
const shortName = (name: string) => name.replace(/^[^:]+:/, "");
const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined => (record && Object.hasOwn(record, key) ? record[key] : undefined);

/** 用同一个安装 ID 的就是同一个软件：手写的清单里名称可能不一样 */
function samePackage(packages: Record<string, PackageSpec>, id: string, spec: PackageSpec): string {
  if (Object.hasOwn(packages, id)) return id;
  const sameId = (p: PackageSpec) => isSameApp(p.winget, spec.winget) || (["brew", "cask"] as const).some((k) => p[k] !== undefined && p[k]!.toLowerCase() === spec[k]?.toLowerCase());
  return Object.keys(packages).find((key) => sameId(packages[key]!)) ?? id;
}
const findPackage = (packages: Record<string, PackageSpec> | undefined, id: string, spec: PackageSpec) => packages && own(packages, samePackage(packages, id, spec));
/** a 里已经有 b 的全部安装 ID。同一个软件的不同 ID 算一样，几台电脑不会来回改 */
const includesIds = (a: PackageSpec, b: PackageSpec) => Object.entries(b).every(([k, v]) => (k === "winget" && isSameApp(a.winget, v)) || a[k as keyof PackageSpec]?.toLowerCase() === v.toLowerCase());

/** 次版本之间就可能不兼容、常常要并存的 */
const MINOR_MATTERS = ["python", "ruby", "php"];

/** 属于哪个大版本：node 18 和 20 要并存，20.11 和 20.12 是同一个的新旧版本 */
const majorOf = (runtime: string, version: string) =>
  stripVendor(version).split(".").slice(0, MINOR_MATTERS.includes(runtime) ? 2 : 1).join(".");
export const sameMajor = (runtime: string, a: string, b: string) => majorOf(runtime, a) === majorOf(runtime, b);

/** 清单里写 20 时，20.11.0 也符合 */
const covers = (wanted: string, version: string) => versionMatches(wanted, { version, installed: true, active: true });
/** 清单里的已经符合，或比本机的新：不改，不降级 */
const upToDate = (inKit: string, version: string) => covers(inKit, version) || compareVersions(stripVendor(inKit), stripVendor(version)) > 0;

const runtimeKey = (name: string, version: string) => `${name}@${version}`;

export type KitContent = Pick<Manifest, "packages" | "runtimes" | "tools">;

export interface MergeOptions {
  /** 上次同步时整份清单的内容；第一次时没有 */
  base?: KitContent;
  /** 其中由本机存进去的 */
  prior?: KitContent;
  /** 更早一次同步时的清单：base 已经换成刚还原的那份时，靠它认出其他电脑删掉的 */
  known?: KitContent;
  /** 用户明确要加回的：其他电脑删掉了也加 */
  addBack?: (kind: KitItem["kind"], key: string) => boolean;
  /** 这次不改的：清单里保持原样，也不算没选。key 是清单里的键，运行环境是名称 */
  skip?: (kind: KitItem["kind"], key: string) => boolean;
}

export function mergeManifests(old: KitContent & Pick<Manifest, "extends">, mine: KitContent, { base, prior, known, addBack = () => false, skip = () => false }: MergeOptions = {}): { content: ManifestContent } & KitChanges {
  const added: string[] = [];
  const updated: string[] = [];
  const rest: KitItem[] = [];
  const deleted: DeletedItem[] = [];
  const records = [prior, base, known].filter((r) => r !== undefined);
  /** 清单里原来有几项变了 */
  let changed = 0;

  const packages = { ...old.packages };
  const touched = new Set<string>();
  for (const [name, spec] of Object.entries(mine.packages)) {
    const key = samePackage(old.packages, name, spec);
    const before = own(old.packages, key);
    if (skip("packages", key)) {
      touched.add(key);
      continue;
    }
    if (!before) {
      if (!addBack("packages", name) && records.some((r) => findPackage(r.packages, name, spec))) deleted.push({ kind: "packages", key: name, name: appName(name) });
      else {
        packages[key] = spec;
        added.push(appName(key));
      }
      continue;
    }
    touched.add(key);
    const unchanged = records.some((r) => {
      const known = findPackage(r.packages, name, spec);
      return known && includesIds(known, spec);
    });
    // 其他系统的安装 ID 保留。固定顺序，内容一样时不会被当成有变化
    if (unchanged || includesIds(before, spec)) continue;
    packages[key] = { ...before, ...spec };
    updated.push(appName(key));
    changed++;
  }
  for (const [key, spec] of Object.entries(old.packages)) if (!touched.has(key)) rest.push({ kind: "packages", key, name: appName(key), detail: spec.winget ?? spec.brew ?? spec.cask });

  const tools = { ...old.tools };
  for (const [name, version] of Object.entries(mine.tools)) {
    if (skip("tools", name)) continue;
    const before = own(old.tools, name);
    if (before === undefined) {
      if (!addBack("tools", name) && records.some((r) => own(r.tools, name) !== undefined)) deleted.push({ kind: "tools", key: name, name: shortName(name) });
      else {
        tools[name] = version;
        added.push(`${shortName(name)} ${version}`);
      }
      continue;
    }
    const last = own(prior?.tools, name) ?? own(base?.tools, name);
    if ((last !== undefined && covers(last, version)) || upToDate(before, version)) continue;
    tools[name] = version;
    updated.push(`${shortName(name)} ${before} → ${version}`);
    changed++;
  }
  for (const [key, detail] of Object.entries(old.tools)) if (!Object.hasOwn(mine.tools, key)) rest.push({ kind: "tools", key, name: shortName(key), detail });

  const runtimes = { ...old.runtimes };
  const used = new Set<string>();
  for (const [name, versions] of Object.entries(mine.runtimes)) {
    if (skip("runtimes", name)) for (const v of own(old.runtimes, name) ?? []) used.add(runtimeKey(name, v));
    else for (const version of versions) mergeRuntime(name, version, versions);
  }
  for (const [name, versions] of Object.entries(old.runtimes)) {
    for (const v of versions) if (!used.has(runtimeKey(name, v))) rest.push({ kind: "runtimes", key: runtimeKey(name, v), name: `${name} ${v}` });
  }

  /** 大版本相同的更新，不同的并存。本机从 20 换成 22 时去掉自己存的 20，22 放第一位（默认版本） */
  function mergeRuntime(name: string, version: string, all: string[]): void {
    const list = own(runtimes, name) ?? [];
    const mineBefore = own(prior?.runtimes, name);
    const last = mineBefore ?? own(base?.runtimes, name) ?? [];
    const at = list.includes(version) ? list.indexOf(version) : list.findIndex((v) => sameMajor(name, v, version));
    const inKit = list[at];
    const kept = last.some((v) => sameMajor(name, v, version));
    // 其他电脑也可能在用的小版本不同，不算自己存的
    const replaced = kept ? [] : (mineBefore ?? []).filter((v) => list.includes(v) && v !== inKit && !all.some((m) => sameMajor(name, m, v)));
    if (replaced.length > 0) {
      const now = inKit !== undefined && upToDate(inKit, version) ? inKit : version;
      runtimes[name] = [now, ...list.filter((v) => v !== inKit && !replaced.includes(v))];
      updated.push(`${name} ${replaced.join("、")} → ${now}`);
      for (const v of [...replaced, ...(inKit !== undefined ? [inKit] : [])]) used.add(runtimeKey(name, v));
      changed += replaced.length + (inKit !== undefined && now !== inKit ? 1 : 0);
      return;
    }
    if (inKit === undefined) {
      const seen = records.some((r) => own(r.runtimes, name)?.some((v) => sameMajor(name, v, version)));
      if (seen && !addBack("runtimes", name)) {
        deleted.push({ kind: "runtimes", key: name, name: `${name} ${version}`, ...(list.length > 0 && { replaced: true }) });
        return;
      }
      runtimes[name] = [...list, version];
      added.push(`${name} ${version}`);
      return;
    }
    used.add(runtimeKey(name, inKit));
    if (last.some((v) => covers(v, version)) || upToDate(inKit, version)) return;
    runtimes[name] = list.with(at, version);
    updated.push(`${name} ${inKit} → ${version}`);
    changed++;
  }

  const total = Object.keys(old.packages).length + Object.keys(old.tools).length + Object.values(old.runtimes).flat().length;
  return { content: { ...(old.extends !== undefined && { extends: old.extends }), packages, runtimes, tools }, added, updated, kept: total - changed, rest, deleted };
}

/** 清单里没选的一项和本机的关系：gone 上次本机存过、现在没有了；dropped 上次存过、这次取消勾选；other 其他电脑存的，或本机没存过 */
export function ownershipOf(item: KitItem, old: KitContent, { prior, present, mine }: { prior?: KitContent; present: KitContent; mine: KitContent }): "gone" | "dropped" | "other" {
  if (!prior || item.kind === "settings") return "other";
  if (item.kind === "runtimes") {
    const at = item.key.lastIndexOf("@");
    const [name, version] = [item.key.slice(0, at), item.key.slice(at + 1)];
    // 还在用这个运行环境，只是版本不同：是其他电脑的
    if (Object.hasOwn(mine.runtimes, name) || !own(prior.runtimes, name)?.some((v) => sameMajor(name, v, version))) return "other";
    return Object.hasOwn(present.runtimes, name) ? "dropped" : "gone";
  }
  const has = (content: KitContent) => (item.kind === "tools" ? Object.hasOwn(content.tools, item.key) : findPackage(content.packages, item.key, old.packages[item.key]!) !== undefined);
  return !has(prior) ? "other" : has(present) ? "dropped" : "gone";
}

/** 和上次比，清单里哪些项变了。key 是清单里的键，运行环境是名称；from 为空时是新加的 */
export interface ChangedItem {
  kind: "packages" | "runtimes" | "tools";
  key: string;
  /** 软件没有版本 */
  from?: string;
  to?: string;
  added: boolean;
}

export function changedItems(old: KitContent, next: KitContent): ChangedItem[] {
  const entries = <T>(kind: "packages" | "tools") => Object.entries(next[kind] as Record<string, T>).filter(([key, value]) => !same(own(old[kind] as Record<string, T>, key), value));
  return [
    ...entries<PackageSpec>("packages").map(([key]) => ({ kind: "packages" as const, key, added: !Object.hasOwn(old.packages, key) })),
    ...Object.entries(next.runtimes).flatMap(([key, versions]) => {
      const before = own(old.runtimes, key) ?? [];
      const [from, to] = [before.filter((v) => !versions.includes(v)), versions.filter((v) => !before.includes(v))];
      if (from.length + to.length === 0) return [];
      return [{ kind: "runtimes" as const, key, added: from.length === 0, ...(from.length > 0 && { from: from.join("、") }), to: to.join("、") || versions[0]! }];
    }),
    ...entries<string>("tools").map(([key, to]) => ({ kind: "tools" as const, key, added: !Object.hasOwn(old.tools, key), from: own(old.tools, key), to })),
  ];
}

/**
 * 以后算本机存进清单的有哪些：这次选的，加上原来就有、现在说不准的（如没扫描出来）。
 * skip 的仍然记原来的样子，下次还能看出变了；drop 的不再算。key 都是清单 kit 里的键，运行环境是名称
 */
export function ownItems(prior: KitContent | undefined, mine: KitContent, kit: KitContent, { skip, drop }: Record<"skip" | "drop", (kind: ChangedItem["kind"], key: string) => boolean>): KitContent {
  const keep = <T>(kind: ChangedItem["kind"], before: Record<string, T>, now: Record<string, T>, keyOf: (key: string, value: T) => string, inNow: (key: string, value: T) => boolean): Record<string, T> => ({
    ...Object.fromEntries(Object.entries(before).filter(([key, value]) => {
      const at = keyOf(key, value);
      return Object.hasOwn(kit[kind], at) && !drop(kind, at) && (skip(kind, at) || !inNow(key, value));
    })),
    ...Object.fromEntries(Object.entries(now).filter(([key, value]) => !skip(kind, keyOf(key, value)) && !drop(kind, keyOf(key, value)))),
  });
  const before = prior ?? { packages: {}, runtimes: {}, tools: {} };
  const byKey = (key: string) => key;
  return {
    packages: keep("packages", before.packages, mine.packages, (key, spec) => samePackage(kit.packages, key, spec), (key, spec) => findPackage(mine.packages, key, spec) !== undefined),
    runtimes: keep("runtimes", before.runtimes, mine.runtimes, byKey, (key) => Object.hasOwn(mine.runtimes, key)),
    tools: keep("tools", before.tools, mine.tools, byKey, (key) => Object.hasOwn(mine.tools, key)),
  };
}

const target = (a: { app: string }) => a.app;
export const settingsLabel = (a: { app: string; vault?: string }) => `${appName(a.app)}${a.vault === undefined ? "" : `（仓库 ${a.vault}）`}`;

export interface SettingsConflict {
  app: string;
  /** 两边都改过的设置项；没有上次的记录可以比较时为空 */
  items: string[];
}

export interface SettingsMergeOptions {
  /** 上次同步时的设置 */
  base?: StoredAppSettings[];
  /** base 是和这份清单同步的：清单里没有了，就是其他电脑删的 */
  sameKit?: boolean;
  addBack?: MergeOptions["addBack"];
  /** 这次不改的软件：清单里保持原样，也不记成已同步 */
  skip?: string[];
  /** 本机有的设置文件读不了：少了的文件不算删除 */
  partial?: boolean;
  /** 有冲突时用本机的 */
  useMine?: string[];
}

export interface SettingsChanges extends KitChanges {
  /** updated 是哪些软件 */
  updatedApps: string[];
  /** 清单里有本机还没有的改动，要 kp sync 取回 */
  newer: string[];
  /** 包括 useMine 里的 */
  conflicts: SettingsConflict[];
  /** 合并后本机要记下的「上次同步时的设置」。清单里较新的、有冲突的不记成清单的样子，以后 kp sync 才看得出来 */
  synced: StoredAppSettings[];
}

interface Merged {
  value: unknown;
  /** 以后用来比较的：本机现在的；有冲突的仍然是上次的 */
  base: unknown;
}

/** 三份比较，undefined 是没有；只有一边改过的用改过的，两边都改过的保留清单里的 */
function mergeValue(mine: unknown, theirs: unknown, base: unknown, depth: number, conflict: (path: string[]) => void, useMine: boolean, path: string[] = []): Merged {
  if (same(mine, theirs) || same(mine, base)) return { value: theirs, base: mine };
  if (same(theirs, base)) return { value: mine, base: mine };
  if (depth > 0 && isObject(mine) && isObject(theirs)) {
    const keys = [...new Set([...Object.keys(theirs), ...Object.keys(mine)])];
    const last = isObject(base) ? base : {};
    const parts = keys.map((key) => [key, mergeValue(own(mine, key), own(theirs, key), own(last, key), depth - 1, conflict, useMine, [...path, key])] as const);
    const collect = (side: keyof Merged) => Object.fromEntries(parts.flatMap(([key, m]) => (m[side] === undefined ? [] : [[key, m[side]]])));
    return { value: collect("value"), base: collect("base") };
  }
  conflict(path);
  return useMine ? { value: mine, base: mine } : { value: theirs, base };
}

/** 如「terminal > dock」；整份同步的文件写成「快捷键」 */
function itemLabel(app: string, [file, ...keys]: string[]): string {
  const rule = own(own(settingsRules, app)?.files, file!);
  return rule?.whole || keys.length === 0 ? (rule?.label ?? file!) : keys.map((k) => rule?.names?.[k] ?? k).join(" > ");
}

/** 本机的放进 into，按软件对应 */
export function mergeSettings(into: StoredAppSettings[], mine: StoredAppSettings[], { base = [], sameKit = false, addBack = () => false, skip = [], partial = false, useMine = [] }: SettingsMergeOptions = {}): { apps: StoredAppSettings[] } & SettingsChanges {
  const apps = [...into];
  const result: SettingsChanges = { added: [], updated: [], updatedApps: [], kept: 0, rest: [], deleted: [], newer: [], conflicts: [], synced: [] };
  for (const local of mine) {
    const { app } = local;
    if (skip.includes(app)) continue;
    const label = `${appName(app)} 的设置`;
    const at = apps.findIndex((a) => a.app === app);
    const theirs = apps[at];
    const last = base.find((a) => a.app === app);
    if (!theirs) {
      if (last && sameKit && !addBack("settings", app)) result.deleted.push({ kind: "settings", key: app, name: label });
      else {
        apps.push(local);
        result.added.push(label);
        result.synced.push(local);
      }
      continue;
    }
    const files = { ...local.files };
    if (partial && last) for (const [name, content] of Object.entries(last.files)) files[name] ??= content;
    const items = new Set<string>();
    const merged: Merged = last
      ? mergeValue(files, theirs.files, last.files, 3, (path) => items.add(itemLabel(app, path)), useMine.includes(app))
      : same(files, theirs.files) || useMine.includes(app)
        ? { value: partial ? { ...theirs.files, ...files } : files, base: files }
        : { value: theirs.files, base: undefined };
    if (items.size > 0 || (!last && !same(files, theirs.files))) result.conflicts.push({ app, items: [...items] });
    else if (!same(merged.value, files)) result.newer.push(app);
    const next = same(merged.value, theirs.files) ? theirs : { ...(same(merged.value, files) ? local : theirs), files: merged.value as Record<string, unknown> };
    if (next !== theirs) {
      apps[at] = next;
      result.updated.push(label);
      result.updatedApps.push(app);
    }
    // 和清单一样时连写法也记成一样的
    if (merged.base !== undefined) result.synced.push(same(merged.base, next.files) ? next : { ...local, files: merged.base as Record<string, unknown> });
  }
  result.kept = into.length - result.updated.length;
  result.rest = into.filter((a) => !mine.some((m) => m.app === a.app)).map((a) => ({ kind: "settings", key: a.app, name: settingsLabel(a) }));
  return { apps, ...result };
}

const without = <T>(record: Record<string, T>, items: KitItem[], kind: KitItem["kind"]): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !items.some((i) => i.kind === kind && i.key === key)));

export const removeFromManifest = (content: ManifestContent, items: KitItem[]): ManifestContent => ({
  ...content,
  packages: without(content.packages, items, "packages"),
  runtimes: Object.fromEntries(
    Object.entries(content.runtimes).flatMap(([name, versions]) => {
      const left = versions.filter((v) => !items.some((i) => i.kind === "runtimes" && i.key === runtimeKey(name, v)));
      return left.length > 0 ? [[name, left]] : [];
    }),
  ),
  tools: without(content.tools, items, "tools"),
});

export const removeFromSettings = (apps: StoredAppSettings[], items: KitItem[]): StoredAppSettings[] =>
  apps.filter((a) => !items.some((i) => i.kind === "settings" && i.key === target(a)));
