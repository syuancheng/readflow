/**
 * P62c：老师档案本（L3 观察卡 + 《教学法手册》）与跨文章记忆唤醒的 Prompt 拼装纯函数。
 *
 * 严格遵循 P57b 前缀缓存约束：
 * - buildNotebookPromptBlock 输出放入 L1（用户层，同一用户多轮查词高度稳定，命中缓存）；
 * - formatMemoryRecallLines 输出放入 L5 观察块尾部（每次查词不同，不污染前缀缓存）。
 */
import type { TeacherNoteCard } from "./cards-state";
import { selectPlaybookHints } from "./playbook";
import { taxonomyEntry } from "./taxonomy";

export const NOTEBOOK_PROMPT_MAX_CHARS = 420;

export type MemoryRecallPromptItem = {
  textTitle: string;
  sentence: string;
  daysAgo: number;
};

/**
 * 将已确认的 L3 活跃病灶卡（附带对应《教学法手册》讲法）与讲解偏好卡
 * 压缩成 ≤ maxChars 字的稳定文本块，放入 L1 用户层。
 * 若用户尚无任何 confirmed 卡片，返回空串 ""（老用户优雅降级，零改动）。
 */
export function buildNotebookPromptBlock(
  cards: readonly TeacherNoteCard[],
  scene: "reading" | "listening" = "reading",
  maxChars = NOTEBOOK_PROMPT_MAX_CHARS,
): string {
  const confirmed = cards.filter((c) => c.status === "confirmed");
  if (confirmed.length === 0) return "";

  const diagCandidates = confirmed
    .filter((c): c is TeacherNoteCard & { diagnosisId: NonNullable<TeacherNoteCard["diagnosisId"]> } =>
      c.category === "diagnosis" && c.diagnosisId !== null,
    )
    .map((c) => ({
      diagnosisId: c.diagnosisId,
      channel: c.channel,
      pinned: c.pinned,
      evidenceCount: c.evidenceCount,
    }));

  const hints = selectPlaybookHints(diagCandidates, scene, 3);
  const pedagogies = confirmed
    .filter((c) => c.category === "pedagogy" && (c.channel === scene || c.channel === "general"))
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.userLocked !== b.userLocked) return a.userLocked ? -1 : 1;
      return b.evidenceCount - a.evidenceCount;
    })
    .slice(0, 2);

  if (hints.length === 0 && pedagogies.length === 0) return "";

  const lines: string[] = [
    "【老师档案本 · 活跃观察与教法策略（仅作内部教学指导，回答里不要提及“档案本”或“手册”）】",
  ];

  for (const h of hints) {
    const label = taxonomyEntry(h.diagnosisId).label;
    lines.push(`- 活跃薄弱点「${label}」：${h.teachRule}（${h.avoidRule}）`);
  }
  for (const p of pedagogies) {
    lines.push(`- 讲解偏好：${p.summary.trim()}`);
  }

  let out = lines.join("\n");
  if (out.length <= maxChars) return out;

  // 超预算时从末尾逐条丢弃低优先级行，保证语义完整不截断半句话
  while (lines.length > 2 && out.length > maxChars) {
    lines.pop();
    out = lines.join("\n");
  }
  return out.length <= maxChars ? out : `${out.slice(0, maxChars - 1)}…`;
}

/** 格式化跨文章历史原句回忆，注入 L5 观察块（最多 2 条，极简克制） */
export function formatMemoryRecallLines(items: readonly MemoryRecallPromptItem[]): string[] {
  const out: string[] = [];
  for (const item of items.slice(0, 2)) {
    const sentence = item.sentence.replace(/\s+/g, " ").trim().slice(0, 120);
    if (!sentence) continue;
    const when = item.daysAgo <= 0 ? "今天" : `${item.daysAgo} 天前`;
    const title = item.textTitle.trim() ? `《${item.textTitle.trim().slice(0, 30)}》` : "另一篇文章";
    out.push(`- 跨文章记忆唤醒：学生 ${when}在${title}也查过这个词，旧原句：“${sentence}”（可顺手对比语境异同）`);
  }
  return out;
}
