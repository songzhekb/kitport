// 中文提示的折行：整段一起算，在标点和词之间断开，不留只有一两个字的最后一行。
// 规则参考 Good Rag（github.com/jeanxcrj/good-rag）的思路；终端里字距固定，所以只选在哪里断开。

/** ● … 等在部分终端里占两格，按两格算 */
const widthOf = (text: string) => Bun.stringWidth(text, { ambiguousIsNarrow: false });

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
/** 不能放在行首 */
const NO_START = /^[，。、；：！？）」』】》…,.;:!?)\]}%]/;
/** 不能放在行尾 */
const NO_END = /[（「『【《(\[{]$/;
/** 跟着前面的词 */
const TRAILING = /^(?:的|了|着|地|得|吗|呢|吧|过)$/;
/** 跟着后面的词 */
const LEADING = /^(?:不|没|很|最|更|每|第|这|那|请|再|把|被)$/;
/** 不能拆开：要运行的命令、按键说明、没有空格的英文和路径 */
const WHOLE = /(?:kp|gh) [a-z]+(?: [\w.:/\\"@-]+)*|[\x21-\x7e]+(?:\\[^\s，。、；：）」]+)*/g;

/** 拆成不能再断开的小段 */
function piecesOf(text: string): string[] {
  const pieces: string[] = [];
  const push = (part: string) => {
    const last = pieces.at(-1);
    const joins = last !== undefined && (NO_START.test(part) || NO_END.test(last) || TRAILING.test(part) || LEADING.test(last) || (/\d$/.test(last) && !/^\s/.test(part)));
    if (joins) pieces[pieces.length - 1] = last + part;
    else pieces.push(part);
  };
  let at = 0;
  const words = (part: string) => {
    for (const { segment } of segmenter.segment(part)) push(segment);
  };
  for (const m of text.matchAll(WHOLE)) {
    words(text.slice(at, m.index));
    push(m[0]);
    at = m.index + m[0].length;
  }
  words(text.slice(at));
  return pieces;
}

/** 折成每行不超过 width；比一行还长的命令、网址不拆开 */
export function wrapText(text: string, width: number): string[] {
  if (widthOf(text) <= width) return [text];
  const pieces = piecesOf(text);
  const count = pieces.length;
  /** best[i]：从第 i 段开始排到最后的最小代价，和这一行到哪里为止 */
  const best: { cost: number; end: number }[] = Array.from({ length: count + 1 }, () => ({ cost: 0, end: count }));
  const lineOf = (from: number, to: number) => pieces.slice(from, to).join("").trim();
  for (let i = count - 1; i >= 0; i--) {
    best[i] = { cost: Infinity, end: i + 1 };
    for (let end = i + 1; end <= count; end++) {
      const line = lineOf(i, end);
      const used = widthOf(line);
      if (used > width && end > i + 1) break;
      const empty = Math.max(0, width - used) / width;
      const isLast = end === count;
      let cost = isLast ? 0 : 100 * empty ** 2;
      // 最后一行太短
      if (isLast && i > 0 && used < width / 4) cost += 60;
      // 在句子、分句结束的地方断开更好读
      if (!isLast && /[。！？]$/.test(line)) cost -= 12;
      else if (!isLast && /[，；：、）」]$/.test(line)) cost -= 6;
      // 多一行也有代价，不会为了好看断得太碎
      cost += 5 + best[end]!.cost;
      if (cost < best[i]!.cost) best[i] = { cost, end };
    }
  }
  const lines: string[] = [];
  for (let i = 0; i < count; i = best[i]!.end) lines.push(lineOf(i, best[i]!.end));
  return lines.filter((l) => l !== "");
}
