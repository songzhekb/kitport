// gh 里已经登录的 GitHub 账号，以及换账号。登录信息都由 gh 保管，这里只读账号名。
import { failureReason } from "./common.ts";
import { proxyEnvFor } from "./network.ts";
import type { Sys } from "./sys.ts";

const HOST = ["--hostname", "github.com"];
const TIMEOUT_MS = 15000;

export interface GhAccounts {
  /** 可以直接换过去的账号（不含登录已失效的） */
  logins: string[];
  /** 当前账号来自这个环境变量（如 GH_TOKEN）：gh 总是优先用它，换不了 */
  fromEnv?: string;
}

/** 当前账号能不能用。登录过几个账号时，只要有一个失效 gh 就返回非 0，所以还要看当前账号那一段 */
export async function isGhLoggedIn(sys: Sys, proxyUrl?: string): Promise<boolean> {
  const res = await sys.exec("gh", ["auth", "status", ...HOST], { env: proxyEnvFor(proxyUrl), timeoutMs: TIMEOUT_MS });
  return res.exitCode === 0 || /Logged in to github\.com account \S+ \([^)]*\)\s+- Active account: true/.test(`${res.stdout}\n${res.stderr}`);
}

/** 从 gh auth status 的文字里读：「✓ Logged in to github.com account alice (keyring)」。旧版本的 gh 没有 JSON 输出 */
export async function listGhAccounts(sys: Sys, proxyUrl?: string): Promise<GhAccounts> {
  const res = await sys.exec("gh", ["auth", "status", ...HOST], { env: proxyEnvFor(proxyUrl), timeoutMs: TIMEOUT_MS });
  const found = [...`${res.stdout}\n${res.stderr}`.matchAll(/Logged in to github\.com account (\S+) \(([^)]*)\)/g)];
  const isEnv = (source: string) => /^(GH|GITHUB)_TOKEN$/.test(source);
  return {
    logins: [...new Set(found.filter((m) => !isEnv(m[2]!)).map((m) => m[1]!))],
    fromEnv: found.find((m) => isEnv(m[2]!))?.[2],
  };
}

/** 换成已经登录过的账号；失败时返回原因 */
export async function switchGhAccount(sys: Sys, login: string): Promise<string | undefined> {
  const res = await sys.exec("gh", ["auth", "switch", ...HOST, "--user", login], { timeoutMs: TIMEOUT_MS });
  return res.exitCode === 0 ? undefined : failureReason(res, TIMEOUT_MS);
}
