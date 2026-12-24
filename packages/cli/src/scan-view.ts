// 保存时的画面：扫描结果列表，选择软件、运行环境和软件设置。
import { appName, sameAppIds, baseName, composeManifest, describeApp, findApp, settingsLabel, type AppCategory, type AppScan, type AppSettings, type KitContent, type KitItem, type RuntimeScan, type ScannedApp, type ScannedRuntime, type ScannedTool, type SettingsConflict, type SettingsScan } from "@kitport/core";
import { bold, gray, padTo, yellow, type Screen } from "./screen.ts";
import { columnWidth, createPickList, type Note, type PickListOptions, type PickRow } from "./views.ts";

const CATEGORY_LABEL: Record<AppCategory, string> = { dev: "开发工具", utility: "工具软件", other: "其他软件" };
const SOURCE_LABEL = { winget: "winget", msstore: "微软商店", brew: "Homebrew", cask: "Homebrew 应用" };

interface AppRow extends PickRow {
  app: ScannedApp;
  category: AppCategory;
}

interface VersionRow extends PickRow {
  runtime?: ScannedRuntime;
  tool?: ScannedTool;
}

const OPTIONAL_LABEL = "默认隐藏的（公司安装的、系统带来的）";

function appRows(apps: ScannedApp[]): AppRow[] {
  const rows = apps.map((app): AppRow => {
    const { name, category } = describeApp(app);
    return { app, category, name, group: CATEGORY_LABEL[category], detail: `${SOURCE_LABEL[app.source]}  ${app.id}` };
  });
  const byName = (a: AppRow, b: AppRow) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1);
  return (Object.keys(CATEGORY_LABEL) as AppCategory[]).flatMap((c) => rows.filter((r) => r.category === c).sort(byName));
}

const optionalRows = (scan: AppScan) => appRows(scan.optional).map((r) => ({ ...r, group: OPTIONAL_LABEL }));

const versionRows = (env: RuntimeScan): VersionRow[] => [
  ...env.runtimes.map((runtime) => ({ runtime, name: runtime.label, group: "运行环境" })),
  ...env.tools.map((tool) => ({ tool, name: tool.name.replace(/^[^:]+:/, ""), detail: tool.version, group: "命令行工具" })),
];

const RUNTIME_APPS: [RegExp, string][] = [[/zulu|adoptium|jdk/i, "java"], [/^python\.python/i, "python"], [/nodejs|nvm|fnm|volta/i, "node"], [/golang/i, "go"]];

/** 装了但没有在用的运行环境（如不在 PATH 里的 JDK）：不会记录，要让用户知道 */
function unusedText(scan: AppScan, env: RuntimeScan): string[] {
  const unused = scan.runtimes.filter((r) => RUNTIME_APPS.some(([id, name]) => id.test(r.id) && !env.runtimes.some((e) => e.name === name)));
  return unused.length > 0 ? [`装了但现在用不了，没有列入：${unused.map((r) => r.id).join("、")}`] : [];
}

const manualText = (scan: AppScan) => (scan.manual.length > 0 ? [`查不到安装用的 ID，要自己装：${scan.manual.join("、")}`] : []);

/** 全部列出来，不提问 */
export function scanLines(scan: AppScan, env: RuntimeScan, showHidden: boolean): string[] {
  const rows: PickRow[] = [...appRows(scan.apps), ...(showHidden ? optionalRows(scan) : []), ...versionRows(env)];
  const width = columnWidth(rows.map((r) => r.name));
  const lines = rows.flatMap((r, i) => [
    ...(r.group === rows[i - 1]?.group ? [] : [`  ${bold(`${r.group}（${rows.filter((o) => o.group === r.group).length}）`)}`]),
    `  ${r.detail ? `${padTo(r.name, width)}${gray(r.detail)}` : r.name}`,
  ]);
  const hiddenCount = scan.hidden.length + (showHidden ? 0 : scan.optional.length);
  const hidden = `已隐藏 ${hiddenCount} 项系统组件、自带应用和厂商工具${showHidden ? `：${scan.hidden.join("、")}` : "，加 --all 查看"}`;
  const notes = [
    ...[...scan.warnings, ...env.warnings, ...manualText(scan), ...unusedText(scan, env)].map((w) => `  ${yellow("!")} ${w}`),
    ...(hiddenCount > 0 ? [`  ${gray(hidden)}`] : []),
  ];
  return [...(lines.length > 0 ? lines : ["  没有找到可以同步的内容"]), ...(notes.length > 0 ? ["", ...notes] : [])];
}

