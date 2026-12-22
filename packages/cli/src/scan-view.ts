// kp init 的画面：扫描结果列表、选择软件、选择运行环境。
import { describeApp, type AppCategory, type AppScan, type RuntimeScan, type ScannedApp, type ScannedRuntime, type ScannedTool } from "@kitport/core";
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

/** 装了但没有在用的运行环境（如不在 PATH 里的 JDK）：不会记录，要让用户知道 */
function unusedText(scan: AppScan, env: RuntimeScan): string[] {
  const kinds: [RegExp, string][] = [[/zulu|adoptium|jdk/i, "java"], [/^python\.python/i, "python"], [/nodejs|nvm|fnm|volta/i, "node"], [/golang/i, "go"]];
  const unused = scan.runtimes.filter((r) => kinds.some(([id, name]) => id.test(r.id) && !env.runtimes.some((e) => e.name === name)));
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

async function pick<T extends PickRow>(screen: Screen, options: PickListOptions<T>): Promise<T[] | undefined> {
  const list = createPickList(screen, options);
  try {
    list.draw();
    const action = await screen.readKeys((key) => {
      const result = list.onKey(key);
      if (!result) list.draw();
      return result;
    });
    return action === "next" ? [...options.rows, ...(options.more ?? [])].filter((r) => options.picked.has(r)) : undefined;
  } finally {
    screen.clear();
  }
}

const warn = (text: string): Note => ({ text, warn: true });

/** 开发工具和工具软件默认选中，其他软件默认不选；取消时返回 undefined */
export async function pickApps(scan: AppScan, env: RuntimeScan, screen: Screen): Promise<ScannedApp[] | undefined> {
  const rows = appRows(scan.apps);
  const more = optionalRows(scan);
  if (rows.length + more.length === 0) return [];
  const notes = [...scan.warnings, ...manualText(scan), ...unusedText(scan, env)].map(warn);
  const picked = new Set(rows.filter((r) => r.category !== "other"));
  const chosen = await pick(screen, { title: "选择要同步的软件", rows, picked, enter: "下一步", long: true, more, notes: () => notes });
  return chosen?.map((r) => r.app);
}

export async function pickVersions(env: RuntimeScan, screen: Screen): Promise<{ runtimes: ScannedRuntime[]; tools: ScannedTool[] } | undefined> {
  const rows = versionRows(env);
  if (rows.length === 0) return { runtimes: [], tools: [] };
  const notes = [{ text: "这台电脑上现有的安装保持不变" }, ...env.warnings.map(warn)];
  const chosen = await pick(screen, { title: "在其他电脑上也装这些版本吗？", rows, picked: new Set(rows), enter: "下一步", long: true, notes: () => notes });
  return chosen && { runtimes: chosen.flatMap((r) => r.runtime ?? []), tools: chosen.flatMap((r) => r.tool ?? []) };
}
