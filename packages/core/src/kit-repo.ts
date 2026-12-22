// 在 GitHub 上查找、创建和读写保存清单和软件设置的私有仓库。
// 全部通过 gh 完成，kp 不接触 token。每一步都可以重复运行：已经完成的部分会跳过。
import { DEFAULT_GITHUB_MANIFEST_PATH } from "./manifest-reader.ts";
import { maskProxyCredentials, proxyEnvFor } from "./network.ts";
import { SETTINGS_FILE } from "./settings-file.ts";
import type { Sys } from "./sys.ts";

export const DEFAULT_KIT_REPO_NAME = "my-kit";
/**
 * 创建时写入的仓库说明，用来认出 kitport 清单仓库。不要改动，否则认不出以前的仓库。
 * 不用 topic 做标记：私有仓库的 topic 名称也可能被别人看到（2026-12-22 决定）
 */
export const KIT_REPO_DESCRIPTION = "我的开发环境清单（由 kitport 创建）";

const TIMEOUT_MS = 30000;
const LIST_TIMEOUT_MS = 60000;
const FULL_NAME = /^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/;

export type KitRepoFailureReason =
  | "no-gh"
  | "no-login"
  /** 连不上、超时、GitHub 服务出错：可以重试 */
  | "network"
  | "rate-limit"
  /** 登录了但权限不够 */
  | "denied"
  | "bad-name"
  | "missing"
  /** 仓库是公开的，拒绝保存 */
  | "public"
  /** 仓库名被别的仓库占用 */
  | "name-taken"
  /** 仓库里的清单或软件设置已被改动，和调用方读到的不同 */
  | "conflict"
  | "other";

export interface KitRepoFailure {
  ok: false;
  reason: KitRepoFailureReason;
  /** 给用户看的中文说明 */
  message: string;
  /** gh 的原始报错（已遮住代理密码），只用于排查问题 */
  detail?: string;
  httpStatus?: number;
}

export type KitRepoResult<T> = ({ ok: true } & T) | KitRepoFailure;

export interface KitRepoOptions {
  /** 传给 gh 的代理地址（如检测到的 Windows 系统代理） */
  proxyUrl?: string;
}

export interface KitRepo {
  /** 如 alice/my-kit */
  fullName: string;
  private: boolean;
  /** 最后一次推送的时间（ISO 8601） */
  updatedAt: string;
}

export interface KitFile {
  text: string;
  /** 这一版内容的标识，保存时传回，用来发现别处的改动 */
  sha: string;
}

export interface GitHubAccount {
  login: string;
  /** 不能确认有没有读取私有仓库的权限（细粒度 token 不提供这项信息）：查不到仓库时不能断定不存在 */
  accessUnknown: boolean;
}

export type RepoInspection =
  | { status: "missing"; accessUnknown: boolean }
  /** kitport 仓库；没有 file 表示上次创建后中断，还没写入清单；没有 settings 表示没存过软件设置 */
  | { status: "kitport"; repo: KitRepo; file?: KitFile; settings?: KitFile }
  | { status: "other"; repo: KitRepo }
  | { status: "public"; repo: KitRepo };

interface RawRepo {
  full_name: string;
  private: boolean;
  description: string | null;
  pushed_at: string | null;
  updated_at: string;
}

function fail(reason: KitRepoFailureReason, message: string, extra: Partial<KitRepoFailure> = {}): KitRepoFailure {
  return { ok: false, reason, message, ...extra };
}

const NO_REPO_SCOPE = "gh 的登录没有读写私有仓库的权限（repo）。请运行 gh auth refresh -h github.com -s repo";

