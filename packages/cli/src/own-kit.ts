// 认出自己的清单（kp sync 存的），读取它的同步记录。
import {
  bundlePlace,
  isGitHubRef,
  parseSettings,
  readBundle,
  readSettingsFile,
  readSyncedKit,
  readSyncedSettings,
  resolvePath,
  type StoredAppSettings,
  type SyncedKit,
  type Sys,
} from "@kitport/core";

/** 是不是自己的清单（kp sync 存的），以后用 kp sync；团队清单用 kp apply。不联网 */
export async function isOwnKit(ref: string, sys: Sys): Promise<boolean> {
  return isGitHubRef(ref) ? (await readSyncedKit(sys, ref)) !== undefined : typeof (await readBundle(sys, ref)) === "object";
}

/** 自己的清单：上次同步的记录，和里面存的软件设置（读不到时没有）。团队清单等为 undefined */
export async function readPersonalKit(target: string, sys: Sys, proxyUrl: string | undefined): Promise<{ place: string; synced?: SyncedKit; settings?: StoredAppSettings[] } | undefined> {
  if (!isGitHubRef(target)) {
    const bundle = await readBundle(sys, resolvePath(target));
    if (typeof bundle !== "object") return undefined;
    const place = bundlePlace(bundle);
    return { place, synced: await readSyncedKit(sys, place), settings: bundle.settings === undefined ? [] : parseSettings(bundle.settings) };
  }
  const repo = /^github:([^/]+\/[^/]+)$/.exec(target)?.[1];
  if (repo === undefined) return undefined;
  const place = `github:${repo}`;
  const synced = await readSyncedKit(sys, place);
  if (!synced && (await readSyncedSettings(sys)).length === 0) return undefined;
  const read = await readSettingsFile(sys, repo, { proxyUrl });
  if (read.ok) return { place, synced, settings: read.file ? parseSettings(read.file.text) : [] };
  // 读不到时只有确定是自己的清单，才能拿本机的记录来比较
  return synced && { place, synced };
}
