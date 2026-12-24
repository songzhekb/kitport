// kp sync 的那一页列哪些：把要装的、要还原的设置、本机的变化排到一起。
import { ADDED, failedKey, type InstallStep, type ReviewRow } from "@kitport/core";
import type { LocalChange } from "./push-view.ts";
import { isDefault, type RestoreRow } from "./settings-sync.ts";
import type { SyncRow } from "./sync-page.ts";

export type Direction = "both" | "restore" | "save";

/** inUse：本机在用别的版本（如 nvm 管理的），装了也用不上 */
export type InstallRow = ReviewRow & { inUse?: boolean };

export interface SyncRowsInput {
  install: InstallRow[];
  /** 这一步装的是哪个软件，如 zed */
  appOf: (step: InstallStep) => string | undefined;
  settings: RestoreRow[];
  /** 本机的变化；hidden 是以前就没选的，removable 是清单里有、本机没装的 */
  local: { rows: LocalChange[]; hidden: LocalChange[]; removable: LocalChange[] };
  /** 连不上 GitHub，开发环境先不勾 */
  offline: boolean;
  /** 上次没勾、之后也没有变的设置 */
  isLater: (row: RestoreRow) => boolean;
  /** 上次没装成功的，写法见 failedKey */
  failed: string[];
  /** 双向同步：按去向分组；只还原时按软件、设置分组 */
  twoWay: boolean;
  only?: Direction;
  /** 换地方时第一次对一遍：lacks 如「GitHub 上没有」 */
  join?: { lacks: string };
}

export const installKey = (step: InstallStep) => `restore:${failedKey(step)}`;
export const settingKey = (row: RestoreRow) => `restore:settings:${row.key}`;
export const localKey = (row: LocalChange) => `${row.type === "gone" ? "remove" : "save"}:${row.key}`;

/** 清单里的这一项就是要装的这一个；运行环境的 key 带版本 */
const isStep = (row: LocalChange, step: InstallStep) => row.key === failedKey(step) || (step.kind === "runtime" && row.key.startsWith(`${failedKey(step)}@`));

export interface SyncRows {
  rows: SyncRow[];
  more: SyncRow[];
  /** 没有单独列出来的设置，跟着哪个软件一起还原 */
  tied: Map<string, string>;
}

export function syncRows({ install, appOf, settings, local, offline, isLater, failed, twoWay, only = "both", join }: SyncRowsInput): SyncRows {
  const rows: SyncRow[] = [];
  const more: SyncRow[] = [];
  const tied = new Map<string, string>();
  const keep = (side: SyncRow["side"]) => only === "both" || (only === "restore") === (side === "restore");
  const add = (row: SyncRow, hidden = false) => {
    if (keep(row.side)) (hidden ? more : rows).push(row);
  };

  for (const { step, name, detail, off, inUse, group } of install) {
    // 本机换了版本：只问要不要存到清单，不再列一行旧的
    if (twoWay && inUse && local.rows.some((r) => r.type !== "gone" && r.key === failedKey(step))) continue;
    const removed = local.rows.find((r) => r.type === "gone" && isStep(r, step));
    const removable = removed ?? local.removable.find((r) => isStep(r, step));
    const row: SyncRow = {
      key: installKey(step),
      side: "restore",
      section: "restore",
      name,
      detail: detail || (!twoWay ? "" : off || join ? "本机没装" : failed.includes(failedKey(step)) ? "上次没有装" : ADDED),
      ...(!twoWay && { group }),
      on: !off && !(offline && step.kind !== "package"),
      ...(removable && { pair: `gone:${removable.key}` }),
    };
    // 刚卸载的只问要不要从清单删除；想装回来按 h
    // 本机在用别的版本的不用每次都提
    add(row, removed !== undefined || (twoWay && inUse === true));
  }

  const both = join && { group: "两边不同，选一个" };
  for (const row of settings) {
    const parent = install.find((r) => appOf(r.step) === row.app);
    // 软件默认不装时不单独列：勾上软件，设置跟着还原
    if (parent?.off) {
      tied.set(settingKey(row), installKey(parent.step));
      continue;
    }
    const mine = twoWay ? local.rows.find((r) => r.key === `settings:${row.app}` && r.type !== "gone") : undefined;
    const base = { key: settingKey(row), side: "restore" as const, name: `${row.name} 的设置`, ...(parent && { parent: installKey(parent.step) }), ...(!twoWay && { group: row.group }) };
    if (row.conflict && mine) add({ ...base, ...both, section: "conflict", detail: "用清单的", on: false, pair: `settings:${row.app}` });
    else add({ ...base, section: "restore", detail: twoWay ? (row.conflict ?? (row.vault || !row.changes.some((c) => c.before !== undefined) ? "" : "其他电脑改过")) : row.detail, on: isDefault(row) && !(twoWay && isLater(row)) }, row.missing);
  }

  for (const row of local.rows) {
    const conflict = rows.find((r) => r.section === "conflict" && r.pair === row.key);
    if (row.type === "gone") add({ key: localKey(row), side: "remove", section: "remove", name: row.name, detail: "本机已卸载", on: false, pair: `gone:${row.key}` });
    else if (conflict) add({ ...both, key: localKey(row), side: "save", section: "conflict", name: row.name, detail: "用本机的", on: false, pair: row.key });
    else add({ key: localKey(row), side: "save", section: "save", name: row.name, detail: join && row.type === "added" && row.ids.length > 0 ? join.lacks : row.detail, on: row.on });
  }
  for (const row of local.hidden) add({ key: localKey(row), side: "save", section: "save", name: row.name, detail: "以前没选", on: false }, true);
  for (const row of local.removable.filter((r) => install.some(({ step }) => isStep(r, step)))) add({ key: localKey(row), side: "remove", section: "remove", name: row.name, detail: "本机没装", on: false, pair: `gone:${row.key}` }, true);
  return { rows, more, tied };
}
