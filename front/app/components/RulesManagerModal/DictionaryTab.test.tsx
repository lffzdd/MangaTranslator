import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DictionaryTab } from "./DictionaryTab";

describe("DictionaryTab", () => {
  it.each([
    ["pre", "OCR 预纠错映射表", "OCR 误读文字", "预纠错规则"],
    ["post", "译后专有名词映射表", "原文匹配词", "专有名词规则"],
  ] as const)("uses the %s dictionary labels", (stage, title, source, rule) => {
    const html = renderToStaticMarkup(
      <DictionaryTab stage={stage} entries={[]} onChange={() => {}} />,
    );
    expect(html).toContain(title);
    expect(html).toContain(source);
    expect(html).toContain(rule);
  });
});
