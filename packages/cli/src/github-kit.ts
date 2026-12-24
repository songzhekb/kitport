// 登录 GitHub，找到或选择清单仓库。
import {
  currentAccount,
  findKitRepos,
  formatGitHubCheckResult,
  isGhLoggedIn,
  isGitHubRef,
  listGhAccounts,
  readLastManifest,
  switchGhAccount,
  type KitRepo,
  type Sys,
} from "@kitport/core";
import { cancelledText, ensureGitHubReachable, runGhLogin, setUpGitHubAccess, switchAccount, type NetCheckMemo } from "./github-access.ts";
import { CANCELLED, cancelledLook, chooseOne, confirm, withBusy, type CliIO } from "./io.ts";

/** 有好几份清单、或第一次用这个账号时让用户选；上次用过的直接用。取消或不能提问时返回 undefined */
export async function pickKitRepo(repos: KitRepo[], canSwitch: boolean, last: string | undefined, io: CliIO): Promise<KitRepo | "switch" | undefined> {
  const used = repos.find((r) => last?.toLowerCase() === `github:${r.fullName}`.toLowerCase());
  if (used) return used;
  if (repos.length === 1 && !canSwitch) return repos[0]!;
  if (io.isInteractive?.() === false) {
    io.err([...repos.map((r) => `${r.fullName}（${r.updatedAt.slice(0, 10)} 更新）`), `找到几份清单，请写明用哪一份，例如 kp apply ${repos[0]!.fullName}`].join("\n"));
    return undefined;
  }
  // 电脑上原来登录的可能是别的账号
  const rows = [
    ...repos.map((repo) => ({ name: repo.fullName, detail: `${repo.updatedAt.slice(0, 10)} 更新`, repo: repo as KitRepo | "switch" })),
    ...(canSwitch ? [{ name: "其他 GitHub 账号", detail: "", repo: "switch" as const }] : []),
  ];
  return (await chooseOne("用哪份清单？", rows, rows[0]!, "下一步", io))?.repo;
}

/** 登录 GitHub 并找到清单仓库；switchFirst：先换账号。不能继续时返回退出码 */
export async function findGitHubKit(options: { yes: boolean; dryRun: boolean; canSwitch: boolean; switchFirst: boolean; /** 清单在别的账号下、用户选了改用现在的账号 */ moveHere?: () => Promise<number> }, memo: NetCheckMemo, sys: Sys, io: CliIO): Promise<KitRepo | number> {
  const { yes, dryRun, canSwitch } = options;
  if (!(await withBusy(io, "正在检查网络…", () => ensureGitHubReachable(sys, memo, false)))) {
    io.err(formatGitHubCheckResult(memo.failure!, "kp sync"));
    return 1;
  }
  if (dryRun) {
    // 预览不改动本机，所以不装 gh、不登录
    if (!(await isGhLoggedIn(sys, memo.proxyUrl))) {
      io.err("还没有登录 GitHub，找不到你的清单。请先运行 kp sync，按提示登录。");
      return 1;
    }
  } else {
    const exitCode = await setUpGitHubAccess("kp sync", "读取清单要登录 GitHub", yes, memo, sys, io);
    if (exitCode !== undefined) return exitCode;
  }
  // 刚登录的就是要用的账号，不用再换
  let from: string | undefined;
  if (options.switchFirst && !memo.justLoggedIn) {
    const account = await currentAccount(sys, { proxyUrl: memo.proxyUrl });
    if (account.ok) await switchAccount((from = account.login), memo.proxyUrl, sys, io);
  }
  // 换账号时就是不用上次那份
  const last = options.switchFirst ? undefined : await readLastManifest(sys);
  for (;;) {
    const found = await withBusy(io, "正在查找你的清单…", () => findKitRepos(sys, { proxyUrl: memo.proxyUrl }));
    if (!found.ok) {
      io.err(`✗ ${found.message}`);
      return 1;
    }
    const { account, repos } = found;
    memo.login = account.login;
    // 清单在别的账号下：可能是在别处换过 gh 的账号
    const owner = last !== undefined && isGitHubRef(last) ? last.slice("github:".length).split("/")[0]! : undefined;
    if (options.moveHere && owner !== undefined && owner.toLowerCase() !== account.login.toLowerCase() && !repos.some((r) => `github:${r.fullName}`.toLowerCase() === last!.toLowerCase())) {
      const rows = [{ name: `换回 ${owner}`, back: true }, { name: `改用 ${account.login} 的清单`, back: false }];
      const row = await chooseOne(`现在登录的是 ${account.login}，清单在 ${owner} 下`, rows, rows[0]!, "确定", io);
      if (!row) {
        io.out(CANCELLED, cancelledLook(CANCELLED));
        return 0;
      }
      if (!row.back) return options.moveHere();
      const { logins } = await listGhAccounts(sys, memo.proxyUrl);
      const saved = logins.find((l) => l.toLowerCase() === owner.toLowerCase());
      const error = saved === undefined ? void (await runGhLogin(sys, memo.proxyUrl)) : await switchGhAccount(sys, saved);
      if (error) {
        io.err(`✗ 没有换成 ${owner}：${error}`);
        return 1;
      }
      memo.switched = true;
      continue;
    }
    if (from !== undefined && account.login !== from) memo.switched = true;
    from = account.login;
    if (repos.length === 0) {
      io.err(
        [
          `账号 ${account.login} 下没有找到 kitport 清单${account.accessUnknown ? "，也可能是当前登录没有权限读取它" : ""}。`,
          canSwitch ? "第一次使用：运行 kp sync，选「保存」。" : "清单在别的账号下：运行 gh auth login 换账号。第一次使用：运行 kp sync，选「保存」。",
        ].join("\n"),
      );
      if (!canSwitch || !(await confirm("清单在别的账号下？换账号 [y/N] ", io, false))) return 1;
    } else {
      const picked = await pickKitRepo(repos, canSwitch && !memo.justLoggedIn, last, io);
      if (!picked) {
        // 不能提问时已经说明了怎么写
        if (io.isInteractive?.() === false) return 1;
        io.out(await cancelledText(memo, sys));
        return 0;
      }
      if (picked !== "switch") {
        io.out(`✓ 找到你的清单 ${picked.fullName}（${picked.updatedAt.slice(0, 10)} 更新）`, { step: "读取清单", detail: picked.fullName });
        if (!picked.private) io.out("⚠ 这个仓库是公开的，任何人都能看到你的清单。建议在 GitHub 上改为私有。");
        return picked;
      }
    }
    await switchAccount(account.login, memo.proxyUrl, sys, io);
  }
}
