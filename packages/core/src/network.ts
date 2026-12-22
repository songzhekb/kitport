// 检查 GitHub 连通性与读取系统代理设置。
// 在 kp init / kp sync / kp apply 改动电脑之前调用；任何一个地址不通即停止。
// 不访问真实网络或系统，全部通过 Sys 接口完成。
import type { HttpErrorKind, Sys } from "./sys.ts";

export const DEFAULT_CHECK_TIMEOUT_MS = 5000;

export const WINDOWS_INTERNET_SETTINGS_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

export interface EndpointSpec {
  host: string;
  url: string;
}

export const GITHUB_ENDPOINTS: readonly EndpointSpec[] = [
  { host: "github.com", url: "https://github.com" },
  { host: "api.github.com", url: "https://api.github.com" },
  // Releases 的文件实际从这里下载（以前是 objects.githubusercontent.com）
  { host: "release-assets.githubusercontent.com", url: "https://release-assets.githubusercontent.com" },
];

export const GHCR_ENDPOINT: EndpointSpec = {
  host: "ghcr.io",
  url: "https://ghcr.io/v2/",
};

export type ProxySource = "env" | "windows-registry" | "none";

export interface ProxyInfo {
  /** 实际传给 httpRequest 的代理地址，如 http://127.0.0.1:7890 */
  url?: string;
  source: ProxySource;
  /** 来源为 env 时的环境变量名（如 HTTPS_PROXY） */
  envVar?: string;
  /** 检测到 Windows 自动代理配置（PAC）但未配置静态代理时记录其地址 */
  pacUrl?: string;
  /** 检测到但 kitport 用不了的代理（Bun 的 fetch 只支持 http/https 代理，不支持 socks） */
  unsupported?: { url: string; source: Exclude<ProxySource, "none">; envVar?: string };
}

export interface EndpointCheckResult {
  host: string;
  url: string;
  ok: boolean;
  status?: number;
  durationMs: number;
  error?: string;
  errorKind?: HttpErrorKind;
}

export interface GitHubCheckOptions {
  /** macOS 需要装 Homebrew 时传 true，额外检查 ghcr.io */
  includeGhcr?: boolean;
  /** 每个地址的超时时间（毫秒），默认 5000 */
  timeoutMs?: number;
}

export interface GitHubCheckResult {
  ok: boolean;
  proxy: ProxyInfo;
  endpoints: EndpointCheckResult[];
  timeoutMs: number;
}

/** 把文字中代理地址里的密码换成 ***，如 http://alice:S3cret@proxy:8080 → http://alice:***@proxy:8080 */
export function maskProxyCredentials(text: string): string {
  // 密码里可能有 @ 和 /：一直遮到主机名前最后一个 @
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):\S*@(?=[^\s@/]+(?:[:/]|\s|$))/gi, "$1:***@");
}

/** 传给子进程（gh、brew、mise）的代理环境变量 */
export function proxyEnvFor(proxyUrl: string | undefined): Record<string, string> | undefined {
  return proxyUrl ? { HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl } : undefined;
}

