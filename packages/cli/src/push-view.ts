// kp sync：本机有哪些变化，可以存到清单。
import { appName, changedItems, describeApp, type AppScan, type KitContent, type KitItem, type StoredAppSettings } from "@kitport/core";
import { choiceIdOf, settingsName } from "./scan-view.ts";
import type { PickRow } from "./views.ts";

/** 本机的一项变化 */
export interface LocalChange extends PickRow {
  type: "added" | "updated" | "conflict" | "gone";
  /** 清单里的位置：packages:zed、runtimes:node、tools:npm:pnpm、settings:zed */
  key: string;
  /** 在 Choices 里的键 */
  ids: string[];
  /** 卸载的：勾选后从清单删除的内容，软件和它的设置一起 */
  items: KitItem[];
  /** 默认勾选 */
  on: boolean;
}

interface KitParts {
  kit: KitContent;
  settings: StoredAppSettings[];
}

/** next 是把本机的变化都存进去后的样子。conflicts：两边不同、默认保留清单里的设置；gone：本机已经卸载的 */
export function localChanges(old: KitParts, next: KitParts, { conflicts, gone }: { conflicts: string[]; gone: KitItem[] }, scan: AppScan): LocalChange[] {
  const kits = changedItems(old.kit, next.kit).map(({ kind, key, added, from, to }): LocalChange => {
    const id = choiceIdOf(kind, key, next.kit, scan);
    const short = key.replace(/^[^:]+:/, "");
    const app = kind === "packages" ? [...scan.apps, ...scan.optional].find((a) => id === `app:${a.source}:${a.id.toLowerCase()}`) : undefined;
    const name = kind === "packages" ? (app ? describeApp(app).name : appName(key)) : added ? `${short} ${to}` : short;
    return { type: added ? "added" : "updated", key: `${kind}:${key}`, ids: id === undefined ? [] : [id], items: [], on: true, name, detail: added ? "新装的" : from === undefined ? "改过" : `${from} → ${to}` };
  });
  const setting = (app: string, type: LocalChange["type"], detail: string): LocalChange => ({ type, key: `settings:${app}`, ids: [`settings:${app}`], items: [], on: type !== "conflict", name: `${settingsName({ app })} 的设置`, detail });
  const changed = next.settings.filter((s) => !conflicts.includes(s.app)).flatMap((s) => {
    const before = old.settings.find((o) => o.app === s.app);
    if (!before) return [setting(s.app, "added", "还没存过")];
    // 没有变化的原样放着，是同样的写法
    return JSON.stringify(before) === JSON.stringify(s) ? [] : [setting(s.app, "updated", "改过")];
  });
  const removed = gone
    .filter((g) => g.kind !== "settings")
    .map((item): LocalChange => ({
      type: "gone",
      key: `${item.kind}:${item.key}`,
      ids: [],
      // 设置文件可能还留在本机：删软件时，清单里它的设置也一起删
      items: [item, ...(item.kind === "packages" && old.settings.some((s) => s.app === item.key) ? [{ kind: "settings" as const, key: item.key, name: settingsName({ app: item.key }) }] : [])],
      on: false,
      name: item.name,
    }));
  return [
    ...kits.filter((r) => r.type === "added"),
    ...changed.filter((r) => r.type === "added"),
    ...changed.filter((r) => r.type === "updated"),
    ...kits.filter((r) => r.type === "updated"),
    ...conflicts.map((app) => setting(app, "conflict", "和清单里的不同，勾选后用本机的")),
    ...removed,
  ];
}

/** 如「Docker Desktop、node 20.11.0 → 22.11.0」 */
export const changeNames = (rows: LocalChange[]) => rows.map((r) => (r.detail?.includes("→") ? `${r.name} ${r.detail}` : r.name)).join("、");
