import { describe, expect, test } from "bun:test";
import {
  checkGitHub,
  createFakeSys,
  detectProxy,
  formatGitHubCheckResult,
  maskProxyCredentials,
  parseWindowsProxyServer,
  WINDOWS_INTERNET_SETTINGS_KEY,
} from "../src/index.ts";

describe("parseWindowsProxyServer", () => {
  test("支持无协议、带协议、按协议分写三种格式", () => {
    expect(parseWindowsProxyServer("127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(parseWindowsProxyServer("http://127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(parseWindowsProxyServer("http=127.0.0.1:8080;https=127.0.0.1:8443")).toBe("http://127.0.0.1:8443");
    expect(parseWindowsProxyServer("http=127.0.0.1:8080;ftp=127.0.0.1:2121")).toBe("http://127.0.0.1:8080");
    expect(parseWindowsProxyServer("socks=127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
    expect(parseWindowsProxyServer("   ")).toBeUndefined();
  });
});

describe("detectProxy", () => {
  test("优先使用环境变量 HTTPS_PROXY", async () => {
    const sys = createFakeSys({
      platform: "windows",
      env: { HTTPS_PROXY: "127.0.0.1:7890" },
      registry: {
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyEnable`]: 1,
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyServer`]: "127.0.0.1:9999",
      },
    });
    expect(await detectProxy(sys)).toEqual({
      url: "http://127.0.0.1:7890",
      source: "env",
      envVar: "HTTPS_PROXY",
    });
  });

  test("读取 Windows 系统代理（ProxyEnable=1）", async () => {
    const sys = createFakeSys({
      platform: "windows",
      registry: {
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyEnable`]: 1,
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyServer`]: "http=10.0.0.1:8080;https=10.0.0.1:8443",
      },
    });
    expect(await detectProxy(sys)).toEqual({
      url: "http://10.0.0.1:8443",
      source: "windows-registry",
    });
  });

  test("ProxyEnable=0 时忽略 ProxyServer", async () => {
    const sys = createFakeSys({
      platform: "windows",
      registry: {
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyEnable`]: 0,
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyServer`]: "127.0.0.1:7890",
      },
    });
    expect(await detectProxy(sys)).toEqual({ source: "none" });
  });

  test("检测到 PAC 自动代理脚本时记录 pacUrl 并按直连继续", async () => {
    const sys = createFakeSys({
      platform: "windows",
      registry: {
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyEnable`]: 0,
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\AutoConfigURL`]: "http://proxy.corp.local/proxy.pac",
      },
    });
    expect(await detectProxy(sys)).toEqual({
      source: "none",
      pacUrl: "http://proxy.corp.local/proxy.pac",
    });
  });

  test("系统代理只有 socks 时记为 unsupported，按直连", async () => {
    const sys = createFakeSys({
      platform: "windows",
      registry: {
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyEnable`]: 1,
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyServer`]: "socks=127.0.0.1:1080",
      },
    });
    expect(await detectProxy(sys)).toEqual({
      source: "none",
      unsupported: { url: "socks5://127.0.0.1:1080", source: "windows-registry" },
    });
  });

  test("ALL_PROXY 是 socks 时跳过，继续使用系统 HTTP 代理", async () => {
    const sys = createFakeSys({
      platform: "windows",
      env: { ALL_PROXY: "socks5://127.0.0.1:1080" },
      registry: {
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyEnable`]: 1,
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyServer`]: "127.0.0.1:7890",
      },
    });
    expect(await detectProxy(sys)).toEqual({
      url: "http://127.0.0.1:7890",
      source: "windows-registry",
      unsupported: { url: "socks5://127.0.0.1:1080", source: "env", envVar: "ALL_PROXY" },
    });
  });

  test("macOS 仅检查环境变量", async () => {
    const sys = createFakeSys({
      platform: "macos",
      env: { https_proxy: "http://127.0.0.1:7890" },
    });
    expect(await detectProxy(sys)).toEqual({
      url: "http://127.0.0.1:7890",
      source: "env",
      envVar: "https_proxy",
    });
  });
});

