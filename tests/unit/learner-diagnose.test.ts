import assert from "node:assert/strict";
import test from "node:test";
import {
  DIAGNOSIS_IDS,
  DIAGNOSIS_TAXONOMY,
  formatTaxonomyForPrompt,
  isDiagnosisId,
  taxonomyEntry,
} from "../../src/lib/learner/taxonomy";
import { PLAYBOOK_V1, playbookFor, selectPlaybookHints } from "../../src/lib/learner/playbook";
import {
  buildBatchDiagnosePrompt,
  parseBatchDiagnoseResponse,
  preClassifyEvent,
} from "../../src/lib/learner/diagnose";

test("taxonomy: 10 个标准病灶 ID 与手册 1:1 对齐", () => {
  assert.equal(DIAGNOSIS_IDS.length, 10);
  assert.equal(DIAGNOSIS_TAXONOMY.length, 10);
  for (const id of DIAGNOSIS_IDS) {
    assert.equal(isDiagnosisId(id), true);
    assert.equal(taxonomyEntry(id).id, id);
    assert.equal(playbookFor(id).diagnosisId, id);
    assert.ok(PLAYBOOK_V1[id].teachRule.length > 5);
    assert.ok(PLAYBOOK_V1[id].avoidRule.length > 5);
    assert.ok(PLAYBOOK_V1[id].quizHint.length > 5);
  }
  assert.equal(isDiagnosisId("unknown.id"), false);
  assert.equal(isDiagnosisId(null), false);
  const promptText = formatTaxonomyForPrompt();
  assert.ok(promptText.includes("lex.polysemy"));
  assert.ok(promptText.includes("lis.connected_speech"));
});

test("playbook: 按场景、置顶与证据次数挑选最多 3 条策略并去重", () => {
  assert.deepEqual(selectPlaybookHints([], "reading"), []);
  assert.deepEqual(
    selectPlaybookHints(
      [{ diagnosisId: "lex.polysemy", channel: "reading", pinned: false, evidenceCount: 5 }],
      "reading",
      0,
    ),
    [],
  );

  const picked = selectPlaybookHints(
    [
      { diagnosisId: "lis.connected_speech", channel: "listening", pinned: true, evidenceCount: 9 },
      { diagnosisId: "lex.vocab_gap", channel: "reading", pinned: false, evidenceCount: 4 },
      { diagnosisId: "lex.polysemy", channel: "reading", pinned: false, evidenceCount: 7 },
      { diagnosisId: "lex.polysemy", channel: "reading", pinned: false, evidenceCount: 3 },
      { diagnosisId: "lex.stubborn", channel: "general", pinned: true, evidenceCount: 3 },
      { diagnosisId: "syn.post_modifier", channel: "reading", pinned: false, evidenceCount: 6 },
    ],
    "reading",
    3,
  );
  // 听力专属卡在 reading 场景应被过滤；置顶 general 卡优先，其次同通路按证据次数降序
  assert.deepEqual(
    picked.map((p) => p.diagnosisId),
    ["lex.stubborn", "lex.polysemy", "syn.post_modifier"],
  );

  const listeningPicked = selectPlaybookHints(
    [
      { diagnosisId: "lex.polysemy", channel: "reading", pinned: true, evidenceCount: 10 },
      { diagnosisId: "lex.stubborn", channel: "general", pinned: false, evidenceCount: 8 },
      { diagnosisId: "lis.connected_speech", channel: "listening", pinned: false, evidenceCount: 4 },
    ],
    "listening",
    3,
  );
  assert.deepEqual(
    listeningPicked.map((p) => p.diagnosisId),
    ["lis.connected_speech", "lex.stubborn"],
  );
});