/** 用「、」连起来，放不下时在两项之间换行 */
function joinItems(items: string[], width: number): string[] {
  const lines: string[] = [];
  for (const [i, item] of items.entries()) {
    const text = i < items.length - 1 ? `${item}、` : item;
    const last = lines.at(-1);
    if (last !== undefined && Bun.stringWidth(last + text) <= width) lines[lines.length - 1] = last + text;
    else lines.push(text);
  }
  return lines;
}

export const settingsName = settingsLabel;

/** 预览里的软件设置：每个软件同步哪些、不同步哪些、用到什么字体 */
export function settingsLines({ apps, warnings }: SettingsScan, columns: number): string[] {
  if (apps.length + warnings.length === 0) return [];
  const labels = ["同步", "不同步", "用到的字体"];
  const width = columnWidth(labels);
  const room = Math.max(20, columns - 5 - width);
  const lines = apps.flatMap((a) => [
    `  ${settingsName(a)}`,
    ...[a.synced, a.skipped, a.fonts].flatMap((items, i) =>
      joinItems(items, room).map((l, n) => `    ${gray(padTo(n === 0 ? labels[i]! : "", width))}${l}`),
    ),
  ]);
  return [`  ${bold("软件设置")}`, ...lines, ...warnings.map((w) => `  ${yellow("!")} ${w}`)];
}

/** changed：每次按键后调用，before 是按键前勾选的，可以接着改 picked。全选（a）也算，onToggle 只管空格 */
export async function pick<T extends PickRow>(screen: Screen, options: PickListOptions<T>, changed?: (before: ReadonlySet<T>) => void): Promise<T[] | undefined> {
  const list = createPickList(screen, options);
  try {
    let action: ReturnType<typeof list.onKey>;
    for (;;) {
      list.draw();
      action = await screen.readKeys((key) => {
        const before = new Set(options.picked);
        const result = list.onKey(key);
        changed?.(before);
        if (!result) list.draw();
        return result;
      });
      if (typeof action !== "object") break;
      screen.clear();
      if (await options.actions![action.action]!.run()) return [...options.rows, ...(options.more ?? [])].filter((r) => options.picked.has(r));
    }
    return action === "next" ? [...options.rows, ...(options.more ?? [])].filter((r) => options.picked.has(r)) : undefined;
  } finally {
    screen.clear();
  }
}

const warn = (text: string): Note => ({ text, warn: true });

/** 选中的；dropped 是默认选中、被用户取消勾选的 */
export interface Picked<T> {
  chosen: T;
  dropped: T;
}

/** 每一项选没选；键如 app:winget:git.git、runtime:node、tool:npm:pnpm、settings:zed */
export type Choices = Record<string, boolean>;

const appId = (a: ScannedApp) => `app:${a.source}:${a.id.toLowerCase()}`;
const settingsId = (app: string) => `settings:${app}`;
const versionId = (r: VersionRow) => (r.runtime ? `runtime:${r.runtime.name}` : `tool:${r.tool!.name}`);
const appKey = (a: ScannedApp) => findApp(a.source, a.id)?.key;

/** 有设置文件、但本机没有检测到的软件：可能已经卸载了 */
const isDetected = (app: string, scan: AppScan) =>
  scan.warnings.length > 0 || [...scan.apps, ...scan.optional].some((a) => appKey(a) === app) || scan.manual.some((n) => n.toLowerCase() === settingsName({ app }).toLowerCase());

/** 开发工具和工具软件默认选中，其他软件默认不选 */
const byDefault = (r: AppRow) => r.category !== "other";

/** 上次选过之后新出现的 */
const markNew = <T extends PickRow>(row: T, isNew: boolean): T => (isNew ? { ...row, detail: `${row.detail ? `${row.detail}，` : ""}新发现` } : row);

export interface EnvironmentPick {
  versions: Picked<Versions>;
  settings: Picked<AppSettings[]>;
}

/** 新发现的一项；key 是清单里的写法：软件是小写的安装 ID，其他是名称 */
export interface Fresh {
  /** 在 Choices 里的键 */
  id: string;
  kind: KitItem["kind"];
  key: string;
  name: string;
}

