// 安装前的审阅清单：把要装的全部列出来并编号，用户可以按编号跳过；确认后才改动电脑。
import { versionMatches, type ApplyPlan, type DefaultFix } from "./apply.ts";
import { appName } from "./apps.ts";
import { platformLabel, shortSource, VERSION_MANAGER_PATTERNS } from "./common.ts";
import { foreignInUse } from "./compose.ts";
import type { DepsPlan } from "./deps.ts";
import { listInstallSteps, type InstallStep } from "./install.ts";
import { parseManifest, type Manifest, type ResolvedManifest } from "./manifest.ts";
import type { RuntimeScan } from "./scan-runtimes.ts";
import type { SyncedKit } from "./state.ts";

const DEP_NAMES: Record<string, string> = { "install-brew": "Homebrew", "install-gh": "gh", "install-mise": "mise" };

/** 要先装的准备工作 */
export function depNames(deps: DepsPlan): string[] {
  return deps.actions.flatMap((a) => DEP_NAMES[a.kind] ?? []);
}

/** 要安装的全部名称（含准备工作），用于跳过一部分后说明还会装什么 */
export function reviewNames(plan: ApplyPlan, deps: DepsPlan): string[] {
  return [...depNames(deps), ...listInstallSteps(plan).map((s) => s.name)];
}

function versionNote(item: { installed: string[]; defaultFix?: DefaultFix }): string {
  if (item.defaultFix) return "（已装好，只需设为默认版本）";
  return item.installed.length > 0 ? `（本机已有 ${item.installed.join("、")}，会保留）` : "";
}

/** 名称和补充说明（版本、来源等） */
function describeStep(step: InstallStep, plan: ApplyPlan): { name: string; detail: string } {
  const from = (source: string) => (plan.sources.length > 1 ? `（来自 ${shortSource(source)}）` : "");
  if (step.kind === "package") {
    const p = plan.packages.find((x) => x.id === step.name)!;
    return { name: p.id, detail: `${p.installer!.name}${from(p.from)}` };
  }
  if (step.kind === "runtime") {
    const r = plan.runtimes.find((x) => x.name === step.name)!;
    const versions = r.wanted.length > 1 ? `${r.wanted.join("、")}（默认用 ${r.wanted[0]}）` : r.wanted[0];
    return { name: r.name, detail: `${versions}${versionNote(r)}${from(r.from)}` };
  }
  const t = plan.tools.find((x) => x.name === step.name)!;
  return { name: t.name, detail: `${t.wanted}${versionNote(t)}${from(t.from)}` };
}

const sourceLine = (plan: ApplyPlan) => `清单：${plan.sources.map(shortSource).join(" → ")}`;

function groupTitles(plan: ApplyPlan, steps: InstallStep[]): { dev: string; packages: string } {
  return {
    dev: steps.some((s) => s.kind === "package") ? "开发工具" : "要安装",
    packages: plan.platform === "windows" ? "软件（弹出管理员授权时请选「是」）" : "软件（较慢）",
  };
}

const scanWarnings = (plan: ApplyPlan) =>
  plan.warnings.length > 0 ? [...plan.warnings.map((w) => `⚠ ${w}`), "以下结果可能不准确：已经装好的也可能显示为要安装。"] : [];

/** 会改动什么、有什么要留意 */
function changeNotes(plan: ApplyPlan, deps: DepsPlan): string[] {
  const steps = listInstallSteps(plan);
  const notes: string[] = [];
  if (deps.actions.some((a) => !a.kind.startsWith("install-"))) {
    notes.push(plan.platform === "windows" ? "会修改用户 PATH" : "会修改 ~/.zshrc");
  }
  for (const manager of deps.conflictingManagers) {
    const runtime = VERSION_MANAGER_PATTERNS.find((m) => m.label === manager)?.runtime;
    // 只在这次要装它管的那个运行环境时才提示
    if (runtime && steps.some((s) => s.name === runtime)) notes.push(`本机的 ${runtime} 由 ${manager} 管理，kitport 不会改动它，装好后可能仍会用 ${manager} 的版本`);
  }
  if (plan.needWinget) notes.push("⚠ 本机未检测到 winget，软件会安装失败。请先从 Microsoft Store 安装「应用安装程序」");
  return notes;
}

function unsupportedNote(plan: ApplyPlan): string[] {
  const unsupported = plan.packages.filter((p) => p.status === "unsupported").map((p) => p.id);
  return unsupported.length > 0 ? [`不适用于 ${platformLabel(plan.platform)}，跳过：${unsupported.join("、")}`] : [];
}

/** 默认不勾选的一项和原因 */
export interface OffStep {
  step: InstallStep;
  reason: string;
}

const sameStep = (a: InstallStep, b: InstallStep) => a.kind === b.kind && a.name === b.name;
/** npm:pnpm 只显示 pnpm */
const displayName = (step: InstallStep) => (step.kind === "package" ? appName(step.name) : step.name.replace(/^[^:]+:/, ""));

