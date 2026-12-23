// 软件设置在清单仓库里的存放格式：仓库根目录的 settings.json。
// 不写进 kit.yaml：0.1.6 及以前的 kp 遇到不认识的字段会报错；单独一个文件，旧版本照常能装软件。
import type { AppSettings } from "./settings.ts";
import type { Platform } from "./sys.ts";

export const SETTINGS_FILE = "settings.json";

export interface StoredAppSettings {
  /** 软件 ID，和 apps.yaml 一致 */
  app: string;
  /** 这份设置来自哪个系统；和系统绑定的文件只还原到相同系统 */
  platform: Platform;
  /** 文件名（如 settings.json）→ 允许同步的内容 */
  files: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 同样的设置总是写出同样的文字，用来判断有没有变化 */
export function formatSettings(apps: AppSettings[], platform: Platform): string {
  const stored: StoredAppSettings[] = apps.map((a) => ({
    app: a.app,
    platform,
    files: Object.fromEntries(a.files.map((f) => [f.name, f.content])),
  }));
  return formatStored(stored);
}

export const formatStored = (apps: StoredAppSettings[]): string => `${JSON.stringify({ schema_version: 1, apps }, null, 2)}\n`;

/** 看不懂（格式有误、更新的版本写的）时返回 undefined，由调用方说明，不能当成没有设置 */
export function parseSettings(text: string): StoredAppSettings[] | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(data) || data.schema_version !== 1 || !Array.isArray(data.apps)) return undefined;
  const valid = (a: unknown): a is StoredAppSettings =>
    isObject(a) && typeof a.app === "string" && typeof a.platform === "string" && isObject(a.files) && (a.vault === undefined || typeof a.vault === "string");
  if (!data.apps.every(valid)) return undefined;
  // 0.2.1 及以前按仓库分开存了几份：现在只要一份，用第一份
  const seen = new Set<string>();
  return (data.apps as (StoredAppSettings & { vault?: string })[]).flatMap(({ vault, ...app }) => {
    if (vault !== undefined && seen.has(app.app)) return [];
    seen.add(app.app);
    return [app];
  });
}
