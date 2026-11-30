import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import {
  applyDiagnosesToCards,
  mergeEvidences,
  type CardEvidence,
  type TeacherNoteCard,
} from "../../src/lib/learner/cards-state";
import { ensureTeacherNotebook } from "../../src/db/ensure-teacher-notebook";

const NOW = Date.UTC(2026, 10, 30, 3, 0, 0);
const DAY = 24 * 3600 * 1000;

const mkEv = (i: number, textId: string, at = NOW - i * 1000): CardEvidence => ({
  contextId: `ctx_${i}`,
  textId,
  textTitle: `Article ${textId}`,
  quote: `word_${i}`,
  sentence: `Sentence ${i}`,
  at,
});

test("cards-state: 新建 observing → 跨 2 篇且满 3 次升格 confirmed → 证据保留最近 3 条", () => {
  let seq = 0;
  const idFactory = () => `card_${++seq}`;

  // 同一篇文章命中 3 次：distinctTexts=1，仍保持 observing，防止单篇巧合
  const r1 = applyDiagnosesToCards({
    existingCards: [],
    hits: [
      { diagnosisId: "lex.polysemy", evidence: mkEv(1, "t1", NOW - 3000) },
      { diagnosisId: "lex.polysemy", evidence: mkEv(2, "t1", NOW - 2000) },
      { diagnosisId: "lex.polysemy", evidence: mkEv(3, "t1", NOW - 1000) },
    ],
    now: NOW,
    idFactory,
  });
  assert.equal(r1.upserted.length, 1);
  assert.equal(r1.upserted[0].status, "observing");
  assert.equal(r1.upserted[0].distinctTexts, 1);
  assert.equal(r1.upserted[0].evidenceCount, 3);

  // 第二篇文章再命中 1 次：跨 2 篇且总计 4 次 → 升格 confirmed，证据滚动保留最新 3 条
  const r2 = applyDiagnosesToCards({
    existingCards: r1.upserted,
    hits: [{ diagnosisId: "lex.polysemy", evidence: mkEv(4, "t2", NOW + 1000) }],
    now: NOW + 1000,
    idFactory,
  });
  assert.equal(r2.upserted.length, 1);
  assert.equal(r2.upserted[0].status, "confirmed");
  assert.equal(r2.upserted[0].distinctTexts, 2);
  assert.equal(r2.upserted[0].evidenceCount, 4);
  assert.equal(r2.upserted[0].evidences.length, 3);
  assert.equal(r2.upserted[0].evidences[0].contextId, "ctx_4");
});

test("cards-state: 一次批量跨 2 篇满 3 次可直接建为 confirmed；dismissed 不自动重建", () => {
  const dismissedCard: TeacherNoteCard = {
    id: "c_dis",
    category: "diagnosis",
    diagnosisId: "lex.vocab_gap",
    channel: "reading",
    status: "dismissed",
    summary: "已划掉",
    evidenceCount: 5,
    distinctTexts: 3,
    evidences: [],
    quizPassStreak: 0,
    pinned: false,
    userLocked: false,
    lastHitAt: NOW - 5 * DAY,
    createdAt: NOW - 10 * DAY,
    updatedAt: NOW - 5 * DAY,
  };

  const res = applyDiagnosesToCards({
    existingCards: [dismissedCard],
    hits: [
      { diagnosisId: "lex.vocab_gap", evidence: mkEv(1, "t1") },
      { diagnosisId: "syn.post_modifier", evidence: mkEv(2, "t1") },
      { diagnosisId: "syn.post_modifier", evidence: mkEv(3, "t2") },
      { diagnosisId: "syn.post_modifier", evidence: mkEv(4, "t2") },
    ],
    now: NOW,
    idFactory: () => "c_new",
  });

  assert.equal(res.upserted.length, 1);
  assert.equal(res.upserted[0].diagnosisId, "syn.post_modifier");
  assert.equal(res.upserted[0].status, "confirmed");
});

