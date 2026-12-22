// 生成发布产物（GitHub Releases + GitHub Pages）：
//   dist/kp.js                所有平台共用的打包产物
//   dist/release.json         {"version": "...", "bun": "..."}
//   dist/SHASUMS256.txt       <sha256>  kp.js
//   dist/pages/install.ps1    纯 ASCII Windows 安装脚本
//   dist/pages/install.sh     macOS 安装脚本（LF）
//   dist/pages/CNAME          kitport.kelvoid.com（仅作记录；域名要在仓库 Settings → Pages 里填才生效）
//   dist/pages/index.html     浏览器直接打开域名时的安装指引页
//
// 用法：bun run build:release [-- --tag v0.1.0]
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { VERSION } from "../packages/core/src/index.ts";
import { asciiPowerShell } from "./build-installer.ts";

/** 安装脚本默认下载的官方 Bun 运行时版本（需要升级 Bun 时改这里） */
export const TARGET_BUN_VERSION = "1.5.0";
export const PAGES_DOMAIN = "kitport.kelvoid.com";

export function assertTagMatchesVersion(tag: string | undefined, version: string): void {
  if (!tag) return;
  const normalized = tag.replace(/^refs\/tags\//, "").replace(/^v/, "");
  if (normalized !== version) {
    throw new Error(`标签版本（${tag}）与代码里的 VERSION（${version}）不一致，请先同步 packages/core/src/index.ts`);
  }
}

/** 读取 --tag 的值；写了 --tag 却没有值时报错，避免悄悄跳过版本校验 */
export function parseTagArg(args: string[]): string | undefined {
  const i = args.indexOf("--tag");
  if (i < 0) return undefined;
  const tag = args[i + 1];
  if (!tag || tag.startsWith("--")) throw new Error("--tag 后面要写标签，如 --tag v0.1.0");
  return tag;
}

export function buildReleaseMetadata(version: string, bunVersion: string, kpJsBytes: Uint8Array): {
  releaseJson: string;
  shasums: string;
} {
  const hash = createHash("sha256").update(kpJsBytes).digest("hex");
  const releaseJson = JSON.stringify({ version, bun: bunVersion }, null, 2) + "\n";
  const shasums = `${hash}  kp.js\n`;
  return { releaseJson, shasums };
}

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>kitport 安装</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 680px; margin: 48px auto; padding: 0 20px; line-height: 1.6; color: #1f2328; }
    pre { background: #f6f8fa; padding: 14px 16px; border-radius: 8px; overflow-x: auto; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    a { color: #0969da; }
  </style>
</head>
<body>
  <h1>kitport</h1>
  <p>面向开发者的环境同步工具（Windows / macOS）。</p>
  <h2>Windows（PowerShell）</h2>
  <pre><code>irm https://kitport.kelvoid.com/install.ps1 | iex</code></pre>
  <h2>macOS</h2>
  <pre><code>curl -fsSL https://kitport.kelvoid.com/install.sh | sh</code></pre>
  <p>源码与文档：<a href="https://github.com/songzhekb/kitport">github.com/songzhekb/kitport</a></p>
</body>
</html>
`;

if (import.meta.main) {
  assertTagMatchesVersion(parseTagArg(process.argv.slice(2)), VERSION);

  await mkdir("dist/pages", { recursive: true });

  // 1. 打包 kp.js
  const built = await Bun.build({
    entrypoints: ["packages/cli/src/main.ts"],
    target: "bun",
    minify: true,
    outdir: "dist",
    naming: "kp.js",
  });
  if (!built.success) {
    for (const log of built.logs) console.error(log);
    console.error("✗ 打包 kp.js 失败");
    process.exit(1);
  }

  // 2. 生成 release.json 与 SHASUMS256.txt
  const kpJsBytes = await readFile("dist/kp.js");
  const { releaseJson, shasums } = buildReleaseMetadata(VERSION, TARGET_BUN_VERSION, kpJsBytes);
  await writeFile("dist/release.json", releaseJson, "utf8");
  await writeFile("dist/SHASUMS256.txt", shasums, "utf8");

  // 3. 生成 GitHub Pages 产物
  const ps1 = asciiPowerShell(await readFile("install/install.ps1", "utf8"));
  const sh = (await readFile("install/install.sh", "utf8")).replace(/\r\n/g, "\n");
  await writeFile("dist/install.ps1", ps1, "ascii");
  await writeFile("dist/install.sh", sh, "utf8");
  await writeFile("dist/pages/install.ps1", ps1, "ascii");
  await writeFile("dist/pages/install.sh", sh, "utf8");
  await writeFile("dist/pages/CNAME", `${PAGES_DOMAIN}\n`, "ascii");
  await writeFile("dist/pages/index.html", INDEX_HTML, "utf8");

  console.log(`✓ dist/kp.js            ${(kpJsBytes.length / 1024).toFixed(1)} KB`);
  console.log(`✓ dist/release.json     version=${VERSION} bun=${TARGET_BUN_VERSION}`);
  console.log(`✓ dist/SHASUMS256.txt   ${shasums.trim()}`);
  console.log(`✓ dist/pages/           install.ps1, install.sh, CNAME (${PAGES_DOMAIN}), index.html`);
}
