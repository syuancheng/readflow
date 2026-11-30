/**
 * P62a：L3 老师观察卡的跨时间聚类状态机与安全 Patch 引擎。
 *
 * 状态迁移：
 *   observing (1~2 次) → confirmed (≥3 次且跨 ≥2 篇不同文章/听力) → mastered (归档进 L4 里程碑)
 * 安全闸门：
 *   userLocked=true 或 status="dismissed" 的卡片，AI Patch 绝不可覆写 summary 或强制改状态。
 * 纯函数，不碰数据库，可 100% 单测。
 */
import { taxonomyEntry, type DiagnosisChannel, type DiagnosisId } from "./taxonomy";

export type CardCategory = "diagnosis" | "pedagogy" | "interest" | "legacy";
export type CardStatus = "observing" | "confirmed" | "mastered" | "dismissed";

export type CardEvidence = {
  contextId: string | null;
  textId: string | null;
  textTitle: string;
  quote: string;
  sentence: string;
  at: number;
};

export type TeacherNoteCard = {
  id: string;
  category: CardCategory;
  diagnosisId: DiagnosisId | null;
  channel: DiagnosisChannel;
  status: CardStatus;
  summary: string;
  evidenceCount: number;
  distinctTexts: number;
  evidences: CardEvidence[];
  quizPassStreak: number;
  pinned: boolean;
  userLocked: boolean;
  lastHitAt: number;
  createdAt: number;
  updatedAt: number;
};

export type DiagnosisHit = {
  diagnosisId: DiagnosisId;
  evidence: CardEvidence;
  /** 可选：AI 归因附带的简短观察补充 */
  summaryHint?: string;
};

export type MilestoneDraft = {
  kind: "mastered";
  title: string;
  body: string;
  refId: string;
  diagnosisId: DiagnosisId | null;
  createdAt: number;
};

export type StateTransitionResult = {
  upserted: TeacherNoteCard[];
  milestones: MilestoneDraft[];
};

export const CONFIRM_MIN_HITS = 3;
export const CONFIRM_MIN_TEXTS = 2;
export const MASTER_SILENT_DAYS = 30;
export const MASTER_MIN_RECENT_TEXTS = 3;
export const MASTER_QUIZ_STREAK = 2;
export const MAX_EVIDENCES_PER_CARD = 3;

const DAY_MS = 24 * 3600 * 1000;

