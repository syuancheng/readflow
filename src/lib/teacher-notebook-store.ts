/**
 * P62b：一对一老师档案本的 SQLite 存储层（L3 观察卡 + L4 里程碑 + L1 待归因事件聚合 + 原子 Patch）。
 *
 * 刻意使用相对路径 import，既供 Next.js 服务端调用，也能直接进 tsconfig.unit.json 跑真实 SQLite 单测。
 */
import { randomUUID } from "node:crypto";
import { sqlite } from "../db/sqlite";
import type {
  CardCategory,
  CardEvidence,
  CardStatus,
  MilestoneDraft,
  TeacherNoteCard,
} from "./learner/cards-state";
import type { ParsedPedagogyPatch } from "./learner/diagnose";
import { isDiagnosisId, type DiagnosisChannel, type DiagnosisId } from "./learner/taxonomy";

type RawCardRow = {
  id: string;
  user_id: string;
  category: string;
  diagnosis_id: string | null;
  channel: string;
  status: string;
  summary: string;
  evidence_count: number;
  distinct_texts: number;
  evidence_json: string;
  quiz_pass_streak: number;
  pinned: number;
  user_locked: number;
  last_hit_at: number;
  created_at: number;
  updated_at: number;
};

export type TeacherMilestone = {
  id: string;
  userId: string;
  kind: "mastered" | "lesson_review" | "weekly_plan";
  title: string;
  body: string;
  refId: string | null;
  meta: Record<string, unknown>;
  createdAt: number;
};

export type UndiagnosedEventGroup = {
  /** 本组代表事件 ID（优先取 lookup，否则取最早的 explain），用于回填 diagnosis_id */
  eventId: string;
  /** 本组包含的所有 explain_events.id（按 context_id 捆绑），回填时一起标记已归因 */
  eventIds: string[];
  kind: "lookup" | "explain";
  via: string;
  word: string;
  lemma: string | null;
  freqRank: number | null;
  isPhrase: boolean;
  repeatCount: number | null;
  hasExplain: boolean;
  asks: string[];
  customQuestion: string | null;
  feedback: string[];
  contextId: string | null;
  textId: string | null;
  textTitle: string;
  sentence: string | null;
  createdAt: number;
};

