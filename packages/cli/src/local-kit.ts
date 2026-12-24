// 扫描本机，选好要保存的内容，生成清单文字。
import {
  composeManifest,
  formatManifest,
  formatSettings,
  parseManifest,
  parseSettings,
  readInitChoices,
  readInstalled,
  readSyncedSettings,
  readVaultHistory,
  scanApps,
  scanRuntimes,
  scanSettings,
  type AppScan,
  type Manifest,
  type RuntimeScan,
  type ScannedApp,
  type SettingsScan,
  type Sys,
  type VaultSettings,
} from "@kitport/core";
import { choicesOf, pickAsBefore, pickKit, type Choices, type EnvironmentPick, type Picked } from "./scan-view.ts";
import type { Screen } from "./screen.ts";

/** 上次的选择，draft 是没保存的那次选的；都没有时为 undefined */
export async function lastChoices(sys: Sys, draft?: Choices): Promise<Choices | undefined> {
  const saved = await readInitChoices(sys);
  return saved || draft ? { ...(await impliedChoices(sys)), ...saved, ...draft } : undefined;
}

/** 用户没有选过、但看得出来的 */
export async function impliedChoices(sys: Sys): Promise<Choices> {
  // 为了登录装的 gh 不是用户自己要的；从清单还原过设置的软件，以后也接着同步
  const gh: Choices = (await readInstalled(sys)).some((r) => r.kind === "gh") ? { "app:winget:github.cli": false } : {};
  const synced = Object.fromEntries((await readSyncedSettings(sys)).map((s) => [`settings:${s.app}`, true]));
  return { ...gh, ...synced };
}

/** 要写进仓库的文字。本机没有可以同步的设置时没有 settings：不动仓库里的 */
export interface KitText {
  kit: string;
  settings?: string;
}

export interface ChosenKit extends KitText {
  /** 设置合并自哪些 Obsidian 仓库 */
  vaults: VaultSettings[];
  /** 每一项选没选，保存后记住 */
  choices: Choices;
  /** 其他电脑从清单里删掉、用户又勾上的，写法和 choices 的键一样 */
  addBack: string[];
}

/** 选软件、版本和设置，last 是上次的选择；取消时返回 undefined */
export async function chooseKit(scan: AppScan, env: RuntimeScan, settings: SettingsScan, sys: Sys, screen: Screen, last?: Choices, now = last): Promise<ChosenKit | undefined> {
  const picked = await pickKit(scan, env, settings, screen, last, now);
  return picked && toChosenKit(picked.apps, picked.environment, settings, choicesOf(scan, env, settings, picked.apps, picked.environment, last), sys);
}

function toChosenKit(apps: Picked<ScannedApp[]>, { versions, settings: chosen }: EnvironmentPick, settings: SettingsScan, choices: Choices, sys: Sys, addBack: string[] = []): ChosenKit {
  return {
    kit: formatManifest(composeManifest(apps.chosen, versions.chosen.runtimes, versions.chosen.tools)),
    ...(settings.apps.length > 0 && { settings: formatSettings(chosen.chosen, sys.platform) }),
    vaults: chosen.chosen.flatMap((s) => s.vaults ?? []),
    choices,
    addBack,
  };
}

/** 按每一项选没选，直接用扫描结果 */
export function kitFrom({ scan, env, settings }: Scans, choices: Choices, sys: Sys, addBack?: string[]): ChosenKit {
  const { apps, environment } = pickAsBefore(scan, env, settings, choices);
  return toChosenKit(apps, environment, settings, choices, sys, addBack);
}

export const isEmptyKit = ({ kit, settings }: KitText) => {
  const { packages, runtimes, tools } = parseManifest(kit, "清单").manifest!;
  return Object.keys({ ...packages, ...runtimes, ...tools }).length + settingsCount(settings) === 0;
};

const settingsCount = (text: string | undefined) => (text === undefined ? 0 : (parseSettings(text)?.length ?? 0));

/** 各类有几项；具体内容勾选时已经看过，不再列出 */
export function describeKit({ packages, runtimes, tools }: Manifest, settings: string | undefined): string {
  const size = (items: object) => Object.keys(items).length;
  const counts: [string, number][] = [["软件", size(packages)], ["运行环境", size(runtimes)], ["命令行工具", size(tools)], ["软件设置", settingsCount(settings)]];
  return counts.flatMap(([label, n]) => (n > 0 ? [`${label} ${n} 项`] : [])).join("，");
}

/** 本机扫描的结果 */
export interface Scans {
  scan: AppScan;
  env: RuntimeScan;
  settings: SettingsScan;
}

export async function scanLocal(sys: Sys): Promise<Scans> {
  const [scan, env, settings] = await Promise.all([scanApps(sys), scanRuntimes(sys), readVaultHistory(sys).then((h) => scanSettings(sys, undefined, h))]);
  return { scan, env, settings };
}
