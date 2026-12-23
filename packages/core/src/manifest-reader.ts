// 清单读取器：支持本地文件路径和 github:<owner>/<repo>[/<路径>]（通过 gh CLI 读取）。
// 所有系统访问都通过 Sys 接口完成，方便单元测试。
import { parseBundle } from "./kit-file.ts";
import { posix } from "node:path";
import { resolvePath } from "./common.ts";
import type { ManifestReader } from "./manifest.ts";
import { maskProxyCredentials, proxyEnvFor } from "./network.ts";
import type { Sys } from "./sys.ts";

export const DEFAULT_GITHUB_MANIFEST_PATH = "kit.yaml";

export interface GitHubManifestRef {
  owner: string;
  repo: string;
  path: string;
}

export function isGitHubRef(ref: string): boolean {
  return ref.startsWith("github:");
}

/**
 * 解析 `github:<owner>/<repo>[/<路径>]`：
 * - `github:acme/team-env` → `{ owner: "acme", repo: "team-env", path: "kit.yaml" }`
 * - `github:acme/team-env/team.kit.yaml` → `{ owner: "acme", repo: "team-env", path: "team.kit.yaml" }`
 */
export function parseGitHubRef(ref: string): GitHubManifestRef | undefined {
  if (!isGitHubRef(ref)) return undefined;
  const rest = ref.slice("github:".length);
  // ? # % 和空白会改变 GitHub API 的请求（如 ?ref= 读到别的分支），一律拒绝
  if (/[?#%\s\\]/.test(rest)) return undefined;
  const parts = rest.split("/");
  if (parts.length < 2) return undefined;
  const [owner, repo, ...pathParts] = parts;
  if (!owner || !repo) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) return undefined;
  const rawPath = pathParts.join("/").replace(/^\/+|\/+$/g, "");
  const normalizedPath = rawPath ? posix.normalize(rawPath) : DEFAULT_GITHUB_MANIFEST_PATH;
  if (normalizedPath === "." || normalizedPath === ".." || normalizedPath.startsWith("../")) return undefined;
  return { owner, repo, path: normalizedPath };
}

/** 用户直接粘贴了 GitHub 网址或 owner/repo 时，给出正确写法（kitport 只读默认分支，网址里的分支名去掉） */
export function suggestGitHubRef(input: string): string | undefined {
  const url = input.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s?#]+)\/([^/\s?#]+?)(?:\.git)?(?:\/(?:blob|tree)\/[^/\s?#]+(?:\/([^\s?#]+))?)?\/?(?:[?#].*)?$/i);
  const short = url ?? input.match(/^([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/);
  if (!short) return undefined;
  const ref = `github:${short[1]}/${short[2]}${short[3] ? `/${short[3]}` : ""}`;
  return parseGitHubRef(ref) ? ref : undefined;
}

function formatGitHubSource(parsed: GitHubManifestRef): string {
  return `github:${parsed.owner}/${parsed.repo}/${parsed.path}`;
}

export interface CreateManifestReaderOptions {
  /** 解析相对入口路径的基准目录（默认 process.cwd()） */
  cwd?: string;
  /** 传递给 gh 子进程的代理地址（如检测到 Windows 系统代理） */
  proxyUrl?: string;
  /** 没有 gh 或没登录、匿名也读不到时调用：清单可能在私有仓库里，登录后可以再试 */
  onLoginRequired?: () => void;
}

export function createManifestReader(sys: Sys, options: CreateManifestReaderOptions = {}): ManifestReader {
  const cwd = options.cwd ?? process.cwd();
  const proxyEnv = proxyEnvFor(options.proxyUrl);

  const readGitHub = async (parsed: GitHubManifestRef): Promise<{ text: string; source: string }> => {
    const encodedPath = parsed.path.split("/").map(encodeURIComponent).join("/");
    const apiPath = `repos/${parsed.owner}/${parsed.repo}/contents/${encodedPath}`;
    const res = await sys.exec("gh", ["api", "-H", "Accept: application/vnd.github.raw+json", apiPath], {
      env: proxyEnv,
      timeoutMs: 15000,
    });
    const noLogin = res.notFound || (res.exitCode !== 0 && !res.timedOut && /not logged|auth login|401|bad credentials/i.test(res.stderr));
    if (noLogin) {
      // 公开仓库不需要登录
      const open = await sys.httpRequest(`https://api.github.com/${apiPath}`, {
        headers: { Accept: "application/vnd.github.raw+json", "User-Agent": "kitport" },
        timeoutMs: 15000,
        proxy: options.proxyUrl,
      });
      if (open.ok && open.status === 200) return { text: open.body ?? "", source: formatGitHubSource(parsed) };
      options.onLoginRequired?.();
      throw new Error(
        `没有登录 GitHub，读取不到 ${parsed.owner}/${parsed.repo} 里的 ${parsed.path}：地址可能写错了，或者是私有仓库（私有仓库要先${res.notFound ? "安装 gh，再" : ""}运行 gh auth login）`,
      );
    }
    if (res.timedOut) {
      throw new Error("读取 GitHub 清单超时，请检查网络或代理设置");
    }
    if (res.exitCode !== 0) {
      const err = res.stderr.trim();
      if (/404|not found/i.test(err)) {
        const repo = await sys.exec("gh", ["api", `repos/${parsed.owner}/${parsed.repo}`, "--silent"], {
          env: proxyEnvFor(options.proxyUrl),
          timeoutMs: 15000,
        });
        if (repo.exitCode !== 0 && /404|not found/i.test(repo.stderr)) {
          throw new Error(`找不到仓库 ${parsed.owner}/${parsed.repo}，请检查用户名和仓库名（私有仓库还要确认当前账号有权限）`);
        }
        throw new Error(`在仓库 ${parsed.owner}/${parsed.repo} 中找不到 ${parsed.path}（或当前账号没有访问权限）`);
      }
      throw new Error(maskProxyCredentials(err) || `gh api 退出码 ${res.exitCode}`);
    }
    return { text: res.stdout, source: formatGitHubSource(parsed) };
  };

  return async (ref: string, from?: string): Promise<{ text: string; source: string }> => {
    if (isGitHubRef(ref)) {
      const parsed = parseGitHubRef(ref);
      if (!parsed) throw new Error(`无效的 GitHub 清单地址：${ref}`);
      return readGitHub(parsed);
    }

    // 在 GitHub 清单里写相对路径 extends（如 ./base.kit.yaml），解析到同一个仓库内
    if (from && isGitHubRef(from)) {
      const base = parseGitHubRef(from);
      if (!base) throw new Error(`无法解析父清单地址：${from}`);
      const joined = posix.normalize(posix.join(posix.dirname(base.path), ref));
      if (joined === ".." || joined.startsWith("../")) {
        throw new Error(`相对路径超出了仓库根目录：${ref}`);
      }
      return readGitHub({ owner: base.owner, repo: base.repo, path: joined });
    }

    const resolvedPath = from ? resolvePath(ref, from.replace(/[^\\/]*$/, "")) : resolvePath(ref, cwd);
    if (!(await sys.exists(resolvedPath))) {
      const suggestion = from ? undefined : suggestGitHubRef(ref);
      throw new Error(
        suggestion
          ? `本机没有这个文件。如果是 GitHub 上的清单，请写成 ${suggestion}`
          : `文件不存在：${resolvedPath}`,
      );
    }
    let text: string;
    try {
      text = await sys.readFile(resolvedPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "EISDIR") throw new Error("这是一个文件夹，请写清单文件的路径，如 team.kit.yaml");
      throw e;
    }
    // kp init 存成的文件里，软件清单和软件设置放在一起
    const bundle = parseBundle(text);
    if (bundle === "newer") throw new Error("这个文件是新版 kp 保存的，运行 kp update 升级后再试");
    return { text: bundle?.kit ?? text, source: resolvedPath };
  };
}