function parseEvidences(raw: string | null | undefined): CardEvidence[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function toCard(row: RawCardRow): TeacherNoteCard {
  const channel: DiagnosisChannel =
    row.channel === "listening" || row.channel === "general" ? row.channel : "reading";
  const category: CardCategory =
    row.category === "pedagogy" || row.category === "interest" || row.category === "legacy"
      ? row.category
      : "diagnosis";
  const status: CardStatus =
    row.status === "confirmed" || row.status === "mastered" || row.status === "dismissed"
      ? row.status
      : "observing";
  return {
    id: row.id,
    category,
    diagnosisId: isDiagnosisId(row.diagnosis_id) ? row.diagnosis_id : null,
    channel,
    status,
    summary: row.summary,
    evidenceCount: Number(row.evidence_count) || 1,
    distinctTexts: Number(row.distinct_texts) || 1,
    evidences: parseEvidences(row.evidence_json),
    quizPassStreak: Number(row.quiz_pass_streak) || 0,
    pinned: row.pinned === 1,
    userLocked: row.user_locked === 1,
    lastHitAt: Number(row.last_hit_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** 读取用户的 L3 观察卡（默认全部，可按状态过滤） */
export function listTeacherCards(
  userId: string,
  opts?: { statuses?: readonly CardStatus[]; category?: CardCategory },
): TeacherNoteCard[] {
  const clauses = ["user_id = ?"];
  const params: unknown[] = [userId];
  if (opts?.statuses && opts.statuses.length > 0) {
    clauses.push(`status IN (${opts.statuses.map(() => "?").join(",")})`);
    params.push(...opts.statuses);
  }
  if (opts?.category) {
    clauses.push("category = ?");
    params.push(opts.category);
  }
  const rows = sqlite
    .prepare(
      `SELECT * FROM teacher_note_cards
        WHERE ${clauses.join(" AND ")}
        ORDER BY pinned DESC, evidence_count DESC, updated_at DESC`,
    )
    .all(...params) as RawCardRow[];
  return rows.map(toCard);
}

/** 读取 L4 里程碑 / 课后简评 / 周计划 */
export function listTeacherMilestones(
  userId: string,
  opts?: { kind?: TeacherMilestone["kind"]; limit?: number },
): TeacherMilestone[] {
  const limit = Math.max(1, Math.min(100, opts?.limit ?? 30));
  const rows = opts?.kind
    ? (sqlite
        .prepare(
          `SELECT * FROM teacher_milestones
            WHERE user_id = ? AND kind = ?
            ORDER BY created_at DESC LIMIT ?`,
        )
        .all(userId, opts.kind, limit) as {
        id: string;
        user_id: string;
        kind: string;
        title: string;
        body: string;
        ref_id: string | null;
        meta_json: string;
        created_at: number;
      }[])
    : (sqlite
        .prepare(
          `SELECT * FROM teacher_milestones
            WHERE user_id = ?
            ORDER BY created_at DESC LIMIT ?`,
        )
        .all(userId, limit) as {
        id: string;
        user_id: string;
        kind: string;
        title: string;
        body: string;
        ref_id: string | null;
        meta_json: string;
        created_at: number;
      }[]);

  return rows.map((r) => {
    let meta: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(r.meta_json || "{}");
      if (parsed && typeof parsed === "object") meta = parsed as Record<string, unknown>;
    } catch {
      /* 忽略损坏 JSON */
    }
    const kind =
      r.kind === "lesson_review" || r.kind === "weekly_plan" ? r.kind : "mastered";
    return {
      id: r.id,
      userId: r.user_id,
      kind,
      title: r.title,
      body: r.body,
      refId: r.ref_id,
      meta,
      createdAt: Number(r.created_at),
    };
  });
}

export function addTeacherMilestone(
  userId: string,
  input: {
    kind: TeacherMilestone["kind"];
    title: string;
    body: string;
    refId?: string | null;
    meta?: Record<string, unknown>;
    createdAt?: number;
  },
): TeacherMilestone {
  const id = randomUUID();
  const createdAt = input.createdAt ?? Date.now();
  const meta = input.meta ?? {};
  sqlite
    .prepare(
      `INSERT INTO teacher_milestones (id, user_id, kind, title, body, ref_id, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      userId,
      input.kind,
      input.title.slice(0, 120),
      input.body.slice(0, 600),
      input.refId ?? null,
      JSON.stringify(meta),
      createdAt,
    );
  return {
    id,
    userId,
    kind: input.kind,
    title: input.title.slice(0, 120),
    body: input.body.slice(0, 600),
    refId: input.refId ?? null,
    meta,
    createdAt,
  };
}

/**
 * 读取尚未归因（diagnosis_id IS NULL）的事件，按 context_id 捆绑成「一次完整提问」分组。
 * 左联 contexts 和 texts 补齐原句与文章标题，供规则预筛和 AI 批量归因使用。
 */
export function loadUndiagnosedEventGroups(
  userId: string,
  opts?: { since?: number; limit?: number },
): UndiagnosedEventGroup[] {
  const since = opts?.since ?? 0;
  const limit = Math.max(1, Math.min(200, opts?.limit ?? 80));

  const rows = sqlite
    .prepare(
      `SELECT e.id, e.kind, e.via, e.ask_kind, e.word, e.lemma, e.freq_rank, e.is_phrase,
              e.repeat_count, e.text_id, e.context_id, e.feedback, e.custom_question, e.created_at,
              CASE WHEN c.id IS NOT NULL THEN (c.prefix || c.quote || c.suffix) ELSE NULL END AS ctx_sentence,
              t.title AS text_title
         FROM explain_events e
         LEFT JOIN contexts c ON c.id = e.context_id
         LEFT JOIN texts t ON t.id = e.text_id AND t.user_id = e.user_id
        WHERE e.user_id = ?
          AND e.diagnosis_id IS NULL
          AND e.created_at > ?
          AND e.kind IN ('lookup', 'explain')
        ORDER BY e.created_at ASC
        LIMIT ?`,
    )
    .all(userId, since, limit * 3) as {
    id: string;
    kind: string;
    via: string;
    ask_kind: string | null;
    word: string | null;
    lemma: string | null;
    freq_rank: number | null;
    is_phrase: number;
    repeat_count: number | null;
    text_id: string | null;
    context_id: string | null;
    feedback: string | null;
    custom_question: string | null;
    created_at: number;
    ctx_sentence: string | null;
    text_title: string | null;
  }[];

  const byKey = new Map<string, UndiagnosedEventGroup>();
  const ordered: UndiagnosedEventGroup[] = [];

  for (const r of rows) {
    const key = r.context_id ? `ctx:${r.context_id}` : `ev:${r.id}`;
    const existing = byKey.get(key);
    const kind: "lookup" | "explain" = r.kind === "explain" ? "explain" : "lookup";
    if (!existing) {
      const group: UndiagnosedEventGroup = {
        eventId: r.id,
        eventIds: [r.id],
        kind,
        via: r.via || "reader",
        word: String(r.word ?? ""),
        lemma: r.lemma,
        freqRank: r.freq_rank,
        isPhrase: r.is_phrase === 1,
        repeatCount: r.repeat_count,
        hasExplain: kind === "explain",
        asks: kind === "explain" && r.ask_kind ? [r.ask_kind] : [],
        customQuestion: r.custom_question ?? null,
        feedback: r.feedback ? [r.feedback] : [],
        contextId: r.context_id,
        textId: r.text_id,
        textTitle: r.text_title || (r.via === "extension" ? "网页摘录" : ""),
        sentence: r.ctx_sentence ?? null,
        createdAt: Number(r.created_at),
      };
      byKey.set(key, group);
      ordered.push(group);
    } else {
      existing.eventIds.push(r.id);
      if (kind === "lookup") {
        existing.kind = "lookup";
        existing.eventId = r.id;
        if (r.freq_rank !== null) existing.freqRank = r.freq_rank;
        if (r.repeat_count !== null) existing.repeatCount = r.repeat_count;
      } else {
        existing.hasExplain = true;
        if (r.ask_kind && !existing.asks.includes(r.ask_kind)) existing.asks.push(r.ask_kind);
        if (r.custom_question) existing.customQuestion = r.custom_question;
      }
      if (r.feedback && !existing.feedback.includes(r.feedback)) existing.feedback.push(r.feedback);
      if (!existing.sentence && r.ctx_sentence) existing.sentence = r.ctx_sentence;
      if (!existing.textTitle && r.text_title) existing.textTitle = r.text_title;
    }
  }

  return ordered.slice(0, limit);
}

/** 统计近 N 天内学生读/听过的独立材料篇数（用于判断是否满足自动毕业的活跃前提） */
export function countRecentActiveTexts(
  userId: string,
  days = 30,
  now: number = Date.now(),
): number {
  const cutoff = now - days * 24 * 3600 * 1000;
  const row = sqlite
    .prepare(
      `SELECT COUNT(DISTINCT text_id) AS n
         FROM explain_events
        WHERE user_id = ? AND text_id IS NOT NULL AND created_at >= ?`,
    )
    .get(userId, cutoff) as { n: number };
  return Number(row.n) || 0;
}

export type EventDiagnosisMark = {
  eventIds: readonly string[];
  diagnosisId: DiagnosisId | "none";
  by: "rule" | "ai";
};

/**
 * 原子落库一次归因整理结果：
 * 1. 回填 explain_events.diagnosis_id + diagnosis_by（避免下次重复归因）；
 * 2. Upsert L3 观察卡（严守安全闸门：不覆写 user_locked=1 卡片的 summary/status）；
 * 3. 写入 L4 新毕业里程碑；
 * 4. 增量写入/更新讲解偏好卡（上限 4 张活跃偏好卡，跳过 user_locked=1）。
 */
export function saveDiagnosisPatch(
  userId: string,
  input: {
    eventMarks: readonly EventDiagnosisMark[];
    upsertedCards: readonly TeacherNoteCard[];
    milestones: readonly MilestoneDraft[];
    pedagogyPatches?: readonly ParsedPedagogyPatch[];
    now?: number;
  },
): { markedEvents: number; savedCards: number; addedMilestones: number } {
  const now = input.now ?? Date.now();
  return sqlite.transaction(() => {
    let markedEvents = 0;
    const markStmt = sqlite.prepare(
      `UPDATE explain_events
          SET diagnosis_id = ?, diagnosis_by = ?
        WHERE id = ? AND user_id = ?`,
    );
    for (const m of input.eventMarks) {
      for (const eid of m.eventIds) {
        markedEvents += markStmt.run(m.diagnosisId, m.by, eid, userId).changes;
      }
    }

    const upsertStmt = sqlite.prepare(
      `INSERT INTO teacher_note_cards
         (id, user_id, category, diagnosis_id, channel, status, summary,
          evidence_count, distinct_texts, evidence_json, quiz_pass_streak,
          pinned, user_locked, last_hit_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status           = CASE WHEN teacher_note_cards.user_locked = 1 THEN teacher_note_cards.status ELSE excluded.status END,
         summary          = CASE WHEN teacher_note_cards.user_locked = 1 THEN teacher_note_cards.summary ELSE excluded.summary END,
         evidence_count   = excluded.evidence_count,
         distinct_texts   = excluded.distinct_texts,
         evidence_json    = excluded.evidence_json,
         quiz_pass_streak = excluded.quiz_pass_streak,
         last_hit_at      = excluded.last_hit_at,
         updated_at       = excluded.updated_at`,
    );

    let savedCards = 0;
    for (const c of input.upsertedCards) {
      upsertStmt.run(
        c.id,
        userId,
        c.category,
        c.diagnosisId,
        c.channel,
        c.status,
        c.summary.slice(0, 160),
        c.evidenceCount,
        c.distinctTexts,
        JSON.stringify(c.evidences),
        c.quizPassStreak,
        c.pinned ? 1 : 0,
        c.userLocked ? 1 : 0,
        c.lastHitAt,
        c.createdAt,
        c.updatedAt,
      );
      savedCards += 1;
    }

    // 处理讲解偏好卡增量（按 channel 去重；若该 channel 已有未锁定偏好卡则更新，否则新建，上限 4 张）
    const patches = input.pedagogyPatches ?? [];
    if (patches.length > 0) {
      const existingPed = listTeacherCards(userId, {
        statuses: ["confirmed"],
        category: "pedagogy",
      });
      for (const p of patches) {
        const sameText = existingPed.find((c) => c.summary === p.summary);
        if (sameText) continue;
        const unlockedSameChannel = existingPed.find(
          (c) => c.channel === p.channel && !c.userLocked,
        );
        if (unlockedSameChannel) {
          upsertStmt.run(
            unlockedSameChannel.id,
            userId,
            "pedagogy",
            null,
            p.channel,
            "confirmed",
            p.summary.slice(0, 160),
            unlockedSameChannel.evidenceCount + 1,
            unlockedSameChannel.distinctTexts,
            JSON.stringify(unlockedSameChannel.evidences),
            0,
            unlockedSameChannel.pinned ? 1 : 0,
            0,
            now,
            unlockedSameChannel.createdAt,
            now,
          );
          savedCards += 1;
        } else if (existingPed.length < 4) {
          const newId = randomUUID();
          upsertStmt.run(
            newId,
            userId,
            "pedagogy",
            null,
            p.channel,
            "confirmed",
            p.summary.slice(0, 160),
            3,
            1,
            "[]",
            0,
            0,
            0,
            now,
            now,
            now,
          );
          existingPed.push({
            id: newId,
            category: "pedagogy",
            diagnosisId: null,
            channel: p.channel,
            status: "confirmed",
            summary: p.summary.slice(0, 160),
            evidenceCount: 3,
            distinctTexts: 1,
            evidences: [],
            quizPassStreak: 0,
            pinned: false,
            userLocked: false,
            lastHitAt: now,
            createdAt: now,
            updatedAt: now,
          });
          savedCards += 1;
        }
      }
    }

    const msStmt = sqlite.prepare(
      `INSERT INTO teacher_milestones (id, user_id, kind, title, body, ref_id, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let addedMilestones = 0;
    for (const m of input.milestones) {
      msStmt.run(
        randomUUID(),
        userId,
        m.kind,
        m.title.slice(0, 120),
        m.body.slice(0, 600),
        m.refId,
        JSON.stringify({ diagnosisId: m.diagnosisId }),
        m.createdAt,
      );
      addedMilestones += 1;
    }

    return { markedEvents, savedCards, addedMilestones };
  })();
}

/** 清空 AI 记忆时同步清掉 AI 生成的未锁定观察卡（保留学生手改锁定卡）与自动毕业里程碑 */
export function clearTeacherNotebook(userId: string): void {
  sqlite.transaction(() => {
    sqlite
      .prepare("DELETE FROM teacher_note_cards WHERE user_id = ? AND user_locked = 0")
      .run(userId);
    sqlite
      .prepare("DELETE FROM teacher_milestones WHERE user_id = ? AND kind = 'mastered'")
      .run(userId);
  })();
}

export type MemoryRecallItem = {
  contextId: string;
  textId: string | null;
  textTitle: string;
  quote: string;
  sentence: string;
  createdAt: number;
  daysAgo: number;
};

/**
 * P62c：跨文章记忆唤醒——按 (user_id, lemma) 查找非当前文章的最近 1~2 条历史原句。
 * 同一篇文章内的重复点词不作为“跨文章唤醒”。
 */
export function memoryRecallFor(
  userId: string,
  lemma: string | null | undefined,
  excludeTextId?: string | null,
  limit = 2,
  now: number = Date.now(),
): MemoryRecallItem[] {
  const key = (lemma ?? "").trim().toLowerCase();
  if (!key) return [];
  const cap = Math.max(1, Math.min(5, limit));
  const rows = excludeTextId
    ? (sqlite
        .prepare(
          `SELECT c.id AS context_id, c.text_id, c.quote,
                  (c.prefix || c.quote || c.suffix) AS sentence, c.created_at,
                  t.title AS text_title
             FROM contexts c
             JOIN user_words w ON w.id = c.user_word_id AND w.user_id = ?
             LEFT JOIN texts t ON t.id = c.text_id AND t.user_id = w.user_id
            WHERE LOWER(w.lemma) = ?
              AND c.text_id != ?
            ORDER BY c.created_at DESC
            LIMIT ?`,
        )
        .all(userId, key, excludeTextId, cap) as {
        context_id: string;
        text_id: string | null;
        quote: string;
        sentence: string;
        created_at: number;
        text_title: string | null;
      }[])
    : (sqlite
        .prepare(
          `SELECT c.id AS context_id, c.text_id, c.quote,
                  (c.prefix || c.quote || c.suffix) AS sentence, c.created_at,
                  t.title AS text_title
             FROM contexts c
             JOIN user_words w ON w.id = c.user_word_id AND w.user_id = ?
             LEFT JOIN texts t ON t.id = c.text_id AND t.user_id = w.user_id
            WHERE LOWER(w.lemma) = ?
            ORDER BY c.created_at DESC
            LIMIT ?`,
        )
        .all(userId, key, cap) as {
        context_id: string;
        text_id: string | null;
        quote: string;
        sentence: string;
        created_at: number;
        text_title: string | null;
      }[]);

  const DAY_MS = 24 * 3600 * 1000;
  return rows.map((r) => ({
    contextId: r.context_id,
    textId: r.text_id,
    textTitle: r.text_title || "网页摘录",
    quote: r.quote,
    sentence: r.sentence,
    createdAt: Number(r.created_at),
    daysAgo: Math.max(0, Math.floor((now - Number(r.created_at)) / DAY_MS)),
  }));
}

/** P62d：学生手动新增一条偏好或观察卡（默认已确认且锁定，AI 不可覆写） */
export function createUserTeacherCard(
  userId: string,
  input: { summary: string; channel?: DiagnosisChannel; category?: CardCategory },
): TeacherNoteCard {
  const summary = input.summary.trim().slice(0, 160);
  if (!summary) throw new Error("卡片内容不能为空");
  const channel: DiagnosisChannel =
    input.channel === "listening" || input.channel === "reading" ? input.channel : "general";
  const category: CardCategory =
    input.category === "interest" || input.category === "diagnosis" ? input.category : "pedagogy";
  const now = Date.now();
  const id = randomUUID();
  sqlite
    .prepare(
      `INSERT INTO teacher_note_cards
         (id, user_id, category, diagnosis_id, channel, status, summary,
          evidence_count, distinct_texts, evidence_json, quiz_pass_streak,
          pinned, user_locked, last_hit_at, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, 'confirmed', ?, 1, 1, '[]', 0, 1, 1, ?, ?, ?)`,
    )
    .run(id, userId, category, channel, summary, now, now, now);
  return {
    id,
    category,
    diagnosisId: null,
    channel,
    status: "confirmed",
    summary,
    evidenceCount: 1,
    distinctTexts: 1,
    evidences: [],
    quizPassStreak: 0,
    pinned: true,
    userLocked: true,
    lastHitAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

/** P62d：学生在「老师档案本」里对单张观察卡做双向校准（置顶 / 编辑锁定 / 划掉 / 标为已掌握） */
export function updateTeacherCardByUser(
  userId: string,
  cardId: string,
  patch: {
    pinned?: boolean;
    summary?: string;
    userLocked?: boolean;
    status?: CardStatus;
  },
): TeacherNoteCard | null {
  const row = sqlite
    .prepare("SELECT * FROM teacher_note_cards WHERE id = ? AND user_id = ?")
    .get(cardId, userId) as RawCardRow | undefined;
  if (!row) return null;

  const cur = toCard(row);
  const now = Date.now();
  const nextSummary =
    typeof patch.summary === "string" && patch.summary.trim()
      ? patch.summary.trim().slice(0, 160)
      : cur.summary;
  const editedSummary = typeof patch.summary === "string" && patch.summary.trim() !== cur.summary;
  const nextLocked =
    typeof patch.userLocked === "boolean"
      ? patch.userLocked
      : editedSummary
        ? true
        : cur.userLocked;
  const nextPinned = typeof patch.pinned === "boolean" ? patch.pinned : cur.pinned;
  const nextStatus: CardStatus =
    patch.status === "observing" ||
    patch.status === "confirmed" ||
    patch.status === "mastered" ||
    patch.status === "dismissed"
      ? patch.status
      : cur.status;

  sqlite.transaction(() => {
    sqlite
      .prepare(
        `UPDATE teacher_note_cards
            SET summary = ?, pinned = ?, user_locked = ?, status = ?, updated_at = ?
          WHERE id = ? AND user_id = ?`,
      )
      .run(nextSummary, nextPinned ? 1 : 0, nextLocked ? 1 : 0, nextStatus, now, cardId, userId);

    // 手动从活跃态标为已掌握时，自动写一条 L4 成长里程碑
    if (cur.status !== "mastered" && nextStatus === "mastered") {
      addTeacherMilestone(userId, {
        kind: "mastered",
        title: `已掌握：${nextSummary.slice(0, 28)}`,
        body: `你在档案本中将这项观察标为已掌握（此前累计记录 ${cur.evidenceCount} 次）。`,
        refId: cardId,
        meta: { diagnosisId: cur.diagnosisId, by: "user" },
        createdAt: now,
      });
    }
  })();

  return {
    ...cur,
    summary: nextSummary,
    pinned: nextPinned,
    userLocked: nextLocked,
    status: nextStatus,
    updatedAt: now,
  };
}

/** P62d：收集某篇文章的查词与追问情况，供课后轻量点评使用 */
export function lessonReviewContextFor(
  userId: string,
  textId: string,
): {
  title: string;
  cefr: string | null;
  wordCount: number;
  lookups: string[];
  asks: string[];
} | null {
  const text = sqlite
    .prepare("SELECT title, cefr_level, word_count FROM texts WHERE id = ? AND user_id = ?")
    .get(textId, userId) as { title: string; cefr_level: string | null; word_count: number | null } | undefined;
  if (!text) return null;

  const events = sqlite
    .prepare(
      `SELECT kind, word, ask_kind, custom_question
         FROM explain_events
        WHERE user_id = ? AND text_id = ?
        ORDER BY created_at ASC LIMIT 80`,
    )
    .all(userId, textId) as {
    kind: string;
    word: string | null;
    ask_kind: string | null;
    custom_question: string | null;
  }[];

  const lookups: string[] = [];
  const asks: string[] = [];
  for (const e of events) {
    if (e.kind === "lookup" && e.word && !lookups.includes(e.word)) {
      lookups.push(e.word);
    }
    if (e.kind === "explain" && e.ask_kind && e.ask_kind !== "auto" && e.ask_kind !== "default") {
      const label = e.custom_question ? `${e.word ?? ""}（${e.custom_question.slice(0, 40)}）` : `${e.word ?? ""}[${e.ask_kind}]`;
      if (label.trim()) asks.push(label);
    }
  }
  return {
    title: text.title,
    cefr: text.cefr_level,
    wordCount: Number(text.word_count) || 0,
    lookups: lookups.slice(0, 20),
    asks: asks.slice(0, 10),
  };
}

/**
 * P66b：记录插件开启整页双语翻译的「中信号观测」（kind = 'page_translate'）。
 * 物理隔离：不进入 lookup/explain 统计，绝不污染阅读 P20 词汇量，仅用于观测舒适区上限与兴趣域名。
 */
export function logPageTranslateEvent(
  userId: string,
  input: { domain: string; title: string; cefr: string | null; now?: number },
): string {
  const id = randomUUID();
  const domain = input.domain.trim().toLowerCase().slice(0, 120);
  const title = input.title.trim().slice(0, 180);
  const now = input.now ?? Date.now();
  sqlite
    .prepare(
      `INSERT INTO explain_events
         (id, user_id, kind, via, word, text_cefr, custom_question, is_phrase, created_at)
       VALUES (?, ?, 'page_translate', 'extension', ?, ?, ?, 0, ?)`,
    )
    .run(id, userId, domain || "unknown", input.cefr, title || null, now);
  return id;
}

/** 汇总近 30 天插件整页双语翻译观测（用于老师档案本展示阅读舒适区与兴趣域名） */
export function translateComfortSummaryFor(
  userId: string,
  days = 30,
  now: number = Date.now(),
): { count: number; topDomains: string[]; topCefr: string | null } {
  const cutoff = now - days * 24 * 3600 * 1000;
  const rows = sqlite
    .prepare(
      `SELECT word AS domain, text_cefr AS cefr
         FROM explain_events
        WHERE user_id = ? AND kind = 'page_translate' AND created_at >= ?
        ORDER BY created_at DESC LIMIT 200`,
    )
    .all(userId, cutoff) as { domain: string | null; cefr: string | null }[];

  if (rows.length === 0) return { count: 0, topDomains: [], topCefr: null };

  const domainCounts = new Map<string, number>();
  const cefrCounts = new Map<string, number>();
  for (const r of rows) {
    if (r.domain) domainCounts.set(r.domain, (domainCounts.get(r.domain) ?? 0) + 1);
    if (r.cefr) cefrCounts.set(r.cefr, (cefrCounts.get(r.cefr) ?? 0) + 1);
  }
  const topDomains = Array.from(domainCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([d]) => d);
  const topCefr =
    Array.from(cefrCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  return { count: rows.length, topDomains, topCefr };
}