/** 运行 gh api，把失败归类。404 返回 missing，由调用方结合上下文判断 */
async function ghApi(
  sys: Sys,
  args: string[],
  options: KitRepoOptions,
  request: { body?: unknown; timeoutMs?: number } = {},
): Promise<KitRepoResult<{ stdout: string }>> {
  const hasBody = request.body !== undefined;
  const res = await sys.exec("gh", ["api", "--hostname", "github.com", ...args, ...(hasBody ? ["--input", "-"] : [])], {
    env: proxyEnvFor(options.proxyUrl),
    timeoutMs: request.timeoutMs ?? TIMEOUT_MS,
    ...(hasBody && { stdin: JSON.stringify(request.body) }),
  });
  if (res.notFound) return fail("no-gh", "没有找到 GitHub CLI（gh）");
  if (res.timedOut) return fail("network", "GitHub 没有及时响应，请检查网络或代理设置后重试");
  if (res.exitCode === 0) return { ok: true, stdout: res.stdout };

  const err = res.stderr.trim();
  const status = Number(err.match(/\(HTTP (\d{3})\)/)?.[1] ?? 0);
  const extra = { detail: maskProxyCredentials(err).slice(0, 500), ...(status && { httpStatus: status }) };
  // 没登录时 gh 的退出码固定为 4
  if (res.exitCode === 4 || status === 401) return fail("no-login", "没有登录 GitHub，或登录已失效。请运行 gh auth login", extra);
  if (status === 429 || (status === 403 && /rate limit/i.test(err))) return fail("rate-limit", "GitHub 请求次数超过限制，请稍后再试", extra);
  if (status === 403) return fail("denied", "GitHub 拒绝了这次操作：当前账号或登录的权限不够", extra);
  if (status === 404) return fail("missing", "GitHub 上没有找到", extra);
  if (status >= 500) return fail("network", "GitHub 服务暂时出错，请稍后再试", extra);
  if (status) return fail("other", `GitHub 没有接受这次操作（HTTP ${status}）`, extra);
  if (/x509|certificate/i.test(err)) {
    return fail("network", "GitHub 的证书不受信任：公司网络可能替换了证书，请向 IT 部门确认公司根证书已装进系统", extra);
  }
  if (/dial tcp|proxyconnect|lookup |connection|timeout|EOF|error connecting/i.test(err)) {
    return fail("network", "连接不上 GitHub，请检查网络或代理设置后重试", extra);
  }
  return fail("other", `gh 运行失败（退出码 ${res.exitCode}）`, extra);
}

function parseJson<T>(text: string): KitRepoResult<{ value: T }> {
  try {
    return { ok: true, value: JSON.parse(text) as T };
  } catch {
    return fail("other", "看不懂 GitHub 返回的内容");
  }
}

const toKitRepo = (raw: RawRepo): KitRepo => ({
  fullName: raw.full_name,
  private: raw.private === true,
  updatedAt: raw.pushed_at ?? raw.updated_at,
});

const isMarked = (raw: RawRepo): boolean => raw.description === KIT_REPO_DESCRIPTION;

/** 当前登录的账号；确定没有私有仓库权限时返回 denied（否则私有仓库会被 GitHub 报成「不存在」） */
export async function currentAccount(sys: Sys, options: KitRepoOptions = {}): Promise<KitRepoResult<GitHubAccount>> {
  const res = await ghApi(sys, ["-i", "user"], options);
  if (!res.ok) return res;
  // -i：响应头和内容之间隔一个空行
  const [, headers = "", body = ""] = res.stdout.match(/^([\s\S]*?)\r?\n\r?\n([\s\S]*)$/) ?? [];
  const user = parseJson<{ login: string }>(body);
  if (!user.ok) return user;
  const scopes = headers.match(/^x-oauth-scopes:(.*)$/im)?.[1]?.split(",").map((s) => s.trim());
  if (scopes && !scopes.includes("repo")) return fail("denied", NO_REPO_SCOPE);
  return { ok: true, login: user.value.login, accessUnknown: !scopes };
}

/** 读取仓库根目录的一个文件；没有这个文件时 file 为空 */
async function readKitFile(sys: Sys, fullName: string, name: string, options: KitRepoOptions): Promise<KitRepoResult<{ file?: KitFile }>> {
  const res = await ghApi(sys, [`repos/${fullName}/contents/${name}`], options);
  if (!res.ok) return res.reason === "missing" ? { ok: true } : res;
  const parsed = parseJson<{ type?: string; encoding?: string; content?: string; sha?: string }>(res.stdout);
  if (!parsed.ok) return parsed;
  const { type, encoding, content, sha } = parsed.value;
  if (type !== "file" || encoding !== "base64" || content === undefined || !sha) {
    return fail("other", `${fullName} 里的 ${name} 不是普通文件，或者太大`);
  }
  return { ok: true, file: { text: Buffer.from(content, "base64").toString("utf8"), sha } };
}

/** 不读软件设置：创建仓库和只存清单时用不到，读不出来也不该影响它们 */
async function inspect(
  sys: Sys,
  fullName: string,
  options: KitRepoOptions,
): Promise<KitRepoResult<{ info: RepoInspection; raw?: RawRepo }>> {
  if (!FULL_NAME.test(fullName) || /\/\.{1,2}$/.test(fullName)) return fail("bad-name", `仓库地址不正确：${fullName}`);
  const res = await ghApi(sys, [`repos/${fullName}`], options);
  if (!res.ok) {
    if (res.reason !== "missing") return res;
    // 权限不够时 GitHub 也返回 404，先确认权限再下结论
    const account = await currentAccount(sys, options);
    return account.ok ? { ok: true, info: { status: "missing", accessUnknown: account.accessUnknown } } : account;
  }
  const parsed = parseJson<RawRepo>(res.stdout);
  if (!parsed.ok) return parsed;
  const raw = parsed.value;
  const repo = toKitRepo(raw);
  if (!repo.private) return { ok: true, info: { status: "public", repo }, raw };

  const read = await readKitFile(sys, repo.fullName, DEFAULT_GITHUB_MANIFEST_PATH, options);
  if (!read.ok) return read;
  // 标记被用户删掉了，但里面确实是清单，也算
  const isKit = isMarked(raw) || /^schema_version:/m.test(read.file?.text ?? "");
  if (!isKit) return { ok: true, info: { status: "other", repo }, raw };
  return { ok: true, info: { status: "kitport", repo, ...(read.file && { file: read.file }) }, raw };
}

