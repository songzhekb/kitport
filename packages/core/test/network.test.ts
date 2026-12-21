import { describe, expect, test } from "bun:test";
import {
  checkGitHub,
  createFakeSys,
  detectProxy,
  formatGitHubCheckResult,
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
        "https://objects.githubusercontent.com": { ok: true, status: 404, body: "" },
      },
    });

    const res = await checkGitHub(sys);
    expect(res.ok).toBe(true);
    expect(res.endpoints.map((e) => e.host)).toEqual([
      "github.com",
      "api.github.com",
      "objects.githubusercontent.com",
    ]);
    expect(sys.httpCalls.every((c) => c.options.method === "HEAD" && c.options.timeoutMs === 5000)).toBe(true);
  });

  test("includeGhcr=true 时额外检查 ghcr.io", async () => {
    const sys = createFakeSys({
      platform: "macos",
      http: {
        "https://github.com": { ok: true, status: 200, body: "" },
        "https://api.github.com": { ok: true, status: 200, body: "" },
        "https://objects.githubusercontent.com": { ok: true, status: 404, body: "" },
        "https://ghcr.io/v2/": { ok: true, status: 401, body: "" },
      },
    });

    const res = await checkGitHub(sys, { includeGhcr: true });
    expect(res.ok).toBe(true);
    expect(res.endpoints.map((e) => e.host)).toEqual([
      "github.com",
      "api.github.com",
      "objects.githubusercontent.com",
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
        "https://objects.githubusercontent.com": { ok: true, status: 200, body: "" },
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
        "https://objects.githubusercontent.com": {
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

    expect(text).toContain("✗ 无法访问 GitHub（api.github.com：5 秒内无响应）");
    expect(text).toContain("本机没有做任何改动。");
    expect(text).toContain("HTTPS_PROXY");
    expect(text).toContain("重新运行  kp init");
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

    expect(text).toContain("以下 2 个地址不通");
    expect(text).toContain("TLS 证书不受信任");
    expect(text).toContain("PAC：http://proxy.corp.local/proxy.pac");
    expect(text).toContain("NODE_EXTRA_CA_CERTS");
  });
});