test("diagnose preClassifyEvent: 规则零成本预筛四条路径", () => {
  // 1. 重复 ≥3 次直接归 lex.stubborn，免 AI
  assert.deepEqual(
    preClassifyEvent(
      { kind: "lookup", via: "reader", freqRank: 8000, isPhrase: false, repeatCount: 3, hasExplain: false },
      5000,
    ),
    { diagnosisId: "lex.stubborn", by: "rule", needsAi: false },
  );

  // 2. 听力通路且词频显著低于阅读 P20 → 预标眼熟耳生候选，仍交 AI 复核
  assert.deepEqual(
    preClassifyEvent(
      { kind: "lookup", via: "listening", freqRank: 500, isPhrase: false, repeatCount: 1, hasExplain: false },
      5000,
    ),
    { diagnosisId: "lis.connected_speech", by: "rule", needsAi: true },
  );
  // 听力通路高词频生词 → 不预标，交 AI
  assert.deepEqual(
    preClassifyEvent(
      { kind: "lookup", via: "listening", freqRank: 9000, isPhrase: false, repeatCount: 1, hasExplain: false },
      5000,
    ),
    { diagnosisId: null, by: null, needsAi: true },
  );

  // 3. 阅读纯超纲生词（无追问、非短语）→ 直接归 lex.vocab_gap，免 AI
  assert.deepEqual(
    preClassifyEvent(
      { kind: "lookup", via: "reader", freqRank: 12000, isPhrase: false, repeatCount: 1, hasExplain: false },
      5000,
    ),
    { diagnosisId: "lex.vocab_gap", by: "rule", needsAi: false },
  );

  // 4. 高频熟词或带追问或短语 → 交 AI 做语义归因
  assert.deepEqual(
    preClassifyEvent(
      { kind: "lookup", via: "extension", freqRank: 680, isPhrase: false, repeatCount: 1, hasExplain: true },
      5000,
    ),
    { diagnosisId: null, by: null, needsAi: true },
  );
  assert.deepEqual(
    preClassifyEvent(
      { kind: "lookup", via: "reader", freqRank: 12000, isPhrase: true, repeatCount: 1, hasExplain: false },
      5000,
    ),
    { diagnosisId: null, by: null, needsAi: true },
  );
});

test("diagnose buildBatchDiagnosePrompt & parseBatchDiagnoseResponse", () => {
  const prompt = buildBatchDiagnosePrompt({
    readingP20: 4800,
    existingCards: [
      {
        id: "c1",
        category: "diagnosis",
        diagnosisId: "lex.polysemy",
        status: "confirmed",
        summary: "常见词引申义易锁死",
        userLocked: true,
      },
    ],
    items: [
      {
        eventId: "e1",
        via: "extension",
        word: "address",
        sentence: "We need to address the latency issue.",
        freqRank: 680,
        asks: ["custom"],
        customQuestion: "这里 address 是解决的意思吗？",
        feedback: ["right"],
        candidateId: null,
      },
      {
        eventId: "e2",
        via: "listening",
        word: "probably",
        sentence: null,
        freqRank: 210,
        asks: [],
        customQuestion: null,
        feedback: [],
        candidateId: "lis.connected_speech",
      },
    ],
  });
  assert.ok(prompt.system.includes("封闭病灶字典"));
  assert.ok(prompt.user.includes("约 4800 词"));
  assert.ok(prompt.user.includes("userLocked"));
  assert.ok(prompt.user.includes("学生追问：这里 address 是解决的意思吗？"));
  assert.ok(prompt.user.includes("ruleCandidate=lis.connected_speech"));

  const emptyPrompt = buildBatchDiagnosePrompt({ readingP20: null, existingCards: [], items: [] });
  assert.ok(emptyPrompt.user.includes("样本不足"));

  // 带 markdown 围栏 + 包含非法 ID 应被过滤
  const parsed = parseBatchDiagnoseResponse(`\`\`\`json
  {
    "diagnoses": [
      {"eventId":"e1","diagnosisId":"lex.polysemy","confidence":"high","reason":"熟词引申义"},
      {"eventId":"e2","diagnosisId":"none","confidence":"bad_conf","reason":"偶发"},
      {"eventId":"e3","diagnosisId":"invented.tag","confidence":"high","reason":"非法标签应丢弃"},
      {"eventId":"","diagnosisId":"lex.polysemy"},
      null
    ],
    "pedagogyPatches": [
      {"summary":"喜欢先给一句大白话","channel":"reading"},
      {"summary":"未知通路回退为general","channel":"other"},
      {"summary":"   "}
    ]
  }
  \`\`\``);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.diagnoses.length, 2);
    assert.equal(parsed.diagnoses[0].diagnosisId, "lex.polysemy");
    assert.equal(parsed.diagnoses[1].diagnosisId, "none");
    assert.equal(parsed.diagnoses[1].confidence, "medium");
    assert.equal(parsed.pedagogyPatches.length, 2);
    assert.equal(parsed.pedagogyPatches[1].channel, "general");
  }

  assert.equal(parseBatchDiagnoseResponse("no json here").ok, false);
  assert.equal(parseBatchDiagnoseResponse("{broken json}").ok, false);
});
