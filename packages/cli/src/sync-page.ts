// kp sync 的一页：还原、保存、从清单删除放在一起勾选。只有画面，不做系统操作。
import { pick } from "./scan-view.ts";
import type { Screen } from "./screen.ts";
import type { Note, PickListOptions, PickRow } from "./views.ts";

export interface SyncRow extends PickRow {
  /** 唯一，如 restore:packages:zed、save:settings:zed */
  key: string;
  side: "restore" | "save" | "remove";
  section: "restore" | "conflict" | "save" | "remove";
  /** 默认勾选 */
  on: boolean;
  /** 同一个 pair、不同 side 的只能勾一个（同 side 的不互斥） */
  pair?: string;
  /** 上级那一行的 key，如「Zed 的设置」跟着「Zed」：上级勾选、取消时跟着变，单独改它不影响上级 */
  parent?: string;
}

export interface SyncPageOptions {
  title: string;
  rows: SyncRow[];
  /** 隐藏行，按 h 显示 */
  more?: SyncRow[];
  /** 有勾选时回车做什么 */
  enter: string;
  /** 都没勾时回车做什么 */
  enterEmpty: string;
  notes: (ticked: SyncRow[]) => Note[];
  /** 见 PickListOptions.actions */
  actions?: PickListOptions<PickRow>["actions"];
}

/** 组的标题，按显示的顺序 */
const SECTIONS: [SyncRow["section"], string][] = [
  ["restore", "还原到本机"],
  ["conflict", "两边都改过，选一个"],
  ["save", "保存到清单"],
  ["remove", "从清单删除"],
];

/** 超过这么多行才提示搜索 */
const SEARCH_OVER = 10;

interface PageRow extends PickRow {
  row: SyncRow;
}

/** 同一组的排在一起，组里同一个 pair 的挨着 */
function arrange(rows: SyncRow[]): PageRow[] {
  return SECTIONS.flatMap(([section, title]) => {
    const own = rows.filter((r) => r.section === section).map((row): PageRow => ({ row, name: row.name, detail: row.detail, group: row.group ?? title }));
    return [...Map.groupBy(own, (r) => r.group).values()].flatMap((group) => [...Map.groupBy(group, ({ row }) => row.pair ?? row.key).values()].flat());
  });
}

/** 返回勾选的，按页面上的顺序；按 q 为 undefined */
export async function pickSync(screen: Screen, { title, rows, more = [], enter, enterEmpty, notes, actions }: SyncPageOptions): Promise<SyncRow[] | undefined> {
  const order = arrange([...rows, ...more]);
  const picked = new Set(order.filter((r) => r.row.on));
  const ticked = () => order.filter((r) => picked.has(r)).map((r) => r.row);
  /** 二选一的另一边 */
  const others = (list: Iterable<PageRow>, { row }: PageRow) => [...list].filter((r) => row.pair !== undefined && r.row.pair === row.pair && r.row.side !== row.side);

  /** 勾选、取消一行之后，另一边和下级跟着变 */
  const follow = (row: PageRow) => {
    const on = picked.has(row);
    if (on) for (const other of others(picked, row)) set(other, false);
    for (const child of order.filter((r) => r.row.parent === row.row.key)) {
      // 两边都改过的由用户自己选；已经选了另一边的也不改
      if (!on || (child.row.section !== "conflict" && others(picked, child).length === 0)) set(child, on);
    }
  };
  const set = (row: PageRow, on: boolean) => {
    if (picked.has(row) === on) return;
    on ? picked.add(row) : picked.delete(row);
    follow(row);
  };
  const toggleAll = (shown: PageRow[]) => {
    // 二选一的只补齐已经选了的那一边；都没选、两边又都看得到时，留给用户自己选
    const sameSide = (row: PageRow) => [...picked].some((r) => row.row.pair !== undefined && r.row.pair === row.row.pair && r.row.side === row.row.side);
    // 从清单删除的要用户逐个勾
    const target = shown.filter((r) => r.row.side !== "remove" && (sameSide(r) || (others(picked, r).length === 0 && others(shown, r).length === 0)));
    const all = target.every((r) => picked.has(r));
    for (const r of all ? shown : target) set(r, !all);
  };

  const result = await pick(screen, {
    title,
    order,
    rows: order.filter((r) => rows.includes(r.row)),
    more: order.filter((r) => !rows.includes(r.row)),
    picked,
    enter: () => (picked.size > 0 ? enter : enterEmpty),
    long: true,
    search: order.length > SEARCH_OVER,
    moreName: "以前没选的",
    actions,
    notes: () => notes(ticked()),
    onToggle: follow,
    onToggleAll: toggleAll,
  });
  return result && ticked();
}