describe("checkGitHub", () => {
  test("全部连通（默认 3 个地址）", async () => {
    const sys = createFakeSys({
      http: {
        "https://github.com": { ok: true, status: 200, body: "" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://release-assets.githubusercontent.com": { ok: true, status: 404, body: "" },
      },
    });

    const res = await checkGitHub(sys);
    expect(res.ok).toBe(true);
    expect(res.endpoints.map((e) => e.host)).toEqual([
      "github.com",
      "api.github.com",
      "release-assets.githubusercontent.com",
    ]);
    expect(sys.httpCalls.every((c) => c.options.method === "HEAD" && c.options.timeoutMs === 5000)).toBe(true);
  });

  test("includeGhcr=true 时额外检查 ghcr.io", async () => {
    const sys = createFakeSys({
      platform: "macos",
      http: {
        "https://github.com": { ok: true, status: 200, body: "" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://release-assets.githubusercontent.com": { ok: true, status: 404, body: "" },
        "https://ghcr.io/v2/": { ok: true, status: 401, body: "" },
      },
    });

    const res = await checkGitHub(sys, { includeGhcr: true });
    expect(res.ok).toBe(true);
    expect(res.endpoints.map((e) => e.host)).toEqual([
      "github.com",
      "api.github.com",
      "release-assets.githubusercontent.com",
      "ghcr.io",
    ]);
  });

  test("检测到系统代理时传递给所有请求", async () => {
    const sys = createFakeSys({
      platform: "windows",
      registry: {
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyEnable`]: 1,
        [`${WINDOWS_INTERNET_SETTINGS_KEY}\\ProxyServer`]: "127.0.0.1:7890",
      },
      http: {
        "https://github.com": { ok: true, status: 200, body: "" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://release-assets.githubusercontent.com": { ok: true, status: 200, body: "" },
      },
    });

    const res = await checkGitHub(sys);
    expect(res.ok).toBe(true);
    expect(res.proxy).toEqual({ url: "http://127.0.0.1:7890", source: "windows-registry" });
    expect(sys.httpCalls.every((c) => c.options.proxy === "http://127.0.0.1:7890")).toBe(true);
  });

  test("部分地址失败时仍检查完所有地址再返回", async () => {
    const sys = createFakeSys({
      http: {
        "https://github.com": { ok: false, error: "The operation timed out.", errorKind: "timeout" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://release-assets.githubusercontent.com": {
          ok: false,
          error: "self signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT)",
          errorKind: "tls",
        },
      },
    });

    const res = await checkGitHub(sys);
    expect(res.ok).toBe(false);
    expect(res.endpoints).toHaveLength(3);
    expect(res.endpoints[0]?.errorKind).toBe("timeout");
    expect(res.endpoints[1]?.ok).toBe(true);
    expect(res.endpoints[2]?.errorKind).toBe("tls");
  });
});

describe("formatGitHubCheckResult", () => {
  test("全部连通时的直连与代理提示", () => {
    expect(
      formatGitHubCheckResult({
        ok: true,
        proxy: { source: "none" },
        endpoints: [],
        timeoutMs: 5000,
      }),
    ).toBe("✓ GitHub 连接正常");

    expect(
      formatGitHubCheckResult({
        ok: true,
        proxy: { url: "http://127.0.0.1:7890", source: "windows-registry" },
        endpoints: [],
        timeoutMs: 5000,
      }),
    ).toBe("✓ GitHub 连接正常（通过代理 http://127.0.0.1:7890，来自 Windows 系统代理）");
  });

  test("单地址超时时的中文提示", () => {
    const text = formatGitHubCheckResult(
      {
        ok: false,
        proxy: { source: "none" },
        timeoutMs: 5000,
        endpoints: [
          { host: "github.com", url: "https://github.com", ok: true, status: 200, durationMs: 120 },
          {
            host: "api.github.com",
            url: "https://api.github.com",
            ok: false,
            durationMs: 5000,
            error: "timed out",
            errorKind: "timeout",
          },
        ],
      },
      "kp init",
    );

    expect(text).toContain("✗ 无法访问 GitHub：api.github.com 5 秒内无响应");
    expect(text).toContain("HTTPS_PROXY");
    expect(text).toContain("重新运行 kp init");
  });

  test("多地址失败且含 TLS 证书错误与 PAC 提示", () => {
    const text = formatGitHubCheckResult({
      ok: false,
      proxy: { source: "none", pacUrl: "http://proxy.corp.local/proxy.pac" },
      timeoutMs: 5000,
      endpoints: [
        {
          host: "github.com",
          url: "https://github.com",
          ok: false,
          durationMs: 200,
          error: "self signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT)",
          errorKind: "tls",
        },
        {
          host: "api.github.com",
          url: "https://api.github.com",
          ok: false,
          durationMs: 5000,
          error: "timed out",
          errorKind: "timeout",
        },
      ],
    });

    expect(text).toContain("；api.github.com 5 秒内无响应");
    expect(text).toContain("TLS 证书不受信任");
    expect(text).toContain("PAC：http://proxy.corp.local/proxy.pac");
    expect(text).toContain("NODE_EXTRA_CA_CERTS");
  });

  test("代理地址里的密码不显示", () => {
    const proxy = { url: "http://alice:S3cret@proxy.corp:8080", source: "env" as const, envVar: "HTTPS_PROXY" };
    const ok = formatGitHubCheckResult({ ok: true, proxy, endpoints: [], timeoutMs: 5000 });
    const fail = formatGitHubCheckResult({
      ok: false,
      proxy,
      timeoutMs: 5000,
      endpoints: [
        {
          host: "github.com",
          url: "https://github.com",
          ok: false,
          durationMs: 10,
          error: "Unable to connect via http://alice:S3cret@proxy.corp:8080",
          errorKind: "network",
        },
      ],
    });
    for (const text of [ok, fail]) {
      expect(text).not.toContain("S3cret");
      expect(text).toContain("http://alice:***@proxy.corp:8080");
    }
  });

  test("几个地址是同一个原因时只写一次", () => {
    const down = (host: string) => ({ host, url: `https://${host}`, ok: false, durationMs: 1, error: "refused", errorKind: "network" as const });
    const text = formatGitHubCheckResult({ ok: false, proxy: { source: "none" }, timeoutMs: 5000, endpoints: [down("github.com"), down("api.github.com")] });
    expect(text).toBe("✗ 无法访问 GitHub：无法连接（refused）\n使用代理时，请设置 HTTPS_PROXY。");
  });

  test("HTTPS_PROXY 是 socks 时提示改成 HTTP 代理", () => {
    const text = formatGitHubCheckResult({
      ok: false,
      proxy: { source: "none", unsupported: { url: "socks5://127.0.0.1:1080", source: "env", envVar: "HTTPS_PROXY" } },
      timeoutMs: 5000,
      endpoints: [
        { host: "github.com", url: "https://github.com", ok: false, durationMs: 1, error: "UnsupportedProxyProtocol fetching \"https://github.com/\"", errorKind: "network" },
        { host: "api.github.com", url: "https://api.github.com", ok: false, durationMs: 1, error: "UnsupportedProxyProtocol fetching \"https://api.github.com/\"", errorKind: "network" },
      ],
    });
    expect(text.split("\n")[0]).toBe("✗ 无法访问 GitHub：kitport 不支持 HTTPS_PROXY 里的 socks 代理（socks5://127.0.0.1:1080）");
    expect(text).toContain("请改成 HTTP 代理地址");
    expect(text).not.toContain("UnsupportedProxyProtocol");
    expect(text).not.toContain("api.github.com");
    expect(text).not.toContain("使用代理时，请设置 HTTPS_PROXY");
  });

  test("HTTPS_PROXY 是 socks 但回退到了可用 HTTP 代理且该代理连不上时，按真实失败汇报", () => {
    const text = formatGitHubCheckResult({
      ok: false,
      proxy: {
        url: "http://127.0.0.1:7890",
        source: "windows-registry",
        unsupported: { url: "socks5://127.0.0.1:1080", source: "env", envVar: "HTTPS_PROXY" },
      },
      timeoutMs: 5000,
      endpoints: [
        { host: "github.com", url: "https://github.com", ok: false, durationMs: 5000, error: "timed out", errorKind: "timeout" },
      ],
    });
    expect(text).toContain("✗ 无法访问 GitHub：5 秒内无响应");
    expect(text).toContain("当前使用的代理：http://127.0.0.1:7890（来自 Windows 系统代理）");
    expect(text).not.toContain("kitport 不支持");
  });

  test("系统代理是 socks 且直连成功时提示已按直连检查", () => {
    const text = formatGitHubCheckResult({
      ok: true,
      proxy: { source: "none", unsupported: { url: "socks5://127.0.0.1:1080", source: "windows-registry" } },
      endpoints: [],
      timeoutMs: 5000,
    });
    expect(text).toBe(
      "✓ GitHub 连接正常\n提示：检测到 socks 代理（socks5://127.0.0.1:1080，来自 Windows 系统代理），kitport 暂不支持，已按直连检查。",
    );
  });
});

describe("maskProxyCredentials", () => {
  test("只遮住密码，保留用户名和地址", () => {
    expect(maskProxyCredentials("http://alice:S3cret@proxy:8080")).toBe("http://alice:***@proxy:8080");
    expect(maskProxyCredentials("via socks5://u:p%40ss@h:1080 failed")).toBe("via socks5://u:***@h:1080 failed");
    expect(maskProxyCredentials("http://proxy:8080")).toBe("http://proxy:8080");
    expect(maskProxyCredentials("http://alice@proxy:8080")).toBe("http://alice@proxy:8080");
  });

  test("密码里有 @ 或 / 也整段遮住", () => {
    expect(maskProxyCredentials("http://alice:p@ss@proxy:8080")).toBe("http://alice:***@proxy:8080");
    expect(maskProxyCredentials("err http://alice:a/b@proxy:8080 x")).toBe("err http://alice:***@proxy:8080 x");
    expect(maskProxyCredentials("a http://u:p@h:1 and http://v:q@k:2")).toBe("a http://u:***@h:1 and http://v:***@k:2");
  });
});
