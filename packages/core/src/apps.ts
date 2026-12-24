// 常见软件的数据：分类、清单里用的 ID、另一个系统的安装方式。
// 数据在 catalog/apps.yaml，打包时由 Bun 内联进可执行文件。
import rawApps from "../../../catalog/apps.yaml";
import { isStoreId } from "./common.ts";

export type AppCategory = "dev" | "utility" | "other";

export interface AppInfo {
  /** 清单里用的软件 ID */
  key: string;
  name: string;
  category: AppCategory;
  /** 安装用的 winget ID 或微软商店 ID；数据里只有通配写法时为空 */
  winget?: string;
  brew?: string;
  cask?: string;
}

interface AppEntry {
  name: string;
  winget?: string[];
  /** winget 里的几个是不同的版本，不能互相代替 */
  editions?: boolean;
  brew?: string;
  cask?: string;
}

type AppFile = { schema_version: number } & Record<AppCategory, Record<string, AppEntry>>;

const file = rawApps as AppFile;
const CATEGORIES: AppCategory[] = ["dev", "utility", "other"];

/** 「来源:小写 ID」→ 软件；微软商店 ID 和 winget ID 放在一起 */
const byId = new Map<string, AppInfo>();
/** 通配写法（只支持末尾的 *）：小写前缀 → 软件 */
const byPrefix: [string, AppInfo][] = [];

for (const category of CATEGORIES) {
  for (const [key, { name, winget = [], brew, cask }] of Object.entries(file[category])) {
    const app: AppInfo = { key, name, category, winget: winget.find((id) => !id.endsWith("*")), brew, cask };
    for (const id of winget.map((w) => w.toLowerCase())) {
      if (id.endsWith("*")) byPrefix.push([id.slice(0, -1), app]);
      else byId.set(`winget:${id}`, app);
    }
    if (brew) byId.set(`brew:${brew.toLowerCase()}`, app);
    if (cask) byId.set(`cask:${cask.toLowerCase()}`, app);
  }
}

export function findApp(source: "winget" | "msstore" | "brew" | "cask", id: string): AppInfo | undefined {
  const lower = id.toLowerCase();
  if (source === "brew" || source === "cask") return byId.get(`${source}:${lower}`);
  return byId.get(`winget:${lower}`) ?? byPrefix.find(([prefix]) => lower.startsWith(prefix))?.[1];
}

/** 软件 ID 对应的显示名称，如 vscode → Visual Studio Code */
export const appName = (key: string): string => CATEGORIES.map((c) => file[c][key]?.name).find(Boolean) ?? key;

/** 数据里没有的一律算「其他软件」，默认不选 */
export function categoryOf(source: "winget" | "msstore" | "brew" | "cask", id: string): AppCategory {
  return findApp(source, id)?.category ?? "other";
}

/** 同一个软件的其他 winget、微软商店 ID（小写），如 Google.Chrome 和 Google.Chrome.EXE；装了哪个都算装了 */
export function sameAppIds(id: string): string[] {
  const app = byId.get(`winget:${id.toLowerCase()}`);
  if (!app) return [];
  const { winget = [], editions } = file[app.category][app.key]!;
  return winget.filter((o) => !o.endsWith("*") && o.toLowerCase() !== id.toLowerCase() && (!editions || isStoreId(o) !== isStoreId(id))).map((o) => o.toLowerCase());
}

export const isSameApp = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && (a.toLowerCase() === b.toLowerCase() || sameAppIds(a).includes(b.toLowerCase()));

/** 转成清单允许的软件 ID：小写字母、数字、-，以字母或数字开头 */
function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** 写进清单时用的软件 ID。不保证唯一，重复由调用方处理 */
export function packageKeyFor(source: "winget" | "msstore" | "brew" | "cask", id: string, name = ""): string {
  const app = findApp(source, id);
  if (app) return app.key;
  // 商店 ID（如 9P1WXPKB68KX）看不出是什么软件，优先用名称
  return (source === "msstore" && slug(name)) || slug(id) || "app";
}