/** 滚动合并最近 3 条证据（按 contextId + quote 去重，新在前） */
export function mergeEvidences(
  existing: readonly CardEvidence[],
  incoming: readonly CardEvidence[],
): CardEvidence[] {
  const seen = new Set<string>();
  const merged = [...incoming, ...existing].sort((a, b) => b.at - a.at);
  const out: CardEvidence[] = [];
  for (const ev of merged) {
    const key = ev.contextId ? `ctx:${ev.contextId}` : `q:${ev.textId ?? ""}:${ev.quote.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ev);
    if (out.length >= MAX_EVIDENCES_PER_CARD) break;
  }
  return out;
}

/** 估算独立来源数：结合已有 distinctTexts 与新证据中的 textId 去重 */
function countDistinctTexts(existing: TeacherNoteCard | null, incoming: readonly CardEvidence[]): number {
  const existingIds = new Set(
    (existing?.evidences ?? []).map((e) => e.textId).filter((id): id is string => Boolean(id)),
  );
  let added = 0;
  for (const ev of incoming) {
    if (ev.textId && !existingIds.has(ev.textId)) {
      existingIds.add(ev.textId);
      added += 1;
    }
  }
  const base = existing ? existing.distinctTexts : 0;
  if (base === 0) return Math.max(1, existingIds.size);
  return base + added;
}

/**
 * 将一批新命中的病灶应用到现有 L3 卡片上，输出需要落库的 upserted 卡片与毕业里程碑。
 * idFactory 允许单测注入确定性 ID。
 */
export function applyDiagnosesToCards(input: {
  existingCards: readonly TeacherNoteCard[];
  hits: readonly DiagnosisHit[];
  now: number;
  /** 最近 30 天内学生读/听过的材料篇数（用于判断「长期零触发自动毕业」） */
  recentActiveTexts?: number;
  idFactory?: () => string;
}): StateTransitionResult {
  const { existingCards, hits, now } = input;
  const recentActiveTexts = input.recentActiveTexts ?? 0;
  const makeId = input.idFactory ?? (() => `card_${now}_${Math.random().toString(36).slice(2, 8)}`);

  // 按 diagnosisId 聚合本批新命中
  const grouped = new Map<DiagnosisId, DiagnosisHit[]>();
  for (const h of hits) {
    const arr = grouped.get(h.diagnosisId);
    if (arr) arr.push(h);
    else grouped.set(h.diagnosisId, [h]);
  }

  const activeByDiag = new Map<DiagnosisId, TeacherNoteCard>();
  const dismissedDiags = new Set<DiagnosisId>();
  for (const c of existingCards) {
    if (!c.diagnosisId) continue;
    if (c.status === "observing" || c.status === "confirmed") {
      activeByDiag.set(c.diagnosisId, c);
    } else if (c.status === "dismissed") {
      dismissedDiags.add(c.diagnosisId);
    }
  }

  const upserted: TeacherNoteCard[] = [];
  const touchedIds = new Set<string>();

  for (const [diagId, list] of grouped.entries()) {
    const existing = activeByDiag.get(diagId) ?? null;
    // 学生明确划掉过的病灶，不再自动重建打扰（除非未来手动恢复）
    if (!existing && dismissedDiags.has(diagId)) continue;

    const entry = taxonomyEntry(diagId);
    const incomingEvidences = list.map((h) => h.evidence);
    const latestAt = Math.max(...incomingEvidences.map((e) => e.at), now);

    if (existing) {
      const nextCount = existing.evidenceCount + list.length;
      const nextDistinct = countDistinctTexts(existing, incomingEvidences);
      const nextEvidences = mergeEvidences(existing.evidences, incomingEvidences);
      let nextStatus: CardStatus = existing.status;
      if (
        !existing.userLocked &&
        existing.status === "observing" &&
        nextCount >= CONFIRM_MIN_HITS &&
        nextDistinct >= CONFIRM_MIN_TEXTS
      ) {
        nextStatus = "confirmed";
      }
      const updated: TeacherNoteCard = {
        ...existing,
        status: nextStatus,
        // 安全闸门：userLocked=true 时绝不覆盖 summary
        summary: existing.userLocked ? existing.summary : existing.summary || entry.defaultSummary,
        evidenceCount: nextCount,
        distinctTexts: nextDistinct,
        evidences: nextEvidences,
        lastHitAt: Math.max(existing.lastHitAt, latestAt),
        updatedAt: now,
      };
      upserted.push(updated);
      touchedIds.add(updated.id);
    } else {
      const distinct = countDistinctTexts(null, incomingEvidences);
      const status: CardStatus =
        list.length >= CONFIRM_MIN_HITS && distinct >= CONFIRM_MIN_TEXTS ? "confirmed" : "observing";
      const created: TeacherNoteCard = {
        id: makeId(),
        category: "diagnosis",
        diagnosisId: diagId,
        channel: entry.channel,
        status,
        summary: entry.defaultSummary,
        evidenceCount: list.length,
        distinctTexts: distinct,
        evidences: mergeEvidences([], incomingEvidences),
        quizPassStreak: 0,
        pinned: false,
        userLocked: false,
        lastHitAt: latestAt,
        createdAt: now,
        updatedAt: now,
      };
      upserted.push(created);
      touchedIds.add(created.id);
    }
  }

  // 检查现有 confirmed 病灶卡是否达到毕业条件（迁入 L4 成长里程碑）
  const milestones: MilestoneDraft[] = [];
  for (const card of existingCards) {
    if (card.category !== "diagnosis" || card.status !== "confirmed") continue;
    if (touchedIds.has(card.id)) continue; // 本批刚又命中了，当然不毕业
    if (card.userLocked) continue; // 学生手动锁定的重点卡不自动毕业

    const silentEnough =
      now - card.lastHitAt >= MASTER_SILENT_DAYS * DAY_MS &&
      recentActiveTexts >= MASTER_MIN_RECENT_TEXTS;
    const quizMastered = card.quizPassStreak >= MASTER_QUIZ_STREAK;

    if (silentEnough || quizMastered) {
      const label = card.diagnosisId ? taxonomyEntry(card.diagnosisId).label : "核心卡点";
      const reason = quizMastered
        ? `在针对性小练中连续答对 ${card.quizPassStreak} 次`
        : `连续 ${MASTER_SILENT_DAYS} 天读完 ${recentActiveTexts} 篇材料未再触发`;
      upserted.push({
        ...card,
        status: "mastered",
        updatedAt: now,
      });
      milestones.push({
        kind: "mastered",
        title: `已攻克：${label}`,
        body: `此前累计触发 ${card.evidenceCount} 次；${reason}，已从活跃薄弱点毕业。`,
        refId: card.id,
        diagnosisId: card.diagnosisId,
        createdAt: now,
      });
    }
  }

  return { upserted, milestones };
}