/** 按上次的选择直接选好，不用再问；fresh 是上次之后新出现、默认会选中的 */
export function pickAsBefore(scan: AppScan, env: RuntimeScan, settings: SettingsScan, last: Choices): { apps: Picked<ScannedApp[]>; environment: EnvironmentPick; fresh: Fresh[] } {
  const was = (id: string) => last[id] === true;
  const isNew = (id: string) => last[id] === undefined;
  const syncable = settings.apps.filter((a) => a.synced.length > 0);
  return {
    apps: { chosen: [...scan.apps, ...scan.optional].filter((a) => was(appId(a))), dropped: [] },
    environment: {
      versions: { chosen: { runtimes: env.runtimes.filter((r) => was(`runtime:${r.name}`)), tools: env.tools.filter((t) => was(`tool:${t.name}`)) }, dropped: { runtimes: [], tools: [] } },
      settings: { chosen: syncable.filter((a) => was(settingsId(a.app))), dropped: [] },
    },
    fresh: [
      ...appRows(scan.apps).filter((r) => byDefault(r) && isNew(appId(r.app))).map((r) => ({ id: appId(r.app), kind: "packages" as const, key: r.app.id.toLowerCase(), name: r.name })),
      ...versionRows(env).filter((r) => isNew(versionId(r))).map((r) => ({ id: versionId(r), kind: r.runtime ? ("runtimes" as const) : ("tools" as const), key: (r.runtime ?? r.tool)!.name, name: r.name })),
      ...syncable.filter((a) => isNew(settingsId(a.app)) && isDetected(a.app, scan)).map((a) => ({ id: settingsId(a.app), kind: "settings" as const, key: a.app, name: `${settingsName({ app: a.app })} 的设置` })),
    ],
  };
}

/** 本机可以同步的全部，不管选没选；没检测到软件的设置不算 */
export function scannedItems(scan: AppScan, env: RuntimeScan, settings: SettingsScan): Fresh[] {
  return [
    ...[...scan.apps, ...scan.optional].map((a) => ({ id: appId(a), kind: "packages" as const, key: a.id.toLowerCase(), name: describeApp(a).name })),
    ...versionRows(env).map((r) => ({ id: versionId(r), kind: r.runtime ? ("runtimes" as const) : ("tools" as const), key: (r.runtime ?? r.tool)!.name, name: r.name })),
    ...settings.apps.filter((a) => a.synced.length > 0 && isDetected(a.app, scan)).map((a) => ({ id: settingsId(a.app), kind: "settings" as const, key: a.app, name: settingsName({ app: a.app }) })),
  ];
}

/** 清单里的一项在 Choices 里的键；kit 是本机选好的清单 */
export function choiceIdOf(kind: KitItem["kind"], key: string, kit: KitContent, scan: AppScan): string | undefined {
  if (kind === "settings") return settingsId(key);
  if (kind !== "packages") return `${kind === "runtimes" ? "runtime" : "tool"}:${key}`;
  const ids = Object.values(kit.packages[key] ?? {}).flatMap((id: string) => [id.toLowerCase(), ...sameAppIds(id)]);
  const app = [...scan.apps, ...scan.optional].find((a) => ids.includes(a.id.toLowerCase()));
  return app && appId(app);
}

/** 本机现在有的，不管选没选 */
export interface Present {
  kit: KitContent;
  /** 有哪些软件的设置 */
  settings: string[];
  /** 有设置文件读不了 */
  partial: boolean;
  /** 能不能确定真的卸载了：没扫描成功、装了但用不了、查不到 ID 的不算 */
  isGone: (item: KitItem) => boolean;
}

export function presentOf(scan: AppScan, env: RuntimeScan, settings: SettingsScan): Present {
  const unlisted = [...scan.manual, ...scan.hidden].map((n) => n.toLowerCase());
  return {
    kit: composeManifest([...scan.apps, ...scan.optional], env.runtimes, env.tools),
    settings: settings.apps.map((a) => a.app),
    partial: settings.warnings.length > 0,
    isGone: ({ kind, key, detail }) => {
      if (kind === "packages") return scan.warnings.length === 0 && ![appName(key), key, detail ?? key].some((n) => unlisted.includes(n.toLowerCase()));
      return env.warnings.length === 0 && !(kind === "runtimes" && scan.runtimes.some((r) => RUNTIME_APPS.some(([id, name]) => id.test(r.id) && key.startsWith(`${name}@`))));
    },
  };
}