/** 没装成功的记录里的写法，如 packages:jq */
export const failedKey = (step: InstallStep): string => `${step.kind}s:${step.name}`;

export const ADDED = "其他电脑新加";
export const GONE = "上次没有装或已经卸载";

/** 上次同步后清单新加的、本机卸载过的：说明原因。清单换了新版本、本机装着旧的，照常更新 */
function offSinceSynced(step: InstallStep, plan: ApplyPlan, synced: Manifest, env: RuntimeScan): string | undefined {
  // 记录里只有最外面这份清单，它引用的清单里的内容无从比较
  const entry = plan.sources.at(-1);
  if (step.kind === "package") {
    const { from, installer } = plan.packages.find((p) => p.id === step.name)!;
    if (from !== entry) return undefined;
    const known = Object.hasOwn(synced.packages, step.name) || Object.values(synced.packages).some((p) => p[installer!.kind]?.toLowerCase() === installer!.name.toLowerCase());
    return known ? GONE : ADDED;
  }
  const [items, record, current] = step.kind === "runtime" ? [plan.runtimes, synced.runtimes, env.runtimes] : [plan.tools, synced.tools, env.tools];
  const item = items.find((i) => i.name === step.name)!;
  // 已经装好、只差设为默认的不算卸载过
  if (item.from !== entry || item.defaultFix) return undefined;
  const before = Object.hasOwn(record, step.name) ? [record[step.name]!].flat() : [];
  if (before.length === 0) return ADDED;
  const wanted = [item.wanted].flat();
  const local = [...item.installed, ...current.filter((c) => c.name === step.name).map((c) => c.version)];
  const has = (v: string) => local.some((version) => versionMatches(v, { version, installed: true, active: true }));
  const installed = before.some(has);
  const changed = before.length !== wanted.length || before.some((v) => !wanted.includes(v));
  if (installed && changed) return undefined;
  return local.length > 0 && !installed ? "本机用的是其他版本" : GONE;
}

/** 哪些默认不勾选。synced 是本机上次同步的记录，没有同步过时只看本机自己存过的 */
export function defaultsOff(plan: ApplyPlan, env: RuntimeScan, synced?: SyncedKit): OffStep[] {
  const record = synced?.synced ? synced.kit : synced?.mine;
  const before = record !== undefined ? parseManifest(record, "清单").manifest : undefined;
  return listInstallSteps(plan).flatMap((step) => {
    // 上次选了、没装成功：再装
    if (synced?.failed?.includes(failedKey(step))) return [];
    // macOS 上 kitport 的目录排在最前面，装了就会生效
    const foreign = step.kind === "runtime" && plan.platform === "windows" ? foreignInUse(env, step.name, plan.runtimes.find((r) => r.name === step.name)!.wanted) : undefined;
    const reason = foreign ? `本机在用${foreign}，装了也不会生效` : synced?.gone?.includes(failedKey(step)) ? GONE : before && offSinceSynced(step, plan, before, env);
    // 第一次同步：其他电脑存的都是要装的
    if (reason === ADDED && !synced?.synced) return [];
    return reason ? [{ step, reason }] : [];
  });
}

/** 不能勾选时，用一行说明哪些没有装 */
export function formatOff(off: OffStep[], dryRun = false): string {
  return `${dryRun ? "默认不安装" : "没有安装"}：${off.map((o) => `${displayName(o.step)}（${o.reason}）`).join("、")}${off.some((o) => o.reason === ADDED || o.reason === GONE) ? "。要安装，运行 kp sync 选择" : ""}`;
}

/** 勾选列表下面的一条说明；有 label 的在画面里写成「名称  内容」，没有画面时用 text */
export interface ReviewNote {
  text: string;
  label?: string;
  value?: string;
}

/** 勾选列表里的一行 */
export interface ReviewRow {
  /** 默认不勾选 */
  off?: boolean;
  step: InstallStep;
  name: string;
  detail: string;
  group: string;
}

/** 勾选列表的内容，顺序与 listInstallSteps 一致。own：自己的清单，不用写软件 ID。上次没装或卸载过的只是不勾选，不写原因 */
export function reviewRows(plan: ApplyPlan, off: OffStep[] = [], own = false): { source: string; rows: ReviewRow[] } {
  const steps = listInstallSteps(plan);
  const titles = groupTitles(plan, steps);
  const rows = steps.map((step) => {
    const reason = off.find((o) => sameStep(o.step, step))?.reason;
    const { detail } = describeStep(step, plan);
    const id = step.kind === "package" ? plan.packages.find((p) => p.id === step.name)!.installer!.name : "";
    const parts = [own ? detail.slice(id.length) : detail, reason === GONE ? "" : (reason ?? "")];
    return { step, name: displayName(step), detail: parts.filter(Boolean).join("，"), ...(reason && { off: true }), group: step.kind === "package" ? titles.packages : titles.dev };
  });
  return { source: sourceLine(plan), rows };
}

