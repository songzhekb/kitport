import { describe, expect, test } from "bun:test";
import { removeJsonc, setJsonc } from "../src/jsonc-edit.ts";
import { parseJsonc } from "../src/settings.ts";

describe("setJsonc", () => {
  test("替换已有的值，其他文字、注释、CRLF、BOM 都不动", () => {
    const text = '\uFEFF// 说明\r\n{\r\n\t"a" : 1, // 甲\r\n\t/* 乙 */ "url": "https://x//y",\r\n\t"b": [1, 2,],\r\n}\r\n';
    expect(setJsonc(text, ["a"], 2)).toBe(text.replace('"a" : 1', '"a" : 2'));
    expect(setJsonc(text, ["b"], { x: 1 })).toBe(text.replace("[1, 2,]", '{\r\n\t\t"x": 1\r\n\t}'));
  });
  test("值相同时一个字都不变，子项顺序、写法不同也算相同", () => {
    const text = '{ "t": {"b":2, /* 注 */ "a":[1.0,],}, "s": "\\u0041" }';
    expect(setJsonc(text, ["t"], { a: [1], b: 2 })).toBe(text);
    expect(setJsonc(text, ["s"], "A")).toBe(text);
  });
  test("名称里的点不表示层级", () => {
    expect(setJsonc('{"editor": {"fontSize": 1}, "editor.fontSize": 2}', ["editor.fontSize"], 3)).toBe('{"editor": {"fontSize": 1}, "editor.fontSize": 3}');
  });
  test.each([
    ["没有末尾逗号，行尾注释跟着原来的项", '{\n    "a": 1 // 甲\n}\n', '{\n    "a": 1, // 甲\n    "k": 9\n}\n'],
    ["有末尾逗号时保持", '{\n  "a": 1, // 甲\n  // "b": 2,\n}', '{\n  "a": 1, // 甲\n  // "b": 2,\n  "k": 9,\n}'],
    ["空对象", "{}", '{\n  "k": 9\n}'],
    ["空对象里有换行", "{\n}\n", '{\n  "k": 9\n}\n'],
    ["空对象里只有注释", "{\n  // 甲\n}", '{\n  // 甲\n  "k": 9\n}'],
    ["空对象里只有逗号", "{ // 甲\n,}", '{"k": 9 // 甲\n,}'],
    ["单行对象", '{ "a": 1 }', '{ "a": 1, "k": 9 }'],
    ["单行对象，末尾逗号", '{ "a": 1, }', '{ "a": 1, "k": 9, }'],
    ["单行对象后面有注释", '{ "a": 1 // 甲\n}', '{ "a": 1, "k": 9 // 甲\n}'],
    ["括号紧跟最后一项", '{\n  "a": 1}', '{\n  "a": 1,\n  "k": 9}'],
    ["空文件", "", '{\n  "k": 9\n}\n'],
    ["空文件有 BOM", "\uFEFF", '\uFEFF{\n  "k": 9\n}\n'],
    ["只有注释", "// 甲", '// 甲\n{\n  "k": 9\n}\n'],
  ])("加新的项：%s", (_, before, after) => {
    expect(setJsonc(before, ["k"], 9)).toBe(after);
    expect(parseJsonc(after)).toMatchObject({ k: 9 });
  });
  test("外层没有、或不是对象时一并创建", () => {
    expect(setJsonc('{\n  "a": 1\n}', ["t", "x", "y"], true)).toBe('{\n  "a": 1,\n  "t": {\n    "x": {\n      "y": true\n    }\n  }\n}');
    expect(setJsonc('{\n  "t": null\n}', ["t", "x"], 1)).toBe('{\n  "t": {\n    "x": 1\n  }\n}');
    expect(setJsonc('{\n  "t": {\n    "a": 1\n  }\n}', ["t", "x"], 1)).toBe('{\n  "t": {\n    "a": 1,\n    "x": 1\n  }\n}');
  });
  test("重复的名称改最后一个，外层重复也一样", () => {
    expect(setJsonc('{"a": 1, "\\u0061": 2, "b": 3}', ["a"], 1)).toBe('{"a": 1, "\\u0061": 1, "b": 3}');
    expect(setJsonc('{"t": {"x": 1}, "t": {"y": 1}}', ["t", "x"], 1)).toBe('{"t": {"x": 1}, "t": {"y": 1, "x": 1}}');
  });
  test("__proto__、constructor 当成普通名称", () => {
    const text = setJsonc(setJsonc("{}", ["__proto__", "constructor"], 1), ["constructor"], 2);
    expect(text).toBe('{\n  "__proto__": {\n    "constructor": 1\n  },\n  "constructor": 2\n}');
    expect(setJsonc(text, ["__proto__"], JSON.parse('{"constructor": 1}'))).toBe(text);
    const nested = JSON.parse('{"__proto__": 1}');
    expect(setJsonc('{"a": {"__proto__": 2}}', ["a"], nested)).toBe('{"a": {"__proto__":1}}');
  });
  test("格式有误、最外层不是对象时报错", () => {
    for (const bad of ['{"a": ', "[1]", '"x"', '{"a": 1} x']) expect(() => setJsonc(bad, ["a"], 1)).toThrow();
  });

  test("随机：结果等于预期的对象，注释都还在", () => {
    let seed = 20261223;
    const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = <T>(list: T[]) => list[rand(list.length)]!;
    const names = ["a", "b", "a.b", "__proto__", 'q"//', "constructor"];
    const set = (target: Record<string, unknown>, name: string, value: unknown) =>
      Object.defineProperty(target, name, { value, enumerable: true, configurable: true, writable: true });

    for (let round = 0; round < 1500; round++) {
      const eol = pick(["\n", "\r\n"]);
      let count = 0;
      const gap = () => pick(["", " ", eol, `${eol}    `, () => ` /* c${count++}, } */ `, () => ` // "c${count++}": {${eol}`].map((g) => (typeof g === "string" ? () => g : g)))();
      const scalar = () => pick<unknown>([1, -2.5, true, null, "x // y", ",}", [1, { a: 2 }], []]);
      // 注释只放在对象的项之间：值被替换时，值里面的注释本来就会消失
      const object = (depth: number): string => {
        const items = Array.from({ length: rand(4) }, () => `${gap()}${JSON.stringify(pick(names))}:${depth > 0 && rand(2) ? object(depth - 1) : JSON.stringify(scalar())}${gap()}`);
        return `{${items.join(",")}${items.length > 0 && rand(2) ? "," : ""}${gap()}}`;
      };
      const text = pick(["", "\uFEFF"]) + gap() + object(2) + gap();
      const path = Array.from({ length: 1 + rand(3) }, () => pick(names));
      const value = scalar();

      const expected = parseJsonc(text) as Record<string, unknown>;
      let at = expected;
      let replaced: unknown;
      for (const [i, name] of path.entries()) {
        const old = Object.hasOwn(at, name) ? at[name] : undefined;
        if (i === path.length - 1) {
          replaced = old;
          set(at, name, value);
        } else if (typeof old === "object" && old !== null && !Array.isArray(old)) at = old as Record<string, unknown>;
        else at = set(at, name, {})[name] as Record<string, unknown>;
      }
      const next = setJsonc(text, path, value);
      expect(JSON.stringify(sorted(parseJsonc(next))), text).toBe(JSON.stringify(sorted(expected)));
      expect(setJsonc(next, path, value)).toBe(next);
      expect(next.startsWith("\uFEFF")).toBe(text.startsWith("\uFEFF"));
      if (eol === "\r\n" && text.includes(eol)) expect(next).not.toMatch(/[^\r]\n/);
      if (typeof replaced !== "object" || replaced === null || Array.isArray(replaced)) {
        for (let i = 0; i < count; i++) if (text.includes(`c${i}`)) expect(next, text).toMatch(new RegExp(`/\\* c${i}, } \\*/|// "c${i}": \\{`));
      }
    }
  });
});

