// 软件设置用到的字体：找出本机没有的，并给出下载页（只读，不安装）。
// winget 装不了大多数常见字体（2026-12-23 查过），所以由用户自己装。
import rawFonts from "../../../catalog/fonts.yaml";
import { cachedExec } from "./scan-cache.ts";
import { fontsIn, settingsRules, type SettingsRules } from "./settings.ts";
import type { StoredAppSettings } from "./settings-file.ts";
import type { Sys } from "./sys.ts";

export interface MissingFont {
  name: string;
  /** 官方下载页；没收录的为空 */
  url?: string;
}

/**
 * 列出本机能用的字体名，含各语言的名称（日文系统上的「游ゴシック」）和「Yu Gothic UI Semibold」这类带字重的。
 * 不读注册表：一条里会混着几个名称，软件自带的字体（如 Windows Terminal 的 Cascadia）也不在里面。
 */
export const LIST_FONTS_PS = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "Add-Type -AssemblyName PresentationCore",
  "$names = foreach ($f in [System.Windows.Media.Fonts]::SystemFontFamilies) { $f.FamilyNames.Values; foreach ($t in $f.GetTypefaces()) { $g = $null; if ($t.TryGetGlyphTypeface([ref]$g)) { $g.Win32FamilyNames.Values } } }",
  "$names | Sort-Object -Unique",
].join("; ");

const pages = Object.entries((rawFonts as { fonts: Record<string, string> }).fonts).map(
  ([name, url]) => [new RegExp(`^${name.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i"), url] as const,
);

/** CSS 里的通用名称，不是具体的字体 */
const GENERIC = new Set(["monospace", "sans-serif", "serif", "system-ui", "ui-monospace", "ui-sans-serif", "ui-serif", "cursive", "fantasy", "emoji", "math", "inherit", "default"]);

/** 本机装了的字体，每行一个。同步时提前运行，和扫描同时进行 */
export const listFonts = (sys: Sys) => cachedExec(sys, "powershell", ["-NoProfile", "-NonInteractive", "-Command", LIST_FONTS_PS], { timeoutMs: 30000 });

/** 仓库里的设置用到、本机没有的字体。读不到本机的字体时返回 undefined，不能当成都没有 */
export async function findMissingFonts(sys: Sys, stored: StoredAppSettings[], rules: SettingsRules = settingsRules): Promise<MissingFont[] | undefined> {
  if (sys.platform !== "windows") return [];
  const wanted = new Map<string, string>();
  for (const name of fontsIn(stored, rules)) if (!GENERIC.has(name.toLowerCase())) wanted.set(name.toLowerCase(), wanted.get(name.toLowerCase()) ?? name);
  if (wanted.size === 0) return [];
  const res = await listFonts(sys);
  const installed = new Set(res.stdout.replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter(Boolean));
  if (res.exitCode !== 0 || installed.size === 0) return undefined;
  return [...wanted].flatMap(([key, name]) => {
    if (installed.has(key)) return [];
    const url = pages.find(([pattern]) => pattern.test(name))?.[1];
    return [{ name, ...(url && { url }) }];
  });
}
