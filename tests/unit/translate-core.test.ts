import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBatchTranslatePrompt,
  normalizeSegments,
  normalizeTranslateStyle,
  parseBatchTranslateResponse,
} from "../../src/lib/translate-core";

test("translate-core: 风格与段落规范化", () => {
  assert.equal(normalizeTranslateStyle("tech"), "tech");
  assert.equal(normalizeTranslateStyle("casual"), "casual");
  assert.equal(normalizeTranslateStyle("unknown"), "default");
  assert.deepEqual(normalizeSegments(["  hello  ", "", 123, "world\r\nline"]), ["hello", "world\nline"]);
  assert.deepEqual(normalizeSegments("not-array"), []);
});

test("translate-core: Prompt 包含占位符保留铁律与批量编号解析", () => {
  const prompt = buildBatchTranslatePrompt({
    segments: ["Install {{RF0}} on macOS.", "See {{RF1}} for details."],
    style: "tech",
  });
  assert.ok(prompt.system.includes("{{RF0}}"));
  assert.ok(prompt.system.includes("技术文档风格"));
  assert.ok(prompt.user.includes("[[1]]"));
  assert.ok(prompt.user.includes("[[2]]"));

  const parsed = parseBatchTranslateResponse(
    "[[1]]\n在 macOS 上安装 {{RF0}}。\n\n[[2]]\n详情请查看 {{RF1}}。",
    2,
  );
  assert.deepEqual(parsed, ["在 macOS 上安装 {{RF0}}。", "详情请查看 {{RF1}}。"]);

  // 单段漏写 [[1]] 应兜底返回原文
  assert.deepEqual(parseBatchTranslateResponse("单段译文", 1), ["单段译文"]);
  assert.deepEqual(parseBatchTranslateResponse("", 2), ["", ""]);
});