describe("removeJsonc", () => {
  test("删掉一项：连同它的一行和多出来的逗号，其他原样保留", () => {
    const text = '{\r\n  // 说明\r\n  "a": 1,\r\n  "b": { "c": [1, 2], "d": 3 }, // 行尾\r\n  "e": "x,y"\r\n}\r\n';
    expect(removeJsonc(text, ["a"])).toBe('{\r\n  // 说明\r\n  "b": { "c": [1, 2], "d": 3 }, // 行尾\r\n  "e": "x,y"\r\n}\r\n');
    expect(removeJsonc(text, ["e"])).toBe('{\r\n  // 说明\r\n  "a": 1,\r\n  "b": { "c": [1, 2], "d": 3 } // 行尾\r\n}\r\n');
    expect(parseJsonc(removeJsonc(text, ["b", "c"]))).toEqual({ a: 1, b: { d: 3 }, e: "x,y" });
    expect(parseJsonc(removeJsonc(text, ["b", "d"]))).toEqual({ a: 1, b: { c: [1, 2] }, e: "x,y" });
    // 后面有注释时，注释留下
    expect(removeJsonc(text, ["b"])).toContain("// 行尾");
  });

  test("各种写法都只少这一项；没有这一项、重复的名称不动", () => {
    for (const text of ['{"a":1}', '{"a":1,}', '{"a":1,"b":2}', '{"b":2,"a":1}', '{"b":2,"a":1,}', '{ /* x */ "a": {"z":[{}]}, "b": 2 }']) {
      const { a, ...rest } = parseJsonc(text) as Record<string, unknown>;
      expect(parseJsonc(removeJsonc(text, ["a"])), text).toEqual(rest);
    }
    for (const [text, path] of [['{"b":1}', ["a"]], ['{"a":1,"a":2}', ["a"]], ['{"a":1}', ["a", "b"]], ["[1]", ["0"]]] as [string, string[]][]) expect(removeJsonc(text, path)).toBe(text);
  });
});

/** 按名称排序后再比较：__proto__ 也要比到，而顺序不重要 */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)]);
}
