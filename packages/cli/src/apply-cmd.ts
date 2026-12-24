// kp apply：按清单安装。kp sync 还原时也走这里。
import {
  ADDED,
  addInstalled,
  appName,
  appsRoot,
  blockedNames,
  checkMachine,
  countInstallActions,
  defaultsOff,
  detectDepsState,
  devRoot,
  displayNames,
  executeDepsPlan,
  executeInstallPlan,
  failedKey,
  findApp,
  formatDepsProblems,
  formatGitHubCheckResult,
  formatInstallSummary,
  formatOff,
  formatReview,
  formatShadowedVersions,
  GONE,
  inactiveNames,
  installedRecords,
  isConfirmed,
  listInstallSteps,
  parseReviewAnswer,
  planApply,
  planDeps,
  readInstalled,
  rescanMise,
  reviewNames,
  reviewNotes,
  reviewPrompt,
  reviewRows,
  saveInstallLog,
  scanFor,
  scanRuntimes,
  unconfirmedNames,
  usableVersions,
  VERSION,
  withInstalledPackages,
  withoutCurrent,
  withoutSteps,
  type CheckReport,
  type InstallStep,
  type InstallStepResult,
  type MachineState,
  type ResolvedManifest,
  type SyncedKit,
  type Sys,
} from "@kitport/core";
import { pickInstall } from "./apply-view.ts";
import { cancelledText, ensureGitHubReachable, setUpGitHubAccess, type NetCheckMemo } from "./github-access.ts";
import { chooseDir, placesIn, takeDir, type Movable } from "./install-dir.ts";
import { withInstallProgress } from "./install-progress.ts";
import { askUntilValid, canAsk, CANCELLED, cancelledLook, confirm, quoteArg, SCANNING, withBusy, type CliIO } from "./io.ts";
import { loadManifestForCli, rememberTarget, resolveTarget } from "./manifest-target.ts";
import type { InstallRow } from "./sync-rows.ts";
import type { Note } from "./views.ts";

/**
 * kp apply 结束前确认实际用到的版本：装好了不等于会用到（nvm 等可能排在前面）。
 * 先刷新 PATH，按「新终端里的样子」检查；macOS 的 PATH 由 ~/.zshrc 决定、当前进程刷新不了，还没生效时不检查。
 */
async function checkActualVersions(
  resolved: ResolvedManifest,
  state: MachineState,
  shimsDir: string,
  sys: Sys,
  io: CliIO,
): Promise<CheckReport | undefined> {
  if (Object.keys(resolved.runtimes).length + Object.keys(resolved.tools).length === 0) return undefined;
  if (sys.platform === "windows") await sys.refreshPath();
  else if (!(sys.env("PATH") ?? "").split(":").includes(shimsDir)) return undefined;
  return withBusy(io, "正在确认能否使用…", () => checkMachine(resolved, sys, state));
}

/** 装完后要用户留意的：没能确认的，以及实际用的不是清单版本的 */
function reportNotice(report: CheckReport | undefined): string | undefined {
  if (!report) return undefined;
  const unconfirmed = unconfirmedNames(report);
  const parts = [unconfirmed.length > 0 ? `⚠ 没能确认能否使用：${unconfirmed.join("、")}` : undefined, formatShadowedVersions(report)];
  return parts.filter((t) => t !== undefined).join("\n") || undefined;
}

/** 有的项目没有生效时，这次装的里面真正能用的；全部都生效时返回 undefined */
function workingNames(results: InstallStepResult[], report: CheckReport): string[] | undefined {
  const inactive = inactiveNames(report);
  if (!results.some((r) => r.step.kind !== "package" && inactive.has(r.step.name))) return undefined;
  const names = displayNames(report);
  return results
    .filter((r) => r.status === "done" && (r.step.kind === "package" || !inactive.has(r.step.name)))
    .map((r) => (r.step.kind === "package" ? r.step.name : (names.get(r.step.name) ?? r.step.name)));
}

