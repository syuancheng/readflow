import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { sqlite } from "../../src/db/sqlite";
import { applyDiagnosesToCards } from "../../src/lib/learner/cards-state";
import { preClassifyEvent } from "../../src/lib/learner/diagnose";
import {
  addTeacherMilestone,
  clearTeacherNotebook,
  countRecentActiveTexts,
  createUserTeacherCard,
  listTeacherCards,
  listTeacherMilestones,
  loadUndiagnosedEventGroups,
  logPageTranslateEvent,
  saveDiagnosisPatch,
  translateComfortSummaryFor,
  updateTeacherCardByUser,
} from "../../src/lib/teacher-notebook-store";

const NOW = Date.UTC(2026, 10, 30, 4, 0, 0);
const DAY = 24 * 3600 * 1000;

function ensureMinimalTables() {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS texts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS user_words (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, lemma TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS contexts (
      id TEXT PRIMARY KEY,
      user_word_id TEXT NOT NULL,
      text_id TEXT NOT NULL,
      paragraph_id TEXT NOT NULL DEFAULT 'p1',
      start INTEGER NOT NULL DEFAULT 0,
      end INTEGER NOT NULL DEFAULT 5,
      quote TEXT NOT NULL,
      prefix TEXT NOT NULL DEFAULT '',
      suffix TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0
    );
  `);
}

test("teacher-notebook-store: context_id 捆绑加载 → 规则预筛 + 状态机 → 原子 Patch 落库与幂等", () => {
  ensureMinimalTables();
  const uid = `u_p62b_${randomUUID()}`;
  const t1 = `t1_${uid}`;
  const t2 = `t2_${uid}`;
  const w1 = `w1_${uid}`;
  const ctx1 = `ctx1_${uid}`;
  const ctx2 = `ctx2_${uid}`;
  const ctx3 = `ctx3_${uid}`;

  sqlite.prepare("INSERT INTO texts (id, user_id, title) VALUES (?, ?, ?)").run(t1, uid, "Claude Docs");
  sqlite.prepare("INSERT INTO texts (id, user_id, title) VALUES (?, ?, ?)").run(t2, uid, "System Notes");
  sqlite.prepare("INSERT INTO user_words (id, user_id, lemma) VALUES (?, ?, ?)").run(w1, uid, "address");
  sqlite
    .prepare("INSERT INTO contexts (id, user_word_id, text_id, quote, prefix, suffix, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(ctx1, w1, t1, "address", "We need to ", " the latency issue.", NOW - 5000);
  sqlite
    .prepare("INSERT INTO contexts (id, user_word_id, text_id, quote, prefix, suffix, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(ctx2, w1, t2, "harbored", "He ", " doubts about the schedule.", NOW - 2000);
  sqlite
    .prepare("INSERT INTO contexts (id, user_word_id, text_id, quote, prefix, suffix, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(ctx3, w1, t2, "scrutinize", "Engineers must ", " every release.", NOW - 1000);

  const insEv = sqlite.prepare(
    `INSERT INTO explain_events
      (id, user_id, kind, ask_kind, via, word, lemma, freq_rank, is_phrase, repeat_count,
       text_id, context_id, feedback, custom_question, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // 同一个 context_id 下：1 条查词 + 2 条讲解/追问，应捆成 1 组
  const e1Lookup = `e1_l_${uid}`;
  const e1Exp1 = `e1_e1_${uid}`;
  const e1Exp2 = `e1_e2_${uid}`;
  insEv.run(e1Lookup, uid, "lookup", null, "extension", "address", "address", 680, 0, 1, t1, ctx1, null, null, NOW - 5000);
  insEv.run(e1Exp1, uid, "explain", "auto", "extension", "address", "address", null, 0, 1, t1, ctx1, "right", null, NOW - 4000);
  insEv.run(e1Exp2, uid, "explain", "custom", "extension", "address", "address", null, 0, 1, t1, ctx1, "deep", "address 和 solve 区别？", NOW - 3000);

  // 第 2 篇文章里的熟词查义
  const e2Lookup = `e2_l_${uid}`;
  insEv.run(e2Lookup, uid, "lookup", null, "reader", "harbor", "harbor", 1200, 0, 1, t2, ctx2, null, null, NOW - 2000);

  // 重复查 3 次的顽固词：应被规则引擎直接预筛为 lex.stubborn
  const e3Lookup = `e3_l_${uid}`;
  insEv.run(e3Lookup, uid, "lookup", null, "reader", "scrutinize", "scrutinize", 8900, 0, 3, t2, ctx3, null, null, NOW - 1000);

  const groups = loadUndiagnosedEventGroups(uid, { since: 0, limit: 20 });
  assert.equal(groups.length, 3);
  const g1 = groups.find((g) => g.contextId === ctx1)!;
  assert.equal(g1.eventIds.length, 3);
  assert.equal(g1.customQuestion, "address 和 solve 区别？");
  assert.deepEqual(g1.feedback.sort(), ["deep", "right"]);
  assert.equal(g1.textTitle, "Claude Docs");

  // 跑规则预筛 + 模拟 AI 归因
  const g3 = groups.find((g) => g.contextId === ctx3)!;
  const pre3 = preClassifyEvent(
    {
      kind: g3.kind,
      via: g3.via,
      freqRank: g3.freqRank,
      isPhrase: g3.isPhrase,
      repeatCount: g3.repeatCount,
      hasExplain: g3.hasExplain,
    },
    5000,
  );
  assert.equal(pre3.diagnosisId, "lex.stubborn");
  assert.equal(pre3.needsAi, false);

  const transition = applyDiagnosesToCards({
    existingCards: [],
    hits: [
      {
        diagnosisId: "lex.stubborn",
        evidence: { contextId: g3.contextId, textId: g3.textId, textTitle: g3.textTitle, quote: g3.word, sentence: g3.sentence || "", at: g3.createdAt },
      },
      {
        diagnosisId: "lex.polysemy",
        evidence: { contextId: g1.contextId, textId: g1.textId, textTitle: g1.textTitle, quote: g1.word, sentence: g1.sentence || "", at: g1.createdAt },
      },
      {
        diagnosisId: "lex.polysemy",
        evidence: { contextId: ctx2, textId: t2, textTitle: "System Notes", quote: "harbor", sentence: "He harbored doubts", at: NOW - 2000 },
      },
      {
        diagnosisId: "lex.polysemy",
        evidence: { contextId: null, textId: t2, textTitle: "System Notes", quote: "run", sentence: "run a business", at: NOW - 1500 },
      },
    ],
    now: NOW,
  });

  const saved = saveDiagnosisPatch(uid, {
    eventMarks: [
      { eventIds: g1.eventIds, diagnosisId: "lex.polysemy", by: "ai" },
      { eventIds: [e2Lookup], diagnosisId: "lex.polysemy", by: "ai" },
      { eventIds: g3.eventIds, diagnosisId: "lex.stubborn", by: "rule" },
    ],
    upsertedCards: transition.upserted,
    milestones: transition.milestones,
    pedagogyPatches: [{ summary: "先给一句大白话，少讲语法术语", channel: "reading" }],
    now: NOW,
  });

  assert.equal(saved.markedEvents, 5);
  assert.equal(saved.savedCards, 3); // 2 张病灶卡 + 1 张偏好卡

  // 已归因事件不再被重复捞出
  assert.equal(loadUndiagnosedEventGroups(uid, { since: 0 }).length, 0);
  assert.equal(countRecentActiveTexts(uid, 30, NOW), 2);

  const cards = listTeacherCards(uid);
  const poly = cards.find((c) => c.diagnosisId === "lex.polysemy")!;
  assert.equal(poly.status, "confirmed");
  assert.equal(poly.distinctTexts, 2);
  const ped = cards.find((c) => c.category === "pedagogy")!;
  assert.equal(ped.summary, "先给一句大白话，少讲语法术语");

  // 锁定偏好卡后，AI Patch 绝不可覆写它，清空 AI 记忆也保留它
  sqlite.prepare("UPDATE teacher_note_cards SET user_locked = 1 WHERE id = ?").run(ped.id);
  saveDiagnosisPatch(uid, {
    eventMarks: [],
    upsertedCards: [{ ...ped, summary: "试图覆盖锁定卡" }],
    milestones: [],
    now: NOW + 1000,
  });
  const afterLock = listTeacherCards(uid, { category: "pedagogy" });
  assert.equal(afterLock[0].summary, "先给一句大白话，少讲语法术语");

  // 写入一条课后简评 + 一条毕业里程碑；清空 AI 记忆只删 mastered 里程碑和未锁定卡
  addTeacherMilestone(uid, { kind: "lesson_review", title: "课后点评", body: "读得很顺", refId: t1, createdAt: NOW });
  addTeacherMilestone(uid, { kind: "mastered", title: "已攻克：倒装句", body: "30天零触发", createdAt: NOW - DAY });
  clearTeacherNotebook(uid);

  const leftCards = listTeacherCards(uid);
  assert.equal(leftCards.length, 1);
  assert.equal(leftCards[0].id, ped.id);
  const leftMs = listTeacherMilestones(uid);
  assert.equal(leftMs.length, 1);
  assert.equal(leftMs[0].kind, "lesson_review");

  // P62d：学生手动建卡 + 微调锁定 + 标为已掌握自动产出 L4 里程碑
  const manual = createUserTeacherCard(uid, { summary: "多举后端架构类比", channel: "reading" });
  assert.equal(manual.pinned, true);
  assert.equal(manual.userLocked, true);
  const edited = updateTeacherCardByUser(uid, manual.id, { summary: "多举分布式系统类比", pinned: false });
  assert.equal(edited?.summary, "多举分布式系统类比");
  assert.equal(edited?.pinned, false);
  const mastered = updateTeacherCardByUser(uid, manual.id, { status: "mastered" });
  assert.equal(mastered?.status, "mastered");
  const msAfter = listTeacherMilestones(uid, { kind: "mastered" });
  assert.equal(msAfter.length, 1);
  assert.ok(msAfter[0].title.includes("已掌握"));

  // P66b：插件双语翻译中信号观测，物理隔离不进未归因查词队列
  logPageTranslateEvent(uid, { domain: "arxiv.org", title: "Paper 1", cefr: "C2", now: NOW });
  logPageTranslateEvent(uid, { domain: "arxiv.org", title: "Paper 2", cefr: "C2", now: NOW });
  logPageTranslateEvent(uid, { domain: "docs.anthropic.com", title: "Claude", cefr: "B2", now: NOW });
  assert.equal(loadUndiagnosedEventGroups(uid, { since: 0 }).length, 0);
  const comfort = translateComfortSummaryFor(uid, 30, NOW);
  assert.equal(comfort.count, 3);
  assert.equal(comfort.topCefr, "C2");
  assert.equal(comfort.topDomains[0], "arxiv.org");
});
