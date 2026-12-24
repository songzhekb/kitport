// 从微软商店装的软件：winget export 列不出来，用 Get-AppxPackage 找到它们，再到商店接口换成能安装的 ID。
// 接口没有正式文档，可能会变：查不到或出错时只影响商店软件，由调用方列出名称让用户手动处理。
import { detectProxy } from "./network.ts";
import { cached, cachedExec } from "./scan-cache.ts";
import type { Sys } from "./sys.ts";

const CATALOG = "https://displaycatalog.mp.microsoft.com/v7.0/products";
const LOOKUP_TIMEOUT_MS = 10000;
/** 一次最多按 ID 查几个 */
const IDS_PER_REQUEST = 20;

export interface StorePackage {
  /** 包名，如 Microsoft.WindowsTerminal */
  name: string;
  /** PackageFamilyName，如 Microsoft.WindowsTerminal_8wekyb3d8bbwe */
  family: string;
  /** 开始菜单里的名称；不在开始菜单里时为空 */
  title?: string;
}

export interface InstalledStorePackages {
  /** 商店按地区和语言返回结果，如 JP、ja-JP */
  region: string;
  language: string;
  packages: StorePackage[];
}

export interface StoreProduct {
  id: string;
  title?: string;
  publisher?: string;
  family?: string;
}

/** 列出从商店装的软件（不含运行库）和它们在开始菜单里的名称 */
export const LIST_STORE_PACKAGES_PS = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$start = @(Get-StartApps)",
  "$packages = @(Get-AppxPackage | Where-Object { $_.SignatureKind -eq 'Store' -and -not $_.IsFramework } | ForEach-Object { $f = $_.PackageFamilyName; $s = @($start | Where-Object { $_.AppID.StartsWith($f + '!') }); @{ name = $_.Name; family = $f; title = $(if ($s.Count) { $s[0].Name } else { $null }) } })",
  "$geo = (Get-ItemProperty 'HKCU:\\Control Panel\\International\\Geo' -ErrorAction SilentlyContinue).Name",
  "@{ region = $geo; language = (Get-Culture).Name; packages = $packages } | ConvertTo-Json -Compress -Depth 4",
].join("; ");

/** 读不到时返回 undefined */
export async function listStorePackages(sys: Sys): Promise<InstalledStorePackages | undefined> {
  const res = await cachedExec(sys, "powershell", ["-NoProfile", "-NonInteractive", "-Command", LIST_STORE_PACKAGES_PS], { timeoutMs: 30000 });
  if (res.exitCode !== 0) return undefined;
  try {
    const data = JSON.parse(res.stdout.trim().replace(/^\uFEFF/, "")) as { region?: unknown; language?: unknown; packages?: unknown };
    if (!Array.isArray(data.packages)) return undefined;
    const text = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
    return {
      region: text(data.region) ?? "US",
      language: text(data.language) ?? "en-US",
      packages: data.packages.flatMap((p: Record<string, unknown> | null): StorePackage[] => {
        const [name, family] = [text(p?.name), text(p?.family)];
        return name && family ? [{ name, family, title: text(p?.title) }] : [];
      }),
    };
  } catch {
    return undefined;
  }
}

/** 解析商店接口的返回；格式不对时返回 undefined（和「没有这个软件」区分开） */
export function parseStoreProducts(jsonText: string): StoreProduct[] | undefined {
  try {
    const list = (JSON.parse(jsonText) as { Products?: unknown } | null)?.Products;
    if (!Array.isArray(list)) return undefined;
    return list.flatMap((p): StoreProduct[] => {
      const id = p?.ProductId;
      if (typeof id !== "string" || !id) return [];
      const text = p.LocalizedProperties?.[0];
      return [{ id, title: text?.ProductTitle, publisher: text?.PublisherName, family: p.Properties?.PackageFamilyName }];
    });
  } catch {
    return undefined;
  }
}

async function queryCatalog(sys: Sys, path: string, query: Record<string, string>, where: InstalledStorePackages, proxy?: string) {
  const params = new URLSearchParams({ ...query, market: where.region, languages: `${where.language},en-US`, fieldsTemplate: "Details" });
  const url = `${CATALOG}${path}?${params}`;
  const lookup = async () => {
    const res = await sys.httpRequest(url, { timeoutMs: LOOKUP_TIMEOUT_MS, proxy });
    return res.ok && res.status === 200 ? parseStoreProducts(res.body ?? "") : undefined;
  };
  return cached(sys, JSON.stringify(["catalog", url, proxy]), lookup, (products) => products !== undefined);
}

export type StoreLookup = { package: StorePackage } & ({ status: "found"; product: StoreProduct } | { status: "not-found" | "error" });

/** 逐个查商店 ID（会把这些软件的包名发给微软）；一个查不到不影响其他的 */
export async function lookupStorePackages(sys: Sys, installed: InstalledStorePackages, packages: StorePackage[]): Promise<StoreLookup[]> {
  if (packages.length === 0) return [];
  const proxy = (await detectProxy(sys)).url;
  return Promise.all(
    packages.map(async (pkg): Promise<StoreLookup> => {
      const products = await queryCatalog(sys, "/lookup", { alternateId: "PackageFamilyName", value: pkg.family }, installed, proxy);
      if (!products) return { package: pkg, status: "error" };
      const product = products[0];
      return product ? { package: pkg, status: "found", product } : { package: pkg, status: "not-found" };
    }),
  );
}

/** 商店 ID（9 开头 12 位）。XP 开头的不算：那是普通安装程序，winget export 能列出来 */
const STORE_ID = /^9[a-z0-9]{11}$/i;

/** winget export 列不出来、要另外查的 */
export const needsStoreLookup = (id: string) => STORE_ID.test(id);

/**
 * 清单里写的商店软件，本机装了哪些（返回小写 ID）。
 * mustKnow：查不到时要提醒用户的 ID；其他的只是顺便查。
 * listing：已经在读的本机商店软件，不用再读一遍。
 * 反过来用清单里的 ID 查包名，再和本机对比：一次就能查完，也不用把本机装了什么发出去。
 */
export async function findInstalledStoreIds(sys: Sys, ids: string[], mustKnow: string[] = ids, listing?: Promise<InstalledStorePackages | undefined>): Promise<{ installed: string[]; warning?: string }> {
  const wanted = [...new Set(ids.filter(needsStoreLookup).map((id) => id.toUpperCase()))];
  if (wanted.length === 0) return { installed: [] };
  const unsure = wanted.filter((id) => mustKnow.some((m) => m.toUpperCase() === id));
  const failed = { installed: [], warning: unsure.length > 0 ? `无法确认商店软件装没装（${unsure.join("、")}）` : undefined };
  const [local, { url: proxy }] = await Promise.all([listing ?? listStorePackages(sys), detectProxy(sys)]);
  if (!local) return failed;
  const groups = Array.from({ length: Math.ceil(wanted.length / IDS_PER_REQUEST) }, (_, i) => wanted.slice(i * IDS_PER_REQUEST, (i + 1) * IDS_PER_REQUEST));
  const replies = await Promise.all(groups.map((g) => queryCatalog(sys, "", { bigIds: g.join(",") }, local, proxy)));
  const families = new Set(local.packages.map((p) => p.family.toLowerCase()));
  return {
    installed: replies.flatMap((r) => r ?? []).filter((p) => p.family && families.has(p.family.toLowerCase())).map((p) => p.id.toLowerCase()),
    warning: replies.includes(undefined) ? failed.warning : undefined,
  };
}