test("cards-state: userLocked 安全闸门保护 summary 与状态不被 AI 覆写或自动毕业", () => {
  const locked: TeacherNoteCard = {
    id: "c_lock",
    category: "diagnosis",
    diagnosisId: "syn.inversion_ellipsis",
    channel: "reading",
    status: "confirmed",
    summary: "学生自己改写的重点提醒",
    evidenceCount: 4,
    distinctTexts: 2,
    evidences: [mkEv(1, "t1", NOW - 40 * DAY)],
    quizPassStreak: 3,
    pinned: true,
    userLocked: true,
    lastHitAt: NOW - 40 * DAY,
    createdAt: NOW - 50 * DAY,
    updatedAt: NOW - 40 * DAY,
  };

  const r1 = applyDiagnosesToCards({
    existingCards: [locked],
    hits: [],
    now: NOW,
    recentActiveTexts: 5,
  });
  assert.equal(r1.upserted.length, 0);
  assert.equal(r1.milestones.length, 0);

  const r2 = applyDiagnosesToCards({
    existingCards: [locked],
    hits: [{ diagnosisId: "syn.inversion_ellipsis", evidence: mkEv(2, "t2", NOW) }],
    now: NOW,
  });
  assert.equal(r2.upserted[0].summary, "学生自己改写的重点提醒");
  assert.equal(r2.upserted[0].evidenceCount, 5);
});

test("cards-state: 30 天零触发或小测连对 ≥2 次自动毕业并生成 L4 里程碑", () => {
  const silentCard: TeacherNoteCard = {
    id: "c_silent",
    category: "diagnosis",
    diagnosisId: "syn.post_modifier",
    channel: "reading",
    status: "confirmed",
    summary: "后置修饰卡壳",
    evidenceCount: 6,
    distinctTexts: 4,
    evidences: [mkEv(1, "t1", NOW - 35 * DAY)],
    quizPassStreak: 0,
    pinned: false,
    userLocked: false,
    lastHitAt: NOW - 35 * DAY,
    createdAt: NOW - 60 * DAY,
    updatedAt: NOW - 35 * DAY,
  };
  const quizCard: TeacherNoteCard = {
    ...silentCard,
    id: "c_quiz",
    diagnosisId: "lex.polysemy",
    lastHitAt: NOW - 2 * DAY,
    quizPassStreak: 2,
  };

  const res = applyDiagnosesToCards({
    existingCards: [silentCard, quizCard],
    hits: [],
    now: NOW,
    recentActiveTexts: 4,
  });
  assert.equal(res.upserted.length, 2);
  assert.equal(res.upserted[0].status, "mastered");
  assert.equal(res.upserted[1].status, "mastered");
  assert.equal(res.milestones.length, 2);
  assert.ok(res.milestones[0].title.includes("已攻克"));
  assert.ok(res.milestones[1].body.includes("连续答对 2 次"));
});

test("mergeEvidences: 无 contextId 时按 textId+quote 去重", () => {
  const merged = mergeEvidences(
    [{ contextId: null, textId: "t1", textTitle: "A", quote: "Address", sentence: "s1", at: 100 }],
    [{ contextId: null, textId: "t1", textTitle: "A", quote: "address", sentence: "s1", at: 200 }],
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].at, 200);
});

test("ensureTeacherNotebook: 幂等建表与 explain_events 加列", () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE explain_events (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL);`);
  ensureTeacherNotebook(db);
  // 重复执行必须幂等不报错
  ensureTeacherNotebook(db);

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('teacher_note_cards','teacher_milestones')")
    .all() as { name: string }[];
  assert.equal(tables.length, 2);

  const cols = (db.prepare("PRAGMA table_info(explain_events)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes("custom_question"));
  assert.ok(cols.includes("diagnosis_id"));
  assert.ok(cols.includes("diagnosis_by"));
  assert.ok(cols.includes("audio_ts"));
  db.close();
});
