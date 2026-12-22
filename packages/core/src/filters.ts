// 过滤名单：决定扫描结果里哪些项目隐藏、哪些移到「运行环境」。
// 规则数据在 catalog/filters.yaml，打包时由 Bun 内联进可执行文件。
import rawFilters from "../../../catalog/filters.yaml";

export type Verdict = "show" | "hide" | "optional" | "runtime";

/** Windows 上的一条扫描结果（winget export 或注册表） */
export interface WindowsItem {
  /** winget 包 ID；注册表条目没有时为空 */
  wingetId?: string;
  /** 显示名称（注册表 DisplayName 或 winget 名称） */
  name?: string;
  /** 注册表 SystemComponent=1 */
  systemComponent?: boolean;
}

interface FilterFile {
  schema_version: number;
  windows: {
    registry_system_component: "hide";
    local_only_ids: "hide";
    winget_id: { hide: string[]; optional: string[]; runtime: string[] };
    display_name: { hide: string[]; runtime: string[] };
    store_package: { hide: string[]; optional: string[] };
  };
  macos: Record<"cask" | "formula", { optional?: string[]; runtime?: string[] }>;
}

const filters = rawFilters as FilterFile;

/** 把 winget ID 的通配写法（只支持 *）转成正则 */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

const idHide = filters.windows.winget_id.hide.map(globToRegExp);
const idOptional = filters.windows.winget_id.optional.map(globToRegExp);
const idRuntime = filters.windows.winget_id.runtime.map(globToRegExp);
const nameHide = filters.windows.display_name.hide.map((p) => new RegExp(p, "i"));
const nameRuntime = filters.windows.display_name.runtime.map((p) => new RegExp(p, "i"));

const storeHide = filters.windows.store_package.hide.map(globToRegExp);
const storeOptional = filters.windows.store_package.optional.map(globToRegExp);

const LOCAL_ONLY_ID = /^(MSIX|ARP)\\/i;

export function classifyWindows(item: WindowsItem): Verdict {
  if (item.systemComponent) return "hide";
  const id = item.wingetId ?? "";
  if (id && LOCAL_ONLY_ID.test(id)) return "hide";
  if (id && idHide.some((r) => r.test(id))) return "hide";
  const name = item.name ?? "";
  if (name && nameHide.some((r) => r.test(name))) return "hide";
  if (id && idOptional.some((r) => r.test(id))) return "optional";
  if (id && idRuntime.some((r) => r.test(id))) return "runtime";
  if (name && nameRuntime.some((r) => r.test(name))) return "runtime";
  return "show";
}

/** 从微软商店装的软件：按包名（如 Microsoft.WindowsCalculator）和显示名称判断 */
export function classifyStore(packageName: string, title: string): Verdict {
  if (storeHide.some((r) => r.test(packageName))) return "hide";
  if (storeOptional.some((r) => r.test(packageName))) return "optional";
  return classifyWindows({ name: title });
}

export function classifyBrew(source: "brew" | "cask", id: string): Verdict {
  const rules = filters.macos[source === "brew" ? "formula" : "cask"];
  const matches = (globs: string[] = []) => globs.some((g) => globToRegExp(g).test(id));
  return matches(rules.optional) ? "optional" : matches(rules.runtime) ? "runtime" : "show";
}

export const filtersSchemaVersion = filters.schema_version;
