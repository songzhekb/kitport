// 检查能不能连上 GitHub，登录和切换账号。
import {
  addInstalled,
  checkGitHub,
  currentAccount,
  detectDepsState,
  executeDepsPlan,
  formatDepsProblems,
  isGhLoggedIn,
  listGhAccounts,
  planDeps,
  proxyEnvFor,
  readInstalled,
  switchGhAccount,
  type GitHubCheckResult,
  type Sys,
} from "@kitport/core";
import { withInstallProgress } from "./install-progress.ts";
import { canAsk, CANCELLED, cancelledLook, chooseOne, confirm, type CliIO } from "./io.ts";

export interface NetCheckMemo {
  /** 已经检查过的范围；ghcr 表示连 ghcr.io 也查过 */
  checked?: "github" | "ghcr";
  failure?: GitHubCheckResult;
  proxyUrl?: string;
  /** 这次运行里刚登录的，不用再问要不要换账号 */
  justLoggedIn?: boolean;
  /** 这次运行里换过 gh 的账号 */
  switched?: boolean;
  /** gh 现在登录的账号 */
  login?: string;
  /** 开始时有几条安装记录；用来判断取消前有没有装过 gh */
  recordsBefore?: number;
}

export async function ensureGitHubReachable(
  sys: Sys,
  memo: NetCheckMemo,
  includeGhcr: boolean,
): Promise<boolean> {
  const covered = memo.checked === "ghcr" || (memo.checked === "github" && !includeGhcr);
  if (!memo.failure && !covered) {
    memo.checked = includeGhcr ? "ghcr" : "github";
    const net = await checkGitHub(sys, { includeGhcr });
    if (net.proxy.url) memo.proxyUrl = net.proxy.url;
    if (!net.ok) memo.failure = net;
  }
  return !memo.failure;
}

/**
 * 没有 gh 就先装（事先说明并确认），再在当前终端登录。command 是之后要接着做的命令，why 说明为什么要登录。
 * 不能继续时说明原因或手动步骤，返回退出码；可以继续时返回 undefined。
 */
export async function setUpGitHubAccess(command: string, why: string, yes: boolean, memo: NetCheckMemo, sys: Sys, io: CliIO): Promise<number | undefined> {
  let deps = await detectDepsState(sys);
  if (!deps.ghInstalled) {
    const plan = planDeps(deps, { needMise: false, needGh: true, needBrew: false }, sys.homeDir);
    if (plan.blocker) {
      io.err(`✗ ${plan.blocker}`);
      return 1;
    }
    const text = `${why}，要先安装 ${plan.actions.map((a) => `${a.label}（${a.detail}）`).join("、")}`;
    io.out(text, { step: "登录 GitHub", lines: [text] });
    if (!yes) {
      if (!canAsk(command, io)) return 1;
      if (!(await confirm("安装并登录？[Y/n] ", io))) {
        io.out(CANCELLED, cancelledLook(CANCELLED));
        return 0;
      }
    }
    const result = await withInstallProgress(plan, [], io, (progress) => executeDepsPlan(plan, sys, { proxyUrl: memo.proxyUrl, progress }), "");
    if (!result.ok) {
      // 没有画面时，进度里已经写了原因
      if (io.screen) io.err(formatDepsProblems(result));
      return 1;
    }
    if (result.results.some((r) => r.action.kind === "install-gh" && r.fresh)) await addInstalled(sys, [{ kind: "gh" }]);
    // winget 改的是注册表里的 PATH，刷新后当前进程才能找到刚装好的 gh
    await sys.refreshPath();
    deps = await detectDepsState(sys);
  }
  return (await ensureGitHubLogin(deps.ghInstalled, command, memo, sys, io)) ? undefined : 1;
}

/** 没登录时直接在当前终端运行 gh auth login；找不到 gh、不能交互或登录没完成时，说明怎么手动处理并返回 false */
async function ensureGitHubLogin(
  ghInstalled: boolean,
  command: string,
  memo: NetCheckMemo,
  sys: Sys,
  io: CliIO,
): Promise<boolean> {
  const { proxyUrl } = memo;
  if (!ghInstalled) {
    io.out(
      [
        "",
        "请打开新终端（刚装的 gh 在新终端里才能用），然后运行：",
        "gh auth login",
        command,
      ].join("\n"),
    );
    return false;
  }
  if (await isGhLoggedIn(sys, proxyUrl)) return true;

  const manual = `请先运行 gh auth login，再重新运行 ${command}`;
  if (io.isInteractive && !io.isInteractive()) {
    io.err(`还没有登录 GitHub。${manual}`);
    return false;
  }
  io.screen?.section();
  io.out("在浏览器里输入验证码登录。\n\n• kitport 不读取密码和令牌\n• gh 能访问你所有的私有仓库，kitport 只用存清单的那一个\n");
  await runGhLogin(sys, proxyUrl);
  if (await isGhLoggedIn(sys, proxyUrl)) {
    await addInstalled(sys, [{ kind: "login" }]);
    memo.justLoggedIn = true;
    io.out("✓ 已登录 GitHub");
    return true;
  }
  io.err(`GitHub 登录没有完成。重新运行 ${command} 再试`);
  return false;
}

export const runGhLogin = (sys: Sys, proxyUrl: string | undefined) =>
  sys.execInteractive("gh", ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"], { env: proxyEnvFor(proxyUrl) });

/** 换成另一个 GitHub 账号：选已经登录过的，或登录新的。没有换成时说明原因，调用方接着用原来的账号 */
export async function switchAccount(current: string, proxyUrl: string | undefined, sys: Sys, io: CliIO): Promise<void> {
  const { logins, fromEnv } = await listGhAccounts(sys, proxyUrl);
  if (fromEnv) {
    io.err(`✗ 换不了：现在用的是环境变量 ${fromEnv} 里的账号。先去掉这个环境变量，再重新运行。`);
    return;
  }
  const others = logins.filter((l) => l.toLowerCase() !== current.toLowerCase());
  let picked: string | undefined;
  if (others.length > 0) {
    const rows = [...others.map((name) => ({ name, login: name as string | undefined })), { name: "登录另一个账号", login: undefined }];
    const row = await chooseOne("换成哪个 GitHub 账号？", rows, rows[0]!, "下一步", io);
    if (!row) return;
    picked = row.login;
  }
  if (picked) {
    const error = await switchGhAccount(sys, picked);
    if (error) io.err(`✗ 没有换成 ${picked}：${error}`);
  } else {
    io.out(`浏览器里登录着 ${current} 时，用无痕窗口打开：\nhttps://github.com/login/device`);
    await runGhLogin(sys, proxyUrl);
  }
  const now = await currentAccount(sys, { proxyUrl });
  if (!now.ok) io.err(`✗ ${now.message}`);
  else if (now.login !== current) io.out(`✓ 已换成 ${now.login}`);
  else if (!picked) io.out(`现在还是 ${current}，没有换。`);
}

/** 取消时的说明：已经装了 gh、登录或换过账号时，不能说没有改动 */
export async function cancelledText(memo: NetCheckMemo, sys: Sys): Promise<string> {
  const changed = memo.justLoggedIn || memo.switched || (await readInstalled(sys)).length > (memo.recordsBefore ?? Infinity);
  return changed ? "已取消，没有安装清单里的内容。" : CANCELLED;
}