/** 自动处理不了时（目录写在系统 PATH 里），帮用户打开设置页面，不用自己找 */
async function offerAliasSettings(report: CheckReport | undefined, yes: boolean, sys: Sys, io: CliIO): Promise<void> {
  const names = report ? blockedNames(report) : [];
  if (names.length === 0 || yes || sys.platform !== "windows" || (io.isInteractive && !io.isInteractive())) return;
  if (!(await confirm(`还差一步，${names.join("、")} 才能使用。现在打开设置页面？[Y/n] `, io))) return;
  const res = await sys.exec("cmd", ["/d", "/c", "start", "", "ms-settings:advanced-apps"], { timeoutMs: 10000 });
  io.out(res.exitCode === 0 ? "请在打开的页面里点「应用执行别名」，按上面的说明关闭，再打开新终端。" : "没能打开设置页面，请按上面的说明手动打开。");
}

/** kp sync 找到清单后走 kp apply 的流程：提示里写 kp sync，不重复检查网络，本机已经在用的版本不重装 */
export interface SyncContext {
  memo: NetCheckMemo;
  /** 重新运行时用的命令；写了清单文件时带上它 */
  command: string;
  /** 本机上次同步时的清单；第一次没有 */
  synced?: SyncedKit;
  /** 有软件设置要还原：可以一个软件都不装，继续往下走 */
  hasSettings: boolean;
  /** 清单能读懂 */
  loaded?: boolean;
  /** 清单的文字 */
  kit?: string;
  /** 下次默认再装的，写法见 SyncedKit；还没走到安装那一步时没有 */
  failed?: string[];
  /** 没装成功的软件，如 zed */
  failedApps: string[];
  /** 哪一份清单，见 SyncedKit.place */
  place: string;
  /** 有画面时：和要还原的设置、本机的变化放在一页里选。返回不装的；cancel 是整个取消 */
  choose?: (install: InstallRows) => Promise<InstallStep[] | "cancel">;
  /** 什么都不用做时说的话；没有时写「软件和开发环境都已装好」 */
  nothing?: string;
  /** 本机有没有装过东西：装了要重新扫描 */
  changed?: boolean;
  /** 全部做完后再告诉用户的，如重新打开终端 */
  closing: string[];
  /** 停下来先做别的，如选文件、换地方；不说「已取消」 */
  next?: () => Promise<number>;
  /** 用户取消勾选的软件 */
  skipped: string[];
  /** 这次要安装的软件 */
  installing: string[];
  /** 选好软件后、开始下载前，问要不要还原设置；cancel 是整个取消。没有要装的时由 kp sync 自己问 */
  askSettings: () => Promise<"cancel" | undefined>;
  /** 用户在确认时取消了：后面的软件设置也不动 */
  cancelled?: boolean;
}

/** 可以装的，给一页同步用 */
export interface InstallRows {
  rows: InstallRow[];
  /** 如 zed */
  appOf: (step: InstallStep) => string | undefined;
  offline: boolean;
  /** 跳过这些时要告诉用户的 */
  notes: (skipped: InstallStep[]) => Note[];
}