/** Bun 的 fetch 只支持 http/https 代理 */
function isSupportedProxy(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function normalizeProxyUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

/**
 * 解析 Windows 注册表 `ProxyServer` 的值，支持三种常见写法：
 * - `127.0.0.1:7890`
 * - `http://127.0.0.1:7890`
 * - `http=127.0.0.1:7890;https=127.0.0.1:7891`（优先取 https，其次 http、socks）
 */
export function parseWindowsProxyServer(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (!trimmed.includes("=")) {
    return normalizeProxyUrl(trimmed);
  }

  const map = new Map<string, string>();
  for (const part of trimmed.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const scheme = part.slice(0, idx).trim().toLowerCase();
    const addr = part.slice(idx + 1).trim();
    if (scheme && addr) map.set(scheme, addr);
  }

  const httpsAddr = map.get("https");
  if (httpsAddr) return normalizeProxyUrl(httpsAddr);
  const httpAddr = map.get("http");
  if (httpAddr) return normalizeProxyUrl(httpAddr);
  const socksAddr = map.get("socks");
  if (socksAddr) {
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(socksAddr) ? socksAddr : `socks5://${socksAddr}`;
  }
  return undefined;
}

/**
 * 检测应使用的代理：优先环境变量，其次 Windows 系统代理。
 * socks 代理 Bun 用不了：记在 unsupported 里，继续找下一个来源；都没有时按直连。
 * 注意：Bun 会自己读取 HTTPS_PROXY，所以 HTTPS_PROXY 是 socks 时无法改为直连，检查会失败，提示里说明原因。
 */
export async function detectProxy(sys: Sys): Promise<ProxyInfo> {
  let unsupported: ProxyInfo["unsupported"];
  const envCandidates = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
  for (const name of envCandidates) {
    const value = sys.env(name);
    if (!value) continue;
    const url = normalizeProxyUrl(value);
    if (!url) continue;
    if (isSupportedProxy(url)) return { url, source: "env", envVar: name, ...(unsupported && { unsupported }) };
    unsupported ??= { url, source: "env", envVar: name };
  }

  let pacUrl: string | undefined;
  if (sys.platform === "windows") {
    const [enabled, server, autoConfig] = await Promise.all([
      sys.readRegistryValue(WINDOWS_INTERNET_SETTINGS_KEY, "ProxyEnable"),
      sys.readRegistryValue(WINDOWS_INTERNET_SETTINGS_KEY, "ProxyServer"),
      sys.readRegistryValue(WINDOWS_INTERNET_SETTINGS_KEY, "AutoConfigURL"),
    ]);

    if (enabled === 1 && typeof server === "string") {
      const url = parseWindowsProxyServer(server);
      if (url && isSupportedProxy(url)) return { url, source: "windows-registry", ...(unsupported && { unsupported }) };
      if (url) unsupported ??= { url, source: "windows-registry" };
    }

    if (typeof autoConfig === "string" && autoConfig.trim() !== "") pacUrl = autoConfig.trim();
  }

  return { source: "none", ...(pacUrl && { pacUrl }), ...(unsupported && { unsupported }) };
}

/** 并行检查 GitHub 相关地址的连通性，全部检查完毕后统一返回结果 */
export async function checkGitHub(sys: Sys, options: GitHubCheckOptions = {}): Promise<GitHubCheckResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const proxy = await detectProxy(sys);
  const targets: EndpointSpec[] = options.includeGhcr
    ? [...GITHUB_ENDPOINTS, GHCR_ENDPOINT]
    : [...GITHUB_ENDPOINTS];

  const endpoints = await Promise.all(
    targets.map(async (target): Promise<EndpointCheckResult> => {
      const started = performance.now();
      const res = await sys.httpRequest(target.url, {
        method: "HEAD",
        timeoutMs,
        proxy: proxy.url,
      });
      const durationMs = Math.round(performance.now() - started);
      if (res.ok) {
        return { host: target.host, url: target.url, ok: true, status: res.status, durationMs };
      }
      return {
        host: target.host,
        url: target.url,
        ok: false,
        durationMs,
        error: res.error,
        errorKind: res.errorKind ?? "network",
      };
    }),
  );

  return {
    ok: endpoints.every((e) => e.ok),
    proxy,
    endpoints,
    timeoutMs,
  };
}

function describeProxySource(p: { source: ProxySource; envVar?: string }): string {
  if (p.source === "env" && p.envVar) return `来自环境变量 ${p.envVar}`;
  if (p.source === "windows-registry") return "来自 Windows 系统代理";
  return "";
}

/** HTTPS_PROXY 是不支持的协议且没有回退 HTTP 代理时，Bun 会直接用它，无法改为直连 */
function unsupportedBlocksDirect(proxy: ProxyInfo): boolean {
  return !proxy.url && proxy.unsupported?.source === "env" && /^https_proxy$/i.test(proxy.unsupported.envVar ?? "");
}

function describeUnsupportedProtocol(url: string): string {
  return /^socks/i.test(url) ? "socks 代理" : "不支持的代理协议";
}

