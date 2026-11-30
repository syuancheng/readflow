/**
 * P62a：归因诊断四步法中的「第 2 步规则零成本预筛」与「第 3 步受控 JSON 批量归因」。
 *
 * 纯函数，不碰数据库、不发请求，供夜间整理与单测直接调用。
 */
import {
  formatTaxonomyForPrompt,
  isDiagnosisId,
  type DiagnosisChannel,
  type DiagnosisId,
} from "./taxonomy";

export type PreClassifyInput = {
  kind: "lookup" | "explain";
  via: string;
  askKind?: string | null;
  freqRank: number | null;
  isPhrase: boolean;
  repeatCount: number | null;
  hasExplain: boolean;
};

export type PreClassifyResult = {
  diagnosisId: DiagnosisId | null;
  by: "rule" | null;
  /** true 表示仍需送入批量 AI 归因做语义确认；false 表示规则已确定，省去 LLM 调用 */
  needsAi: boolean;
};

/**
 * 第 2 步：规则零成本预筛（消化约 60%~70% 的确定性事件）。
 * - 跨时间重复查 ≥3 次 → 直接归 lex.stubborn；
 * - 听力通路且词频显著低于阅读 P20 → 预打候选 lis.connected_speech，保留 needsAi=true 供语义复核；
 * - 阅读通路纯查词（未追问结构/整句）且词频显著高于 P20 → 直接归 lex.vocab_gap，不调 AI；
 * - 其余（熟词查义、短语、整句/结构/自定义追问）→ 送入批量 AI 归因。
 */
export function preClassifyEvent(
  event: PreClassifyInput,
  readingP20: number | null,
): PreClassifyResult {
  if ((event.repeatCount ?? 0) >= 3) {
    return { diagnosisId: "lex.stubborn", by: "rule", needsAi: false };
  }

  if (event.via === "listening") {
    if (readingP20 !== null && event.freqRank !== null && event.freqRank <= readingP20 * 0.6) {
      return { diagnosisId: "lis.connected_speech", by: "rule", needsAi: true };
    }
    return { diagnosisId: null, by: null, needsAi: true };
  }

  const isPureVocabLookup =
    event.kind === "lookup" &&
    !event.hasExplain &&
    !event.isPhrase &&
    readingP20 !== null &&
    event.freqRank !== null &&
    event.freqRank > readingP20 * 1.5;

  if (isPureVocabLookup) {
    return { diagnosisId: "lex.vocab_gap", by: "rule", needsAi: false };
  }

  return { diagnosisId: null, by: null, needsAi: true };
}

export type BatchDiagnoseItem = {
  eventId: string;
  via: string;
  word: string;
  sentence: string | null;
  freqRank: number | null;
  asks: string[];
  customQuestion: string | null;
  feedback: string[];
  candidateId?: DiagnosisId | null;
};

export type ExistingCardBrief = {
  id: string;
  category: string;
  diagnosisId: string | null;
  status: string;
  summary: string;
  userLocked: boolean;
};

export const BATCH_DIAGNOSE_MAX_ITEMS = 20;

export const BATCH_DIAGNOSE_SYSTEM_PROMPT = [
  "你是一位资深一对一英语老师，正在做每晚的「学生学习归因复盘」。",
  "任务 1（事件归因）：针对下面每条学习事件，从给定的【封闭病灶字典】中选择最准确的 1 个 diagnosisId；若只是偶发无明显规律，填 \"none\"，严禁硬凑，严禁发明字典之外的 ID。",
  "任务 2（讲解偏好提炼）：如果反馈记录里同一类偏好出现 ≥3 次，可在 pedagogyPatches 里给出简短中文观察（≤120字，不要提具体英文单词，不要评价人格）；没有明显规律则留空数组。",
  "严格只输出一个 JSON 对象，不要包含任何多余解释或 Markdown 代码块以外的文字。",
  '输出格式：{"diagnoses":[{"eventId":"...","diagnosisId":"...|none","confidence":"high|medium|low","reason":"≤40字中文"}],"pedagogyPatches":[{"summary":"≤120字中文","channel":"reading|listening|general"}]}',
].join("\n");

