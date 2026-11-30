import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { sqlite } from "../../src/db/sqlite";
import type { TeacherNoteCard } from "../../src/lib/learner/cards-state";
import {
  buildNotebookPromptBlock,
  formatMemoryRecallLines,
} from "../../src/lib/learner/notebook-prompt";
import { memoryRecallFor } from "../../src/lib/teacher-notebook-store";

const NOW = Date.UTC(2026, 10, 30, 10, 0, 0);
const DAY = 24 * 3600 * 1000;

const mkCard = (over: Partial<TeacherNoteCard>): TeacherNoteCard => ({
  id: over.id ?? "c1",
  category: over.category ?? "diagnosis",
  diagnosisId: over.diagnosisId ?? "lex.polysemy",
  channel: over.channel ?? "reading",
  status: over.status ?? "confirmed",
  summary: over.summary ?? "默认观察",
  evidenceCount: over.evidenceCount ?? 4,
  distinctTexts: over.distinctTexts ?? 2,
  evidences: [],
  quizPassStreak: 0,
  pinned: over.pinned ?? false,
  userLocked: over.userLocked ?? false,
  lastHitAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
});

test("notebook-prompt: 无 confirmed 卡或全部跨通路时返回空串", () => {
  assert.equal(buildNotebookPromptBlock([], "reading"), "");
  assert.equal(buildNotebookPromptBlock([mkCard({ status: "observing" })], "reading"), "");
  assert.equal(
    buildNotebookPromptBlock([mkCard({ diagnosisId: "lis.connected_speech", channel: "listening" })], "reading"),
    "",
  );
});

test("notebook-prompt: 拼装 L1 活跃病灶手册 + 讲解偏好，并严格控长", () => {
  const block = buildNotebookPromptBlock(
    [
      mkCard({ id: "d1", diagnosisId: "lex.polysemy", channel: "reading", evidenceCount: 6 }),
      mkCard({ id: "d2", diagnosisId: "syn.post_modifier", channel: "reading", pinned: true, evidenceCount: 3 }),
      mkCard({ id: "p1", category: "pedagogy", diagnosisId: null, channel: "reading", summary: "先给大白话，少讲语法术语", userLocked: true }),
      mkCard({ id: "p2", category: "pedagogy", diagnosisId: null, channel: "general", summary: "多用编程类比", pinned: true }),
    ],
    "reading",
  );
  assert.ok(block.includes("老师档案本"));
  assert.ok(block.includes("后置长修饰"));
  assert.ok(block.includes("核心意象法"));
  assert.ok(block.includes("多用编程类比"));
  assert.ok(block.length <= 420);

  // 极小预算也能安全裁剪不超限
  const tight = buildNotebookPromptBlock(
    [
      mkCard({ id: "d1", diagnosisId: "lex.polysemy" }),
      mkCard({ id: "d2", diagnosisId: "syn.post_modifier" }),
      mkCard({ id: "p1", category: "pedagogy", diagnosisId: null, summary: "超长偏好".repeat(40) }),
    ],
    "reading",
    120,
  );
  assert.ok(tight.length <= 120);
});

test("formatMemoryRecallLines: 格式化跨文章历史原句并最多 2 条", () => {
  const lines = formatMemoryRecallLines([
    { textTitle: "Claude Docs", sentence: "We need to address the latency issue.", daysAgo: 0 },
    { textTitle: "", sentence: "He addressed the crowd.", daysAgo: 9 },
    { textTitle: "Third", sentence: "Ignored third", daysAgo: 12 },
  ]);
  assert.equal(lines.length, 2);
  assert.ok(lines[0].includes("今天"));
  assert.ok(lines[0].includes("《Claude Docs》"));
  assert.ok(lines[1].includes("9 天前"));
  assert.ok(lines[1].includes("另一篇文章"));
  assert.deepEqual(formatMemoryRecallLines([{ textTitle: "A", sentence: "   ", daysAgo: 1 }]), []);
});

test("memoryRecallFor: 跨文章按 lemma 精确唤醒，排除当前文章", () => {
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
  const uid = `u_recall_${randomUUID()}`;
  const wId = `w_${uid}`;
  const t1 = `t1_${uid}`;
  const t2 = `t2_${uid}`;
  sqlite.prepare("INSERT INTO texts (id, user_id, title) VALUES (?, ?, ?)").run(t1, uid, "Old Article");
  sqlite.prepare("INSERT INTO texts (id, user_id, title) VALUES (?, ?, ?)").run(t2, uid, "Current Article");
  sqlite.prepare("INSERT INTO user_words (id, user_id, lemma) VALUES (?, ?, ?)").run(wId, uid, "address");
  sqlite
    .prepare("INSERT INTO contexts (id, user_word_id, text_id, quote, prefix, suffix, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(`c1_${uid}`, wId, t1, "addressed", "They ", " the bug quickly.", NOW - 5 * DAY);
  sqlite
    .prepare("INSERT INTO contexts (id, user_word_id, text_id, quote, prefix, suffix, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(`c2_${uid}`, wId, t2, "address", "We ", " it today.", NOW);

  const recalls = memoryRecallFor(uid, "Address", t2, 2, NOW);
  assert.equal(recalls.length, 1);
  assert.equal(recalls[0].textTitle, "Old Article");
  assert.equal(recalls[0].sentence, "They addressed the bug quickly.");
  assert.equal(recalls[0].daysAgo, 5);

  // 不传 excludeTextId 时返回全部 2 条（按新到旧）
  const all = memoryRecallFor(uid, "address", null, 2, NOW);
  assert.equal(all.length, 2);
  assert.equal(memoryRecallFor(uid, "", t2, 2, NOW).length, 0);
});