function describeFailure(ep: EndpointCheckResult, timeoutMs: number): string {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  if (ep.errorKind === "timeout") return `${seconds} 秒内无响应`;
  if (ep.errorKind === "tls") return `TLS 证书不受信任${ep.error ? `（${ep.error}）` : ""}`;
  return `无法连接${ep.error ? `（${ep.error}）` : ""}`;
}

/** 把连通性检查结果整理成面向用户的中文提示 */
export function formatGitHubCheckResult(result: GitHubCheckResult, retryCommand?: string): string {
  const lines: string[] = [];

  if (result.ok) {
    if (result.proxy.url) {
      lines.push(`✓ GitHub 连接正常（通过代理 ${result.proxy.url}，${describeProxySource(result.proxy)}）`);
    } else {
      lines.push("✓ GitHub 连接正常");
    }
    if (result.proxy.unsupported && !result.proxy.url) {
      const u = result.proxy.unsupported;
      lines.push(`提示：检测到 ${describeUnsupportedProtocol(u.url)}（${u.url}，${describeProxySource(u)}），kitport 暂不支持，已按直连检查。`);
    }
    if (result.proxy.pacUrl && !result.proxy.url) {
      lines.push(`提示：检测到系统自动代理脚本（PAC：${result.proxy.pacUrl}），kitport 无法直接读取，已按直连检查。`);
    }
    return maskProxyCredentials(lines.join("\n"));
  }

  const failed = result.endpoints.filter((e) => !e.ok);
  if (unsupportedBlocksDirect(result.proxy)) {
    const u = result.proxy.unsupported!;
    // 原因只有一个：Bun 用不了 HTTPS_PROXY 里的非 HTTP 代理。不逐个列地址，也不附 Bun 的英文原始报错
    lines.push(`✗ 无法访问 GitHub：kitport 不支持 ${u.envVar} 里的 ${describeUnsupportedProtocol(u.url)}（${u.url}）`);
  } else {
    // 多个地址通常是同一个原因：原因相同的合在一起
    const byReason = new Map<string, string[]>();
    for (const ep of failed) {
      const reason = describeFailure(ep, result.timeoutMs);
      byReason.set(reason, [...(byReason.get(reason) ?? []), ep.host]);
    }
    const reasons = [...byReason].map(([reason, hosts]) => (failed.length === result.endpoints.length && byReason.size === 1 ? reason : `${hosts.join("、")} ${reason}`));
    lines.push(`✗ 无法访问 GitHub：${reasons.join("；")}`);
  }

  if (result.proxy.url) {
    lines.push(`当前使用的代理：${result.proxy.url}（${describeProxySource(result.proxy)}）`);
  }

  const hints: string[] = [];
  const u = result.proxy.unsupported;
  if (u && unsupportedBlocksDirect(result.proxy)) {
    hints.push(`请改成 HTTP 代理地址，或取消这个环境变量。`);
  } else if (u && !result.proxy.url) {
    hints.push(`kitport 不支持 ${describeUnsupportedProtocol(u.url)}（${u.url}，${describeProxySource(u)}）。需要代理时，请把 HTTPS_PROXY 设为 HTTP 代理地址。`);
  } else if (result.proxy.pacUrl) {
    hints.push(`kitport 读不了系统的自动代理配置（PAC：${result.proxy.pacUrl}），请设置 HTTPS_PROXY。`);
  } else if (!result.proxy.url && failed.some((e) => e.errorKind === "timeout" || e.errorKind === "network")) {
    hints.push("使用代理时，请设置 HTTPS_PROXY。");
  }
  if (failed.some((e) => e.errorKind === "tls")) {
    hints.push("公司网络可能替换了证书：请向 IT 部门要公司根证书，并把 NODE_EXTRA_CA_CERTS 设为它的路径。");
  }

  lines.push(...hints);
  if (retryCommand) lines.push(`处理好后重新运行 ${retryCommand}`);

  return maskProxyCredentials(lines.join("\n"));
}