/** 记下这次每一项选没选；这次没扫描到的保留上次的 */
export function choicesOf(scan: AppScan, env: RuntimeScan, settings: SettingsScan, apps: Picked<ScannedApp[]>, environment: EnvironmentPick, last: Choices = {}): Choices {
  const { versions, settings: chosenSettings } = environment;
  return {
    ...last,
    ...Object.fromEntries([...scan.apps, ...scan.optional].map((a) => [appId(a), apps.chosen.includes(a)])),
    ...Object.fromEntries(env.runtimes.map((r) => [`runtime:${r.name}`, versions.chosen.runtimes.includes(r)])),
    ...Object.fromEntries(env.tools.map((t) => [`tool:${t.name}`, versions.chosen.tools.includes(t)])),
    ...Object.fromEntries(settings.apps
        .map((a) => ({ id: settingsId(a.app), app: a.app, syncable: a.synced.length > 0, chosen: chosenSettings.chosen.includes(a) }))
        // 没检测到软件时默认没勾，不算用户不要：以后装了还要提示
        .filter((a) => a.syncable && (a.chosen || isDetected(a.app, scan)))
        .map((a) => [a.id, a.chosen]),
    ),
  };
}

interface Versions {
  runtimes: ScannedRuntime[];
  tools: ScannedTool[];
}

/** 有几个 Obsidian 仓库时写明合并了哪些 */
function mergedFrom({ vaults = [] }: AppSettings): string {
  if (vaults.length < 2) return "";
  return `，合并 ${vaults.length > 3 ? `${vaults.length} 个仓库` : vaults.map((v) => baseName(v.path)).join("、")}`;
}

type KitRow = Partial<AppRow> & VersionRow & { settings?: AppSettings };

/**
 * 软件、开发环境、软件设置在一页里选；都没有时不显示，取消时返回 undefined。
 * last：上次的选择，没有时按默认；now：这次运行里刚选过的，用来决定默认勾选。
 * 没选中的软件，它的设置也列出来，只是默认不勾选：可以只存设置
 */
