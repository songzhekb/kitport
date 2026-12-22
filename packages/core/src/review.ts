// 安装前的审阅清单：把要装的全部列出来并编号，用户可以按编号跳过；确认后才改动电脑。
import type { ApplyPlan, DefaultFix } from "./apply.ts";
import { platformLabel, shortSource } from "./common.ts";
import type { DepsPlan } from "./deps.ts";
import { listInstallSteps, type InstallStep } from "./install.ts";
import type { ResolvedManifest } from "./manifest.ts";

const DEP_NAMES: Record<string, string> = { "install-brew": "Homebrew", "install-gh": "gh", "install-mise": "mise" };

/** 要安装的全部名称（含准备工作），用于跳过一部分后说明还会装什么 */
export function reviewNames(plan: ApplyPlan, deps: DepsPlan): string[] {
  return [...deps.actions.flatMap((a) => DEP_NAMES[a.kind] ?? []), ...listInstallSteps(plan).map((s) => s.name)];
}

function versionNote(item: { installed: string[]; defaultFix?: DefaultFix }): string {
  if (item.defaultFix) return "（已装好，只需设为默认版本）";
  return item.installed.length > 0 ? `（本机已有 ${item.installed.join("、")}，会保留）` : "";
}

function describeStep(step: InstallStep, plan: ApplyPlan): string {
  const from = (source: string) => (plan.sources.length > 1 ? `（来自 ${shortSource(source)}）` : "");
  if (step.kind === "package") {
    const p = plan.packages.find((x) => x.id === step.name)!;
    return `${p.id}（${p.installer!.name}）${from(p.from)}`;
  }
  if (step.kind === "runtime") {
    const r = plan.runtimes.find((x) => x.name === step.name)!;
    const versions = r.wanted.length > 1 ? `${r.wanted.join("、")}（默认用 ${r.wanted[0]}）` : r.wanted[0];
    return `${r.name} ${versions}${versionNote(r)}${from(r.from)}`;
  }
  const t = plan.tools.find((x) => x.name === step.name)!;
  return `${t.name} ${t.wanted}${versionNote(t)}${from(t.from)}`;
}

/** 哪些版本管理器管哪个运行环境：只在这次要装它时才提示 */
const MANAGED_RUNTIME: Record<string, string> = { pyenv: "python" };

/** 审阅清单。编号与 listInstallSteps 的顺序一致，从 1 开始 */
export function formatReview(plan: ApplyPlan, deps: DepsPlan, options: { dryRun?: boolean } = {}): string {
  const steps = listInstallSteps(plan);
  const blocks: string[][] = [[`${options.dryRun ? "预览，不会改动本机。" : ""}清单：${plan.sources.map(shortSource).join(" → ")}`]];

  if (plan.warnings.length > 0) {
    blocks.push([...plan.warnings.map((w) => `⚠ ${w}`), "  以下结果可能不准确：已经装好的也可能显示为要安装。"]);
  }

  const installs = deps.actions.filter((a) => a.kind.startsWith("install-"));
  if (installs.length > 0) blocks.push(["先安装需要用到的：", ...installs.map((a) => `   ·  ${a.label}\n      ${a.detail}`)]);

  const width = String(steps.length).length;
  const section = (title: string, kinds: InstallStep["kind"][]) => {
    const rows = steps.flatMap((s, i) => (kinds.includes(s.kind) ? [`  ${String(i + 1).padStart(width + 1)}  ${describeStep(s, plan)}`] : []));
    if (rows.length > 0) blocks.push([title, ...rows]);
  };
  section(steps.some((s) => s.kind === "package") ? "开发工具：" : "要安装：", ["runtime", "tool"]);
  section(plan.platform === "windows" ? "软件（较慢；可能会弹出管理员授权窗口，请选「是」）：" : "软件（较慢）：", ["package"]);

  const notes: string[] = [];
  if (deps.actions.some((a) => !a.kind.startsWith("install-"))) {
    notes.push(plan.platform === "windows" ? "会修改用户 PATH" : "会修改 ~/.zshrc");
  }
  for (const manager of deps.conflictingManagers) {
    const runtime = MANAGED_RUNTIME[manager] ?? "node";
    if (steps.some((s) => s.name === runtime)) notes.push(`本机的 ${runtime} 由 ${manager} 管理，kitport 不会改动它，装好后可能仍会用 ${manager} 的版本`);
  }
  if (plan.needWinget) notes.push("⚠ 本机未检测到 winget，软件会安装失败。请先从 Microsoft Store 安装「应用安装程序」");
  if (notes.length > 0) blocks.push(notes);

  // 已经装好的不列出来：不需要用户做什么
  const unsupported = plan.packages.filter((p) => p.status === "unsupported").map((p) => p.id);
  if (unsupported.length > 0) blocks.push([`不适用于 ${platformLabel(plan.platform)}，跳过：${unsupported.join("、")}`]);
  if (options.dryRun && steps.length + deps.actions.length === 0) blocks.push(["没有需要安装的内容。"]);
  return blocks.map((b) => b.join("\n")).join("\n\n");
}

/** 审阅清单后的提问：一行，只列出这次用得上的选择 */
export function reviewPrompt(steps: InstallStep[]): string {
  const hasBoth = steps.some((s) => s.kind === "package") && steps.some((s) => s.kind !== "package");
  return `\n${["回车安装", ...(steps.length > 1 ? ["输入编号跳过（如 1 3）"] : []), ...(hasBoth ? ["s 只装开发工具"] : []), "n 取消"].join("，")}：`;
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
