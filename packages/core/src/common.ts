// 内部共享小工具：消除 apply / check / deps 之间的重复定义。
import { basename } from "node:path";
import { isGitHubRef } from "./manifest-reader.ts";
import type { InstalledMiseEntry } from "./scan.ts";
import type { Platform } from "./sys.ts";

export function shortSource(source: string): string {
  if (isGitHubRef(source)) return source;
  return basename(source);
}

export function platformLabel(platform: Platform): string {
  if (platform === "windows") return "Windows";
  if (platform === "macos") return "macOS";
  return "Linux";
}

export function lookupMiseEntries(
  tools: Record<string, InstalledMiseEntry[]>,
  name: string,
): InstalledMiseEntry[] {
  if (tools[name]) return tools[name]!;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(tools)) {
    if (k.toLowerCase() === lower) return v;
  }
  return [];
}

export interface ManagerPattern {
  kind: "nvm" | "fnm" | "volta" | "pyenv";
  label: string;
  markers: readonly string[];
}

export const VERSION_MANAGER_PATTERNS: readonly ManagerPattern[] = [
  { kind: "nvm", label: "nvm", markers: ["/nvm4w/", "/.nvm/", "/nvm/"] },
  { kind: "fnm", label: "fnm", markers: ["/fnm/", "/.fnm/"] },
  { kind: "volta", label: "Volta", markers: ["/volta/", "/.volta/"] },
  { kind: "pyenv", label: "pyenv", markers: ["/pyenv/", "/.pyenv/"] },
];

/** 从 PATH 字符串中检测本机已有的版本管理器（只提示，不改动） */
export function detectConflictingManagers(pathValue: string | undefined): string[] {
  if (!pathValue) return [];
  const lower = pathValue.replace(/\\/g, "/").toLowerCase();
  const found: string[] = [];
  for (const mgr of VERSION_MANAGER_PATTERNS) {
    if (mgr.markers.some((m) => lower.includes(m))) found.push(mgr.label);
  }
  return found;
}