export async function handleApply(args: string[], sys: Sys, io: CliIO, sync?: SyncContext): Promise<number> {
  let input: string | undefined;
  let dryRun = false;
  let devOnly = false;
  let yes = false;
  const { rest, dir } = takeDir(args);

  for (const arg of rest) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--dev-only") {
      devOnly = true;
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "-h" || arg === "--help") {
      io.out("用法：kp apply [地址] [--dry-run] [--dev-only] [--yes] [--dir 位置]");
      return 0;
    } else if (arg.startsWith("-")) {
      io.err(`未知选项：${arg}\n用法：kp apply [地址] [--dry-run] [--dev-only] [--yes] [--dir 位置]`);
      return 1;
    } else if (input === undefined) {
      input = arg;
    } else {
      io.err(`参数过多：${arg}\n用法：kp apply [地址] [--dry-run] [--dev-only] [--yes] [--dir 位置]`);
      return 1;
    }
  }

  const target = await resolveTarget(input, "apply", sys, io);
  if (!target) return 1;

  const ref = quoteArg(target);
  // 用的是上次的清单时，重新运行也不用写
  const retryCommand = `${sync ? sync.command : input === undefined ? "kp apply" : `kp apply ${ref}`}${devOnly ? " --dev-only" : ""}${dryRun ? " --dry-run" : ""}`;
  const memo: NetCheckMemo = sync?.memo ?? {};
  memo.recordsBefore ??= (await readInstalled(sys)).length;
  const cancel = async (): Promise<number> => {
    if (!sync?.next) {
      const text = await cancelledText(memo, sys);
      io.out(text, cancelledLook(text));
    }
    if (sync) sync.cancelled = true;
    return 0;
  };

  let loaded = await loadManifestForCli(target, retryCommand, sys, io, memo, !dryRun);
  if (loaded.loginRequired) {
    const exitCode = await setUpGitHubAccess(`kp apply ${ref}`, "读取不到这份清单：地址可能写错了，或者是私有仓库。\n私有仓库要先登录 GitHub", yes, memo, sys, io);
    if (exitCode !== undefined) return exitCode;
    loaded = await loadManifestForCli(target, retryCommand, sys, io, memo);
  }
  if (!loaded.resolved) return 1;
  const { proxyUrl } = loaded;
  let manifest = loaded.resolved;
  if (devOnly) manifest = { ...manifest, packages: {} };
  // 清单能读到就记住；取消安装后可以直接运行 kp check
  if (!sync || !dryRun) await rememberTarget(target, sys);
  if (sync) [sync.loaded, sync.kit] = [true, loaded.text];

  const { screen } = io;
  const interactive = io.isInteractive?.() !== false;
  const willPick = screen !== undefined && !yes && !dryRun && interactive;

  // 第一次运行 winget 时可能要十几秒（更新软件源），先告诉用户在做什么
  const [deps, machine, env] = await withBusy(io, SCANNING, () =>
    Promise.all([detectDepsState(sys), scanFor(sys, manifest), sync || (willPick && Object.keys(manifest.runtimes).length > 0) ? scanRuntimes(sys) : undefined]),
  );
  if (sync && env) {
    const { skipped, ...rest } = withoutCurrent(manifest, env);
    manifest = rest;
    if (skipped.length > 0) io.out(`没有安装 ${skipped.join("、")}：本机的同类环境是你自己装的，不改动`);
  }
  let installDir: string | undefined;
  const makePlans = (resolved: ResolvedManifest) => {
    const plan = planApply(resolved, machine);
    const needPython = "python" in resolved.runtimes;
    const needMise = Object.keys(resolved.runtimes).length + Object.keys(resolved.tools).length > 0;
    // 有软件要用 brew 装时才需要 Homebrew；要用它装 mise 的情况由 planDeps 判断。gh 只在读私有清单时才装，这里不需要
    return { plan, depsPlan: planDeps(deps, { needMise, needGh: false, needBrew: plan.needBrew, needPython, miseDataDir: installDir && devRoot(installDir) }, sys.homeDir) };
  };
  let { plan, depsPlan } = makePlans(manifest);

  // kp sync 刚说过用的是哪份清单；清单引用了别的清单时才再列出来
  const hideSource = sync !== undefined && plan.sources.length === 1;
  /** 这些步骤里的软件，如 zed */
  const appKeys = (steps: InstallStep[]) =>
    steps.flatMap((s) => {
      const installer = plan.packages.find((p) => s.kind === "package" && p.id === s.name)?.installer;
      return (installer && findApp(installer.kind, installer.name)?.key) ?? [];
    });
  /** 因为连不上 GitHub 才没装的：下次默认再装 */
  let postponed: string[] = [];
  const noteFailed = (steps: InstallStep[]) => {
    if (sync) [sync.failed, sync.failedApps] = [[...postponed, ...steps.map(failedKey)], appKeys(steps)];
  };
  const noteInstalling = () => {
    const steps = listInstallSteps(plan);
    if (sync) sync.installing = appKeys(steps);
    // 装好之前都算没成功：中途停下时下次还会再装
    noteFailed(steps);
  };
  const leaveOut = (steps: InstallStep[]) => {
    sync?.skipped.push(...appKeys(steps));
    manifest = withoutSteps(manifest, steps);
    ({ plan, depsPlan } = makePlans(manifest));
  };
  const off = env ? defaultsOff(plan, env, sync?.synced) : [];
  /** 不能勾选时，说明哪些没有装 */
  const leftOut: string[] = [];
  if (!willPick && off.length > 0) {
    leaveOut(off.map((o) => o.step));
    leftOut.push(formatOff(off, dryRun));
  }
  if (dryRun) {
    noteInstalling();
    io.out([formatReview(plan, depsPlan, { dryRun: true, hideSource }), ...leftOut].join("\n"));
    if (depsPlan.blocker) io.out(`⚠ ${depsPlan.blocker}`);
    return 0;
  }
  if (depsPlan.blocker) {
    io.err(`✗ ${depsPlan.blocker}`);
    return 1;
  }

  // 已经装过 mise 的电脑，开发环境留在原来的位置：换了位置，已装的版本就认不出来了
  const movableIn = (steps: InstallStep[]): Movable => ({
    apps: steps.some((s) => s.kind === "package"),
    dev: steps.some((s) => s.kind !== "package") && !deps.miseInstalled && !deps.miseDirCustomized,
  });
  /** 确定安装位置，重新生成计划；不能继续时返回退出码 */
  const applyDir = async (canPrompt: boolean): Promise<number | undefined> => {
    const chosen = await chooseDir(dir, canPrompt, sys, io);
    if (chosen.error) {
      if (chosen.error === CANCELLED) await cancel();
      else io.err(chosen.error);
      return 1;
    }
    installDir = chosen.dir;
    ({ plan, depsPlan } = makePlans(manifest));
    return undefined;
  };
  const needsDir = () => Object.values(movableIn(listInstallSteps(plan))).some(Boolean);
  // 写了 --dir 时，没有要装的也记住，以后装的软件用这个位置
  if (needsDir() || dir !== undefined) {
    const failed = await applyDir(false);
    if (failed !== undefined) return failed;
  }
  const checkNetwork = () => ensureGitHubReachable(sys, memo, sys.platform === "macos");
  const reachable = () => (screen ? withBusy(io, "正在检查网络…", checkNetwork) : checkNetwork());
  // 开发环境要从 GitHub 下载：连不上时先不选，软件照样能装
  const dev = listInstallSteps(plan).filter((s) => s.kind !== "package");
  const offline = !yes && interactive && dev.length > 0 && !(await reachable());
  const isOff = (step: InstallStep) => off.some((o) => failedKey(o.step) === failedKey(step));
  if (offline && !willPick) {
    postponed = dev.map(failedKey);
    leaveOut(dev);
    leftOut.push(`现在连不上 GitHub，没有安装开发环境：${dev.map((s) => s.name.replace(/^[^:]+:/, "")).join("、")}。连上后重新运行 ${retryCommand}`);
  }
  const planned = listInstallSteps(plan);
  const placeNotes = () => (installDir ? placesIn(installDir, movableIn(listInstallSteps(plan))) : []);
  const driveNotes = placeNotes();
  const skipAll = (steps: InstallStep[]) => {
    sync?.skipped.push(...appKeys(steps));
    noteFailed([]);
    if (!sync?.choose) io.out("没有安装软件。");
    return 0;
  };
  const installNotes = (skip: InstallStep[]): Note[] => {
    const next = makePlans(withoutSteps(manifest, skip));
    return [...(installDir ? placesIn(installDir, movableIn(listInstallSteps(next.plan))) : []), ...reviewNotes(next.plan, next.depsPlan)].map((n) => ({ ...n, warn: n.text.startsWith("⚠") }));
  };
  // 有画面时，勾选页和进度里会列出要装的内容，不重复输出
  const canPick = willPick && planned.length > 0;
  if (willPick && sync?.choose) {
    const skipped = await sync.choose({
      rows: (planned.length > 0 ? reviewRows(plan, off, hideSource).rows : []).map((r) => {
        const reason = off.find((o) => failedKey(o.step) === failedKey(r.step))?.reason;
        // 其他电脑新加的列在页面里，默认勾选
        if (reason === ADDED) return { ...r, off: false };
        return reason === undefined || reason === GONE ? r : { ...r, inUse: true };
      }),
      appOf: (step) => appKeys([step])[0],
      offline,
      notes: (skip) => installNotes(skip),
    });
    if (skipped === "cancel") return cancel();
    if (offline) postponed = skipped.filter((s) => s.kind !== "package" && !isOff(s)).map(failedKey);
    if (planned.length > 0 && skipped.length === planned.length) return skipAll(skipped);
    if (skipped.length > 0) leaveOut(skipped);
  } else if (canPick) {
    const review = reviewRows(plan, off, hideSource);
    const skipped = await pickInstall(
      {
        ...review,
        source: hideSource ? undefined : review.source,
        allowEmpty: sync !== undefined || planned.every((s) => isOff(s) || (offline && s.kind !== "package")),
        hasSettings: sync?.hasSettings,
        offline,
        notes: installNotes,
      },
      screen,
    );
    if (!skipped) return cancel();
    if (offline) postponed = skipped.filter((s) => s.kind !== "package" && !isOff(s)).map(failedKey);
    if (skipped.length === planned.length) return skipAll(skipped);
    if (skipped.length > 0) leaveOut(skipped);
  } else if (leftOut.length > 0 && planned.length + depsPlan.actions.length === 0) {
    io.out([formatReview(plan, depsPlan, { hideSource }), ...leftOut].filter(Boolean).join("\n"));
    noteFailed([]);
    return 0;
  } else if (screen && yes && planned.length > 0) {
    const notes = [...[...driveNotes, ...reviewNotes(plan, depsPlan)].map((n) => n.text), ...leftOut];
    if (notes.length > 0) io.out(notes.join("\n"));
  } else {
    // 没有要装的时，画面里清单名写成一步
    const asStep = screen && !sync && planned.length + depsPlan.actions.length === 0;
    if (asStep) screen.step("读取清单", reviewRows(plan).source.replace(/^清单：/, ""));
    const review = [formatReview(plan, depsPlan, { hideSource: hideSource || Boolean(asStep) }), ...driveNotes.map((n) => n.text), ...leftOut].filter(Boolean);
    if (review.length > 0) io.out(review.join("\n"));
  }
  if (depsPlan.actions.length === 0 && listInstallSteps(plan).length === 0) {
    const report = await checkActualVersions(manifest, machine, deps.miseShimsDir, sys, io);
    const shadowed = report && formatShadowedVersions(report);
    const nothing = sync ? (sync.nothing ?? "✓ 软件和开发环境都已装好") : "✓ 软件和开发环境都和清单一致";
    if (shadowed) io.out(`✓ 清单里的内容都已经装好。\n${shadowed}`);
    else if (!report || report.ok) nothing && io.out(nothing, { end: nothing.replace(/^✓ /, "") });
    else io.out("✓ 清单里的内容都已经装好。可以运行 kp check 确认实际用到的版本。");
    await offerAliasSettings(report, yes, sys, io);
    noteFailed([]);
    return 0;
  }

  if (!yes && !canPick) {
    if (!canAsk(retryCommand, io)) return 1;
    const steps = listInstallSteps(plan);
    if (steps.length === 0) {
      if (!(await confirm("继续？[Y/n] ", io))) return cancel();
    } else {
      const answer = await askUntilValid(
        reviewPrompt(steps),
        (text) => {
          const parsed = parseReviewAnswer(text, steps);
          return parsed.kind === "invalid" ? undefined : parsed;
        },
        io,
      );
      const none = answer?.kind === "skip" && answer.steps.length === steps.length;
      if (none && sync) return skipAll(steps);
      if (!answer || answer.kind === "cancel" || none) return cancel();
      if (answer.kind === "skip") {
        leaveOut(answer.steps);
        io.out(`跳过：${answer.steps.map((s) => s.name).join("、")}\n将安装：${reviewNames(plan, depsPlan).join("、")}`);
      }
    }
  }

  // 勾选完再选位置：没有要装的就不用选
  if (!installDir && !yes && needsDir()) {
    const failed = await applyDir(true);
    if (failed !== undefined) return failed;
    if (installDir) {
      const text = placeNotes().map((n) => n.text).join("，");
      io.out(text, { lines: [`✓ ${text}`] });
    }
  }
  noteInstalling();
  if (sync) sync.changed = true;
  if ((await sync?.askSettings()) === "cancel") return cancel();

  // 要从 GitHub 下载东西时才检查：只改本地 PATH 不联网；winget 的软件来自各自的网站，下载失败的单独列出来
  const steps = listInstallSteps(plan);
  const needsGitHub = countInstallActions(depsPlan) > 0 || steps.some((s) => s.kind !== "package" || sys.platform === "macos");
  if (needsGitHub && !(await reachable())) {
    io.err(formatGitHubCheckResult(memo.failure!, retryCommand));
    return 1;
  }

  let depsOk = true;
  let miseUnavailable: string | undefined;
  let backupPath: string | undefined;
  // 装好一项记一项，中途按 Ctrl+C 也不会漏。扫描出错时分不清是不是本来就有的，不记，避免 kp reset 误删
  const recordStep = async (result: InstallStepResult) => {
    if (machine.warnings.length === 0) await addInstalled(sys, installedRecords(plan, { results: [result] }));
  };
  let problemText: string | undefined;
  const startedAt = new Date();
  const installResult = await withInstallProgress(depsPlan, steps, io, async (progress) => {
    if (depsPlan.actions.length > 0) {
      const depsResult = await executeDepsPlan(depsPlan, sys, { proxyUrl, progress });
      const problems = formatDepsProblems(depsResult);
      // 进度画面还在更新，等它结束再输出
      if (problems && screen) problemText = problems;
      else if (problems) io.out(problems);
      backupPath = depsResult.results.find((r) => r.backupPath)?.backupPath;
      depsOk = depsResult.ok;
      const fresh = (kind: string) => depsResult.results.some((r) => r.action.kind === kind && r.fresh);
      await addInstalled(sys, [
        ...(fresh("install-mise") ? [{ kind: "mise" as const }] : []),
        ...(fresh("set-mise-dir") ? [{ kind: "mise-dir" as const }] : []),
        ...(fresh("enable-mise-shims") ? [{ kind: "shims" as const }] : []),
        ...depsResult.results.flatMap((r) => (r.movedFromBefore ? [{ kind: "path-order" as const, name: r.movedFromBefore }] : [])),
      ]);
      if (depsResult.results.some((r) => r.action.kind === "install-mise" && r.status === "failed")) {
        miseUnavailable = "mise 没装成功（见上方），这一项没有安装";
      }
      // 刚装的 mise 在当前进程里还找不到：刷新 PATH，接下来的安装才能用上
      if (depsResult.needNewTerminal) await sys.refreshPath();
    }
    return steps.length > 0 ? executeInstallPlan(plan, sys, { proxyUrl, miseUnavailable, progress, onStepDone: recordStep, appsRoot: installDir && appsRoot(installDir) }) : undefined;
  }, undefined, sync && "没有装上，下次同步会再试");
  if (problemText) io.out(problemText);
  const totalMs = Date.now() - startedAt.getTime();
  if (installResult) {
    const items = installResult.results.map((r) => ({ name: r.step.name, kind: r.step.kind, ok: r.status === "done", ...(r.error !== undefined && { error: r.error }), totalMs: r.totalMs ?? 0, waitMs: r.waitMs, prefetched: r.prefetched }));
    await saveInstallLog(sys, { version: VERSION, startedAt: startedAt.toISOString(), totalMs, items });
  }

  const finish = async (results: InstallStepResult[], report: CheckReport | undefined) => {
    const text = formatInstallSummary(
      { results },
      {
        usable: report && usableVersions(report),
        working: report && workingNames(results, report),
        notice: reportNotice(report),
        confirmed: report && isConfirmed(report),
        backupDir: backupPath?.replace(/[\\/][^\\/]+$/, ""),
        retryCommand: sync?.command,
      },
    );
    const [first = "", ...others] = text.split("\n\n");
    const ok = first.startsWith("✓");
    const below = others.join("\n\n");
    // kp sync 后面还有别的步骤：装好的上面已经列了，要做的事留到最后说
    if (sync && ok && below) sync.closing.push(below);
    // 没装上的上面已经写了；只补充看得懂的原因
    const reasons = results.flatMap((r) => (r.status === "failed" && r.error && !/^退出码/.test(r.error) ? [`• ${r.step.kind === "package" ? appName(r.step.name) : r.step.name}：${r.error.replace(/（退出码 -?\d+）$/, "")}`] : []));
    io.out(text, sync ? { lines: ok ? [] : [...reasons, ...(others.at(-1)?.startsWith("处理好后") ? [] : others.slice(others.findIndex((t) => t.startsWith("处理好后")) + 1))] } : { end: first.replace(/^[✓✗] /, ""), tone: ok ? "ok" : "warn", lines: below ? [below] : [] });
    await offerAliasSettings(report, yes, sys, io);
  };

  noteFailed((installResult?.results ?? []).filter((r) => r.status === "failed").map((r) => r.step));
  if (!installResult) {
    if (!depsOk) return 1;
    await finish([], await checkActualVersions(manifest, machine, deps.miseShimsDir, sys, io));
    return 0;
  }

  const report = miseUnavailable
    ? undefined
    : await checkActualVersions(manifest, withInstalledPackages(await rescanMise(sys, machine), plan, installResult), deps.miseShimsDir, sys, io);
  backupPath ??= installResult.miseConfigBackup;
  await finish(installResult.results, report);
  return depsOk && installResult.ok ? 0 : 1;
}