/** 查看一个仓库（如 alice/my-kit）是不存在、kitport 仓库、别的仓库，还是公开的 */
export async function inspectRepo(sys: Sys, fullName: string, options: KitRepoOptions = {}): Promise<KitRepoResult<{ info: RepoInspection }>> {
  const res = await inspect(sys, fullName, options);
  if (!res.ok) return res;
  const { info } = res;
  if (info.status !== "kitport") return { ok: true, info };
  const read = await readKitFile(sys, info.repo.fullName, SETTINGS_FILE, options);
  if (!read.ok) return read;
  return { ok: true, info: { ...info, ...(read.file && { settings: read.file }) } };
}

/** 读取仓库里存的软件设置；没存过时 file 为空 */
export const readSettingsFile = (sys: Sys, fullName: string, options: KitRepoOptions = {}): Promise<KitRepoResult<{ file?: KitFile }>> =>
  readKitFile(sys, fullName, SETTINGS_FILE, options);

/**
 * 在当前账号下找出已经保存了清单的 kitport 仓库，最近更新的在前。
 * 用「列出仓库」而不是搜索：搜索索引有延迟，刚创建的仓库搜不到。
 * 用户既改了仓库名又改了说明时找不到，要自己写仓库地址。
 * 结果可能包含公开的仓库（用户自己改成了公开），由调用方提醒。
 */
export async function findKitRepos(
  sys: Sys,
  options: KitRepoOptions = {},
): Promise<KitRepoResult<{ account: GitHubAccount; repos: KitRepo[] }>> {
  const account = await currentAccount(sys, options);
  if (!account.ok) return account;
  // --jq 每行输出一个仓库，多页时也一样
  const fields = ".[]|{full_name,private,description,pushed_at,updated_at}";
  const list = await ghApi(sys, ["--paginate", "user/repos?affiliation=owner&per_page=100", "--jq", fields], options, {
    timeoutMs: LIST_TIMEOUT_MS,
  });
  if (!list.ok) return list;

  const repos: KitRepo[] = [];
  for (const line of list.stdout.split("\n").filter((l) => l.trim() !== "")) {
    const parsed = parseJson<RawRepo>(line);
    if (!parsed.ok) return parsed;
    const raw = parsed.value;
    const isDefaultName = raw.full_name.split("/")[1]?.toLowerCase() === DEFAULT_KIT_REPO_NAME;
    if (!isMarked(raw) && !isDefaultName) continue;
    const read = await readKitFile(sys, raw.full_name, DEFAULT_GITHUB_MANIFEST_PATH, options);
    if (!read.ok) return read;
    if (read.file && (isMarked(raw) || /^schema_version:/m.test(read.file.text))) repos.push(toKitRepo(raw));
  }
  repos.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return { ok: true, account: { login: account.login, accessUnknown: account.accessUnknown }, repos };
}

function publicFailure(fullName: string): KitRepoFailure {
  return fail(
    "public",
    `仓库 ${fullName} 是公开的，任何人都能看到里面的内容，所以没有保存。请在 GitHub 上把它改为私有，或换一个仓库名`,
  );
}

/**
 * 在当前账号下创建私有仓库。已经有同名的 kitport 仓库时直接返回它（created: false），
 * 上次创建后中断的也这样接着做；file 不为空表示里面已有清单，覆盖前要先问用户。
 */
