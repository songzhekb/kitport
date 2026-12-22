// 把本机选好的内容合并进仓库里已有的清单：同一项以本机为准，仓库里有、这次没选的由调用方决定留不留。
import { appName } from "./apps.ts";
import { stripVendor } from "./check.ts";
import type { Manifest, PackageSpec } from "./manifest.ts";
import type { ManifestContent } from "./manifest-writer.ts";
import { isObject } from "./settings.ts";
import type { StoredAppSettings } from "./settings-file.ts";

/** 清单里的一项 */
export interface KitItem {
  kind: "packages" | "runtimes" | "tools" | "settings";
  key: string;
  name: string;
  detail?: string;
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
}

/** 设置项的先后顺序不算内容；列表的顺序算（如运行环境第一个是默认版本） */
const sortKeys = (_: string, v: unknown) => (isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
const same = (a: unknown, b: unknown) => JSON.stringify(a, sortKeys) === JSON.stringify(b, sortKeys);
const shortName = (name: string) => name.replace(/^[^:]+:/, "");

/** 用同一个安装 ID 的就是同一个软件：手写的清单里名称可能不一样 */
function samePackage(packages: Record<string, PackageSpec>, id: string, spec: PackageSpec): string {
  if (Object.hasOwn(packages, id)) return id;
  const sameId = (p: PackageSpec) => (["winget", "brew", "cask"] as const).some((k) => p[k] !== undefined && p[k]!.toLowerCase() === spec[k]?.toLowerCase());
  return Object.keys(packages).find((key) => sameId(packages[key]!)) ?? id;
}

/** 次版本之间就可能不兼容、常常要并存的 */
const MINOR_MATTERS = ["python", "ruby", "php"];

/** 属于哪个大版本：node 18 和 20 要并存，20.11 和 20.12 是同一个的新旧版本 */
const majorOf = (runtime: string, version: string) =>
  stripVendor(version).split(".").slice(0, MINOR_MATTERS.includes(runtime) ? 2 : 1).join(".");

const runtimeKey = (name: string, version: string) => `${name}@${version}`;

type Content = Pick<Manifest, "packages" | "runtimes" | "tools">;

export function mergeManifests(old: Content & Pick<Manifest, "extends">, mine: Content): { content: ManifestContent } & KitChanges {
  const added: string[] = [];
  const updated: string[] = [];
  const rest: KitItem[] = [];
  let total = 0;
  const merge = <T>(from: Record<string, T>, into: Record<string, T>, options: { key?: (name: string, value: T) => string; combine?: (a: T, b: T) => T; label: (name: string, now: T, before?: T) => string; item: (name: string, value: T) => KitItem }) => {
    const result = { ...into };
    const touched = new Set<string>();
    for (const [name, value] of Object.entries(from)) {
      const key = options.key?.(name, value) ?? name;
      touched.add(key);
      const before = Object.hasOwn(into, key) ? into[key] : undefined;
      const next = before !== undefined && options.combine ? options.combine(before, value) : value;
      result[key] = next;
      if (before === undefined) added.push(options.label(key, next));
      else if (!same(before, next)) updated.push(options.label(key, next, before));
    }
    total += Object.keys(into).length;
    rest.push(...Object.entries(into).flatMap(([name, value]) => (touched.has(name) ? [] : [options.item(name, value)])));
    return result;
  };
  const change = (now: string, before?: string) => (before === undefined ? now : `${before} → ${now}`);
  /** 大版本相同的换成本机的，不同的都保留；新加的排在后面，不改变原来的默认版本（第一个） */
  const mergeRuntimes = () => {
    const result = { ...old.runtimes };
    const touched = new Set<string>();
    for (const [name, versions] of Object.entries(mine.runtimes)) {
      for (const version of versions) {
        const list = Object.hasOwn(result, name) ? result[name]! : [];
        const at = list.includes(version) ? list.indexOf(version) : list.findIndex((v) => majorOf(name, v) === majorOf(name, version));
        if (at < 0) added.push(`${name} ${version}`);
        else {
          touched.add(runtimeKey(name, list[at]!));
          if (list[at] !== version) updated.push(`${name} ${change(version, list[at])}`);
        }
        result[name] = at < 0 ? [...list, version] : list.with(at, version);
      }
    }
    for (const [name, versions] of Object.entries(old.runtimes)) {
      total += versions.length;
      for (const v of versions) if (!touched.has(runtimeKey(name, v))) rest.push({ kind: "runtimes", key: runtimeKey(name, v), name: `${name} ${v}` });
    }
    return result;
  };
  const content: ManifestContent = {
    ...(old.extends !== undefined && { extends: old.extends }),
    packages: merge(mine.packages, old.packages, {
      key: (name, spec) => samePackage(old.packages, name, spec),
      // 其他系统的安装 ID 保留。固定顺序，内容一样时不会被当成有变化
      combine: (a, b) => (Object.entries(b).every(([k, v]) => a[k as keyof PackageSpec]?.toLowerCase() === v.toLowerCase()) ? a : { ...a, ...b }),
      label: (name) => appName(name),
      item: (key, spec) => ({ kind: "packages", key, name: appName(key), detail: spec.winget ?? spec.brew ?? spec.cask }),
    }),
    runtimes: mergeRuntimes(),
    tools: merge(mine.tools, old.tools, { label: (name, now, before) => `${shortName(name)} ${change(now, before)}`, item: (key, v) => ({ kind: "tools", key, name: shortName(key), detail: v }) }),
  };
  return { content, added, updated, kept: total - updated.length, rest };
}

const target = (a: { app: string; vault?: string }) => JSON.stringify([a.app, a.vault]);
export const settingsLabel = (a: { app: string; vault?: string }) => `${appName(a.app)}${a.vault === undefined ? "" : `（笔记库 ${a.vault}）`}`;

/** 本机的放进 into：同一个软件（同一个笔记库）整份换成本机的 */
export function mergeSettings(into: StoredAppSettings[], mine: StoredAppSettings[]): { apps: StoredAppSettings[] } & KitChanges {
  const before = new Map(into.map((a) => [target(a), a]));
  const changed = mine.filter((a) => before.has(target(a)) && !same(before.get(target(a)), a));
  const label = (a: StoredAppSettings) => `${settingsLabel(a)}${a.vault === undefined ? " " : ""}的设置`;
  return {
    apps: [...new Map([...into, ...mine.filter((a) => !before.has(target(a)) || changed.includes(a))].map((a) => [target(a), a])).values()],
    added: mine.filter((a) => !before.has(target(a))).map(label),
    updated: changed.map(label),
    kept: into.length - changed.length,
    rest: into.filter((a) => !mine.some((m) => target(m) === target(a))).map((a) => ({ kind: "settings", key: target(a), name: settingsLabel(a) })),
  };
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