export function buildBatchDiagnosePrompt(input: {
  readingP20: number | null;
  items: readonly BatchDiagnoseItem[];
  existingCards: readonly ExistingCardBrief[];
}): { system: string; user: string } {
  const lines: string[] = [];
  lines.push("【封闭病灶字典（只能从以下 ID 中选，或填 none）】");
  lines.push(formatTaxonomyForPrompt());
  lines.push("");
  lines.push(
    `【学生当前参考水位】阅读估算 P20 词频水位：${input.readingP20 !== null ? `约 ${input.readingP20} 词` : "样本不足"}`,
  );

  if (input.existingCards.length > 0) {
    lines.push("");
    lines.push("【已有观察卡（仅供参考，userLocked=true 的卡禁止覆写）】");
    for (const c of input.existingCards.slice(0, 12)) {
      lines.push(
        `- [${c.category}/${c.diagnosisId ?? "-"}] (${c.status}${c.userLocked ? ", userLocked" : ""}) ${c.summary}`,
      );
    }
  }

  lines.push("");
  lines.push("【待归因事件列表】");
  for (const it of input.items.slice(0, BATCH_DIAGNOSE_MAX_ITEMS)) {
    const meta = [
      `eventId=${it.eventId}`,
      `via=${it.via}`,
      `word=${it.word.slice(0, 60)}`,
      it.freqRank !== null ? `freqRank=${it.freqRank}` : null,
      it.candidateId ? `ruleCandidate=${it.candidateId}` : null,
      it.asks.length ? `asks=${it.asks.join(",")}` : null,
      it.feedback.length ? `feedback=${it.feedback.join(",")}` : null,
    ]
      .filter(Boolean)
      .join(" | ");
    lines.push(`- ${meta}`);
    if (it.sentence) lines.push(`  原句：${it.sentence.slice(0, 220)}`);
    if (it.customQuestion) lines.push(`  学生追问：${it.customQuestion.slice(0, 160)}`);
  }

  return { system: BATCH_DIAGNOSE_SYSTEM_PROMPT, user: lines.join("\n") };
}

export type ParsedDiagnosis = {
  eventId: string;
  diagnosisId: DiagnosisId | "none";
  confidence: "high" | "medium" | "low";
  reason: string;
};

export type ParsedPedagogyPatch = {
  summary: string;
  channel: DiagnosisChannel;
};

export type ParsedBatchDiagnose = {
  ok: true;
  diagnoses: ParsedDiagnosis[];
  pedagogyPatches: ParsedPedagogyPatch[];
} | {
  ok: false;
  reason: string;
};

const VALID_CONFIDENCE = new Set(["high", "medium", "low"]);
const VALID_CHANNEL = new Set(["reading", "listening", "general"]);

/** 从可能带 ```json 围栏的模型输出里抽出 JSON 对象并做严格白名单校验 */
export function parseBatchDiagnoseResponse(raw: string): ParsedBatchDiagnose {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const jsonText = fenced ? fenced[1].trim() : trimmed;
  const start = jsonText.indexOf("{");
  const end = jsonText.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return { ok: false, reason: "模型输出不含有效 JSON 对象" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText.slice(start, end + 1));
  } catch {
    return { ok: false, reason: "JSON 解析失败" };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, reason: "JSON 根节点不是对象" };
  }

  const obj = parsed as Record<string, unknown>;
  const diagnoses: ParsedDiagnosis[] = [];
  if (Array.isArray(obj.diagnoses)) {
    for (const item of obj.diagnoses) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      const eventId = typeof r.eventId === "string" ? r.eventId.trim() : "";
      if (!eventId) continue;
      const rawId = r.diagnosisId;
      const diagnosisId = rawId === "none" ? "none" : isDiagnosisId(rawId) ? rawId : null;
      if (!diagnosisId) continue;
      const confidence =
        typeof r.confidence === "string" && VALID_CONFIDENCE.has(r.confidence)
          ? (r.confidence as "high" | "medium" | "low")
          : "medium";
      const reason = typeof r.reason === "string" ? r.reason.trim().slice(0, 80) : "";
      diagnoses.push({ eventId, diagnosisId, confidence, reason });
    }
  }

  const pedagogyPatches: ParsedPedagogyPatch[] = [];
  if (Array.isArray(obj.pedagogyPatches)) {
    for (const item of obj.pedagogyPatches) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      const summary = typeof r.summary === "string" ? r.summary.trim().slice(0, 160) : "";
      if (!summary) continue;
      const channel =
        typeof r.channel === "string" && VALID_CHANNEL.has(r.channel)
          ? (r.channel as DiagnosisChannel)
          : "general";
      pedagogyPatches.push({ summary, channel });
    }
  }

  return { ok: true, diagnoses, pedagogyPatches };
}