export async function createKitRepo(
  sys: Sys,
  options: KitRepoOptions & { name?: string } = {},
): Promise<KitRepoResult<{ repo: KitRepo; created: boolean; file?: KitFile }>> {
  const name = options.name ?? DEFAULT_KIT_REPO_NAME;
  // GitHub 会把不支持的字符悄悄换成 -，所以先检查
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name) || /^\.{1,2}$|\.git$/i.test(name)) {
    return fail("bad-name", "仓库名只能用字母、数字、-、_ 和 .，最多 100 个字符，不能以 .git 结尾");
  }
  const account = await currentAccount(sys, options);
  if (!account.ok) return account;
  const fullName = `${account.login}/${name}`;
  const nameTaken = `${fullName} 已经存在，而且不是 kitport 的仓库。请换一个名字`;

  const found = await inspect(sys, fullName, options);
  if (!found.ok) return found;
  const { info } = found;
  if (info.status === "public") return publicFailure(info.repo.fullName);
  if (info.status === "other") return fail("name-taken", nameTaken);

  let raw = found.raw;
  if (!raw) {
    const body = { name, private: true, description: KIT_REPO_DESCRIPTION };
    const res = await ghApi(sys, ["--method", "POST", "user/repos"], options, { body });
    if (!res.ok) {
      if (res.httpStatus === 422 && /already exists/i.test(res.detail ?? "")) {
        return fail("name-taken", `${fullName} 已经存在，但当前登录看不到它。请换一个名字`, { detail: res.detail, httpStatus: 422 });
      }
      // 能登录却返回 404：没有创建仓库的权限
      return res.reason === "missing" ? { ...res, reason: "denied", message: "当前登录没有创建仓库的权限" } : res;
    }
    const parsed = parseJson<RawRepo>(res.stdout);
    if (!parsed.ok) return parsed;
    raw = parsed.value;
    if (raw.private !== true) return publicFailure(raw.full_name);
  }

  const file = info.status === "kitport" ? info.file : undefined;
  return { ok: true, repo: toKitRepo(raw), created: !found.raw, ...(file && { file }) };
}

/** 要写入仓库的一个文件 */
interface PendingFile {
  name: string;
  /** 给用户看的名称 */
  label: string;
  text: string;
  /** 仓库里现在的那一版 */
  current?: KitFile;
  /** 调用方确认时看到的那一版；没有文件时为空 */
  expectedSha?: string;
}

const conflictMessage = (fullName: string, label: string): string =>
  `${fullName} 里的${label}已经被改动过（可能来自其他电脑），没有覆盖。请重新运行，读取最新内容后再保存`;

async function writeKitFile(sys: Sys, fullName: string, file: PendingFile, options: KitRepoOptions): Promise<KitRepoResult<{}>> {
  const body = {
    message: `kitport：保存${file.label}`,
    content: Buffer.from(file.text, "utf8").toString("base64"),
    ...(file.current && { sha: file.current.sha }),
  };
  const res = await ghApi(sys, ["--method", "PUT", `repos/${fullName}/contents/${file.name}`], options, { body });
  if (res.ok) return { ok: true };
  // 读取和写入之间被别处改动：sha 对不上是 409，文件刚被别处创建（没带 sha）是 422
  if (res.httpStatus === 409 || (res.httpStatus === 422 && /sha/i.test(res.detail ?? ""))) {
    return { ...res, reason: "conflict", message: conflictMessage(fullName, file.label) };
  }
  // 仓库读得到却返回 404：只有读取权限
  return res.reason === "missing" ? { ...res, reason: "denied", message: `当前登录没有写入 ${fullName} 的权限` } : res;
}

/**
 * 把清单和软件设置写入仓库。写入前重新确认仓库是私有的 kitport 仓库。
 * next.settings 为空时完全不看 settings.json。
 * expected：调用方确认时看到的两个文件的 sha（没有文件时不传）。任何一个和仓库里的不同就返回 conflict，两个都不写；
 * 内容本来就相同的文件跳过，都相同时 written 为 false。
 */
export async function saveKitFiles(
  sys: Sys,
  fullName: string,
  next: { kit: string; settings?: string },
  options: KitRepoOptions & { expected?: { kit?: string; settings?: string } } = {},
): Promise<KitRepoResult<{ written: boolean }>> {
  const found = await inspect(sys, fullName, options);
  if (!found.ok) return found;
  const { info } = found;
  if (info.status === "missing") {
    return fail("missing", `找不到仓库 ${fullName}${info.accessUnknown ? "，也可能是当前登录没有权限访问它" : ""}`);
  }
  if (info.status === "public") return publicFailure(info.repo.fullName);
  if (info.status === "other") return fail("name-taken", `${fullName} 不是 kitport 的仓库，没有保存`);

  const repoName = info.repo.fullName;
  const files: PendingFile[] = [];
  if (next.settings !== undefined) {
    const read = await readKitFile(sys, repoName, SETTINGS_FILE, options);
    if (!read.ok) return read;
    files.push({ name: SETTINGS_FILE, label: "软件设置", text: next.settings, current: read.file, expectedSha: options.expected?.settings });
  }
  // 清单最后写：中途失败时重新运行，已写好的设置内容相同会跳过，接着写清单
  files.push({ name: DEFAULT_GITHUB_MANIFEST_PATH, label: "清单", text: next.kit, current: info.file, expectedSha: options.expected?.kit });

  const changed = files.filter((f) => f.current?.text !== f.text);
  const conflict = changed.find((f) => f.current?.sha !== f.expectedSha);
  if (conflict) return fail("conflict", conflictMessage(repoName, conflict.label));

  for (const file of changed) {
    const res = await writeKitFile(sys, repoName, file, options);
    if (!res.ok) return res;
  }
  return { ok: true, written: changed.length > 0 };
}
