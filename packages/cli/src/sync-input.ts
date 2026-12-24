// 一次同步要用的信息：用哪份清单，是不是正在换地方。
import type { KitBundle, SyncedKit } from "@kitport/core";
import type { KitText } from "./local-kit.ts";
import type { SaveTarget } from "./save-target.ts";
import type { Direction } from "./sync-rows.ts";

export interface SyncInput {
  /** 交给安装流程的清单地址 */
  target: string;
  /** GitHub 仓库，或已经读好的清单文件 */
  source: string | KitBundle;
  /** 先还原，再存本机的变化 */
  twoWay: boolean;
  /** 文件方式：以后存在哪里 */
  own?: string;
  /** 文件方式：是不是刚收到的 */
  received?: boolean;
  only?: Direction;
  /** kp 自己找到的清单：可能不是用户要的，可以改选别的 */
  other?: () => Promise<number>;
  /** 正在换地方：第一次和这份清单对一遍 */
  join?: Join & { moved: Moved };
}

/** 换个地方存清单：GitHub、GitHub 的别的账号、文件 */
export type MoveKind = "github" | "account" | "file";

/** 新地方已经有清单时，和它对一遍；原来那份清单里的内容不能悄悄丢掉 */
export interface Join {
  /** 原来的清单 */
  from: KitText;
  /** 原来的同步记录：没装、卸载过的，不能因为换了地方又默认装上 */
  record?: SyncedKit;
  title: string;
  /** 新地方没有的，如「GitHub 上没有」 */
  lacks: string;
  /** 只在原来那份里的，如「原文件有」 */
  had: string;
}

/** 换好以后说的话 */
export interface Moved {
  end: string;
  detail?: string;
}

/** 新地方：还没有清单时整份存过去（target），已经有时先对一遍（source） */
export type NewPlace = { moved: Moved } & ({ target: SaveTarget } | { target?: undefined; address: string; source: string | KitBundle; own?: string });