/** 勾选列表下面的说明，一条一行；要留意的以 ⚠ 开头 */
export function reviewNotes(plan: ApplyPlan, deps: DepsPlan): ReviewNote[] {
  const first = depNames(deps).join("、");
  return [
    ...(first ? [{ text: `会先安装需要用到的 ${first}`, label: "另外安装", value: first === "mise" ? "mise（管理开发环境用）" : first }] : []),
    ...changeNotes(plan, deps).map((text) => (/^会修改 ?/.test(text) ? { text, label: "会修改", value: text.replace(/^会修改 ?/, "") } : { text })),
    ...[...scanWarnings(plan), ...unsupportedNote(plan)].map((text) => ({ text })),
  ];
}

/** 审阅清单。编号与 listInstallSteps 的顺序一致，从 1 开始 */
export function formatReview(plan: ApplyPlan, deps: DepsPlan, options: { dryRun?: boolean; hideSource?: boolean } = {}): string {
  const steps = listInstallSteps(plan);
  const head = `${options.dryRun ? "预览，不会改动本机。" : ""}${options.hideSource ? "" : sourceLine(plan)}`;
  const blocks: string[][] = [head === "" ? [] : [head], scanWarnings(plan)];

  const installs = deps.actions.filter((a) => a.kind.startsWith("install-"));
  if (installs.length > 0) blocks.push(["先安装需要用到的：", ...installs.map((a) => `• ${a.label}（${a.detail}）`)]);

  const label = (s: InstallStep) => {
    const { name, detail } = describeStep(s, plan);
    if (s.kind !== "package") return `${name} ${detail}`;
    const { installer } = plan.packages.find((p) => p.id === s.name)!;
    return `${name}（${installer!.name}）${detail.slice(installer!.name.length)}`;
  };
  const titles = groupTitles(plan, steps);
  const section = (title: string, kinds: InstallStep["kind"][]) => {
    const rows = steps.flatMap((s, i) => (kinds.includes(s.kind) ? [`${i + 1}. ${label(s)}`] : []));
    if (rows.length > 0) blocks.push([`${title}：`, ...rows]);
  };
  section(titles.dev, ["runtime", "tool"]);
  section(titles.packages, ["package"]);

  // 已经装好的不列出来：不需要用户做什么
  blocks.push(changeNotes(plan, deps), unsupportedNote(plan));
  if (options.dryRun && steps.length + deps.actions.length === 0) blocks.push(["没有需要安装的内容。"]);
  return blocks.flat().join("\n");
}

/** 审阅清单后的提问：一行，只列出这次用得上的选择 */
export function reviewPrompt(steps: InstallStep[]): string {
  const hasBoth = steps.some((s) => s.kind === "package") && steps.some((s) => s.kind !== "package");
  return `${["回车安装", ...(steps.length > 1 ? ["输入编号跳过（如 1 3-5）"] : []), ...(hasBoth ? ["s 只装开发工具"] : []), "n 取消"].join("，")}：`;
}

export type ReviewAnswer = { kind: "all" } | { kind: "cancel" } | { kind: "skip"; steps: InstallStep[] } | { kind: "invalid" };

/** 解析审阅清单的回答：回车 / y = 全部，n = 取消，s = 跳过所有软件，编号 = 跳过这些项 */
export function parseReviewAnswer(answer: string, steps: InstallStep[]): ReviewAnswer {
  const text = answer.trim().toLowerCase();
  if (text === "" || text === "y" || text === "yes") return { kind: "all" };
  if (text === "n" || text === "no") return { kind: "cancel" };
  if (text === "s") return { kind: "skip", steps: steps.filter((s) => s.kind === "package") };
  const picked = parseNumbers(text, steps.length);
  return picked ? { kind: "skip", steps: picked.map((n) => steps[n - 1]!) } : { kind: "invalid" };
}

/** 解析「1 3」「1,3」「2-4」这样的编号；有任何一个不对时返回 undefined，避免猜错 */
export function parseNumbers(text: string, max: number): number[] | undefined {
  const picked = new Set<number>();
  for (const part of text.trim().split(/[\s,，、]+/)) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return undefined;
    const [from, to] = [Number(m[1]), Number(m[2] ?? m[1])];
    if (from < 1 || to > max || from > to) return undefined;
    for (let n = from; n <= to; n++) picked.add(n);
  }
  return [...picked].sort((a, b) => a - b);
}

/** 从清单里去掉用户选择跳过的项 */
export function withoutSteps(manifest: ResolvedManifest, skipped: InstallStep[]): ResolvedManifest {
  const drop = <T>(record: Record<string, T>, kind: InstallStep["kind"]): Record<string, T> =>
    Object.fromEntries(Object.entries(record).filter(([name]) => !skipped.some((s) => s.kind === kind && s.name === name)));
  return {
    ...manifest,
    packages: drop(manifest.packages, "package"),
    runtimes: drop(manifest.runtimes, "runtime"),
    tools: drop(manifest.tools, "tool"),
  };
}
