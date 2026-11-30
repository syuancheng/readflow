/**
 * P65：批量段落翻译纯函数（Prompt 构建 + 编号解析）。
 *
 * 核心特性：
 * - 一次打包 1..12 段，用 [[1]] ... [[2]] ... 显式定界，省请求次数与延迟；
 * - 明确要求原样保留 {{RF0}}、{{RF1}} 等行内占位符（用于还原网页 <code> / <a> / 公式节点）；
 * - 支持 default / tech / casual 三种翻译风格。
 */

export type TranslateStyle = "default" | "tech" | "casual";

export const TRANSLATE_MAX_SEGMENTS = 12;
export const TRANSLATE_MAX_SEGMENT_CHARS = 1600;

const STYLE_DESC: Record<TranslateStyle, string> = {
  default: "自然、准确、通顺的现代简体中文，忠实原意不生硬。",
  tech: "技术文档风格：准确严谨，常见英文技术术语、API 名称、产品名、代码标识符保持英文不强翻，行文简洁专业。",
  casual: "日常口语风格：轻松自然、接地气，像母语者聊天一样顺口，避免翻译腔。",
};

export function normalizeTranslateStyle(raw: unknown): TranslateStyle {
  if (raw === "tech" || raw === "casual") return raw;
  return "default";
}

export function normalizeSegments(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const s = item.replace(/\r\n/g, "\n").trim().slice(0, TRANSLATE_MAX_SEGMENT_CHARS);
    if (!s) continue;
    out.push(s);
    if (out.length >= TRANSLATE_MAX_SEGMENTS) break;
  }
  return out;
}

export function buildBatchTranslatePrompt(input: {
  segments: readonly string[];
  style: TranslateStyle;
  targetLang?: string;
}): { system: string; user: string } {
  const target = input.targetLang === "en" ? "English" : "简体中文";
  const system = [
    `你是一位专业翻译助手，请将下面带编号的文本段落逐段翻译成${target}。`,
    `翻译风格要求：${STYLE_DESC[input.style]}`,
    "硬性格式规则（必须严格遵守）：",
    "1. 严格保持与输入完全一致的段落编号格式：每段以 [[1]]、[[2]]… 开头，段数与顺序必须完全一致，不要合并或拆分段落，不要输出任何额外解释。",
    "2. 原文中出现的形如 {{RF0}}、{{RF1}} 的占位符代表行内代码、链接或公式，必须**原样保留**在译文最自然的语序位置，绝不能删掉、改名或翻译占位符本身。",
    "3. 如果某段本身已经是目标语言、纯代码或无需翻译，请原样输出该段。",
  ].join("\n");

  const user = input.segments.map((seg, i) => `[[${i + 1}]]\n${seg}`).join("\n\n");
  return { system, user };
}

/**
 * 解析模型输出的 [[1]] ... [[2]] ... 译文，返回与输入等长的数组。
 * 若某段模型漏编或格式偶发异常，安全降级为空串（调用方可保留原文不崩溃）。
 */
export function parseBatchTranslateResponse(raw: string, expectedCount: number): string[] {
  const out = new Array<string>(expectedCount).fill("");
  if (expectedCount <= 0) return out;
  const text = raw.trim();
  if (!text) return out;

  // 单段且模型忘了写 [[1]] 时直接兜底取全文
  if (expectedCount === 1 && !/\[\[\s*1\s*\]\]/.test(text)) {
    out[0] = text;
    return out;
  }

  const re = /\[\[\s*(\d+)\s*\]\]/g;
  const matches: { idx: number; start: number; contentStart: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const idx = Number(m[1]) - 1;
    if (idx >= 0 && idx < expectedCount) {
      matches.push({ idx, start: m.index, contentStart: m.index + m[0].length });
    }
  }

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].start : text.length;
    const body = text.slice(cur.contentStart, nextStart).trim();
    if (body) out[cur.idx] = body;
  }
  return out;
}