export async function pickKit(
  scan: AppScan,
  env: RuntimeScan,
  { apps: allSettings, warnings }: SettingsScan,
  screen: Screen,
  last?: Choices,
  now = last,
): Promise<{ apps: Picked<ScannedApp[]>; environment: EnvironmentPick } | undefined> {
  const isNew = (id: string) => last !== undefined && last[id] === undefined;
  const apps = appRows(scan.apps).map((r) => markNew(r, isNew(appId(r.app))));
  const more = optionalRows(scan);
  const versions = versionRows(env).map((r) => markNew(r, isNew(versionId(r))));
  const settings = allSettings
    .filter((a) => a.synced.length > 0)
    .map((a) => {
      const missing = isDetected(a.app, scan) ? "" : "，本机没有检测到这个软件";
      return markNew({ settings: a, name: settingsName({ app: a.app }), detail: `${a.synced.length} 项${mergedFrom(a)}${missing}`, group: "软件设置" }, isNew(settingsId(a.app)) && missing === "");
    });
  const rowsOf = (app: string) => [...apps, ...more].filter((r) => appKey(r.app) === app);
  const pickedBy = (choices?: Choices): KitRow[] => {
    const chosen = [...apps.filter((r) => choices?.[appId(r.app)] ?? byDefault(r)), ...more.filter((r) => choices?.[appId(r.app)])];
    const byApp = ({ app }: AppSettings) => isDetected(app, scan) && (rowsOf(app).length === 0 || rowsOf(app).some((r) => chosen.includes(r)));
    return [
      ...chosen,
      ...versions.filter((r) => choices?.[versionId(r)] ?? true),
      ...settings.filter((r) => choices?.[settingsId(r.settings.app)] ?? byApp(r.settings)),
    ];
  };
  const picked = new Set(pickedBy(now));

  /** 取消软件之前，它的设置勾没勾；重新勾上软件时照原样恢复 */
  const wasOn = new Map<KitRow, boolean>();
  const follow = (before: ReadonlySet<KitRow>) => {
    for (const row of settings) {
      const own = rowsOf(row.settings.app);
      const [had, has] = [own.some((r) => before.has(r)), own.some((r) => picked.has(r))];
      if (had && !has) {
        wasOn.set(row, before.has(row));
        picked.delete(row);
      } else if (!had && has && (wasOn.get(row) ?? true)) picked.add(row);
    }
  };

  const notes = (): Note[] => {
    const chosen = settings.filter((r) => picked.has(r));
    const skipped = chosen.filter((r) => r.settings.skipped.length > 0);
    const conflicts = chosen.reduce((n, r) => n + (r.settings.conflicts?.length ?? 0), 0);
    return [
      ...(conflicts > 0 ? [{ text: `Obsidian 有 ${conflicts} 项各仓库不同，以最近打开的为准` }] : []),
      ...(skipped.length > 0 ? [{ text: `不会同步：${skipped.map((r) => `${r.name} 的 ${r.settings.skipped.join("、")}`).join("；")}` }] : []),
      // 窗口矮时先去掉靠前的说明，所以要留意的放在最后
      ...[...scan.warnings, ...manualText(scan), ...unusedText(scan, env), ...(versions.length > 0 ? env.warnings : []), ...(settings.length > 0 ? warnings : [])].map(warn),
    ];
  };

  const rows: KitRow[] = [...apps, ...versions, ...settings];
  const chosen = rows.length + more.length === 0 ? [] : await pick(screen, { title: "选择要保存的软件和设置", rows, picked, enter: "下一步", long: true, more, moreName: "公司安装的、系统带来的", notes }, follow);
  if (!chosen) return undefined;
  const dropped = pickedBy(last).filter((r) => !chosen.includes(r));
  const appsOf = (list: KitRow[]) => list.flatMap((r) => r.app ?? []);
  const versionsOf = (list: KitRow[]): Versions => ({ runtimes: list.flatMap((r) => r.runtime ?? []), tools: list.flatMap((r) => r.tool ?? []) });
  const chosenSettings = chosen.flatMap((r) => r.settings ?? []);
  // 软件本身被取消勾选、设置也没有勾选的，算不要了
  const droppedKeys = [...appsOf(dropped).map(appKey), ...dropped.map((r) => r.settings?.app)];
  return {
    apps: { chosen: appsOf(chosen), dropped: appsOf(dropped) },
    environment: {
      versions: { chosen: versionsOf(chosen), dropped: versionsOf(dropped) },
      settings: { chosen: chosenSettings, dropped: allSettings.filter((a) => droppedKeys.includes(a.app) && !chosenSettings.includes(a)) },
    },
  };
}

const KIND_LABEL: Record<KitItem["kind"], string> = { packages: "软件", runtimes: "运行环境", tools: "命令行工具", settings: "软件设置" };

const sameItem = (a: KitItem, b: KitItem) => a.kind === b.kind && a.key === b.key;

/** 从清单里删除：仓库里有、这次没选的。before 是一开始勾选的，gone 是本机已经卸载的；取消时返回 undefined */
export async function pickRemovals(items: KitItem[], before: KitItem[], gone: KitItem[], screen: Screen): Promise<KitItem[] | undefined> {
  const rows = items.map((item) => ({ item, name: item.name, detail: [item.detail, ...(gone.some((g) => sameItem(g, item)) ? ["本机已卸载"] : [])].filter(Boolean).join("，"), group: KIND_LABEL[item.kind] }));
  const picked = new Set(rows.filter((r) => before.some((b) => sameItem(b, r.item))));
  const notes = () => [{ text: "以后的新电脑不再同步这些，已经装好的不会卸载" }];
  const result = await pick(screen, { title: "勾选要从清单里删除的内容", rows, picked, enter: "确定", long: true, notes });
  return result?.map((r) => r.item);
}

/** 两边的设置不同时，选哪些用本机的；取消时返回 undefined */
export async function pickReplacements(conflicts: SettingsConflict[], before: string[], screen: Screen): Promise<string[] | undefined> {
  const rows = conflicts.map(({ app, items }) => ({ app, name: settingsName({ app }), detail: items.length > 0 ? `两边都改过：${items.join("、")}` : "和本机的不同", group: "软件设置" }));
  const picked = new Set(rows.filter((r) => before.includes(r.app)));
  const notes = () => [{ text: "勾选的换成本机的，其他电脑下次同步时也会用到" }];
  const result = await pick(screen, { title: "勾选要用本机设置换掉的软件", rows, picked, enter: "确定", long: true, notes });
  return result?.map((r) => r.app);
}
