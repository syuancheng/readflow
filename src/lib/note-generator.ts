/**
 * 老师笔记（AI 记忆）的生成（P32 F3，P34 改为每晚整理）。
 *
 * 硬约束：
 * - 由每晚整理（lib/nightly-note.ts）调用，绝不在用户请求里 await。
 * - 同一个用户在同一进程里同时最多只跑一个（模块级 Set）。
 * - 用站点配置的模型：allSettings() 不带 userId，只读站级行，不会碰用户自己的 Key。
 * - 不调用 consumeAiQuota：更新笔记不占用户每天免费的 AI 次数。
 * - 站点没配模型时直接返回，不生成、也不写错误。
 * - 校验失败 / 出错只记日志和 note_last_error。
 * - 失败冷却：失败后至少 1 小时不再尝试、每个用户每天最多尝试 3 次（learner/note-throttle.ts）。
 */
import { allSettings } from "./settings-store";
import { resolveProvider } from "./config";
import { completeChat } from "./providers";
import { waitForForegroundIdle } from "./ai-priority";
import {
  answeredFeedbackFor,
  getLearner,
  getProfileForPrompt,
  notePromptInputFor,
  recordNoteError,
  saveNote,
} from "./learner-store";
import { validateNote } from "./learner/note";
import { buildNightlyNotePrompt } from "./learner/nightly";
import { noteBlockReason, settleNoteAttempt, type NoteAttemptState } from "./learner/note-throttle";
import {
  BATCH_DIAGNOSE_MAX_ITEMS,
  buildBatchDiagnosePrompt,
  parseBatchDiagnoseResponse,
  preClassifyEvent,
  type BatchDiagnoseItem,
  type ParsedPedagogyPatch,
} from "./learner/diagnose";
import { applyDiagnosesToCards, type DiagnosisHit } from "./learner/cards-state";
import {
  countRecentActiveTexts,
  listTeacherCards,
  loadUndiagnosedEventGroups,
  saveDiagnosisPatch,
  type EventDiagnosisMark,
} from "./teacher-notebook-store";

/** 同一时刻每个用户只允许一个生成任务 */
const running = new Set<string>();

/**
 * 每个用户的尝试状态（当日次数 + 最近失败时间）。
 * 只活在进程内存里：服务重启后清空，用户最多再得到 3 次尝试；这是可接受的取舍，
 * 因为它是防「同一个进程内反复打模型」的保险丝，权威的成功节奏仍是落库的游标与时间。
 */
const attempts = new Map<string, NoteAttemptState>();

/** 供单测/诊断读取当前并发数，不参与业务判断 */
export function runningNoteJobs(): number {
  return running.size;
}

export type NoteRunResult = "ok" | "skipped" | "failed";

/**
 * 立即为一个用户整理一次老师笔记（每晚整理逐个用户调用，按顺序 await）。
 * 任何失败都被吞在这里并记 note_last_error，不会抛出。
 */
export async function generateNoteNow(userId: string): Promise<NoteRunResult> {
  if (running.has(userId)) return "skipped";
  running.add(userId);
  try {
    return await generateNote(userId);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "老师笔记生成失败";
    console.error("[learner] 老师笔记生成失败:", reason);
    try {
      recordNoteError(userId, reason);
    } catch {
      /* 连错误都记不下时也不抛 */
    }
    return "failed";
  } finally {
    running.delete(userId);
  }
}

async function generateNote(userId: string): Promise<NoteRunResult> {
  // 站点没配模型：直接返回，不生成。GET /api/learner 会返回 no_model 说明原因。
  const provider = resolveProvider(allSettings(), process.env);
  if (!provider) return "skipped";

  // 失败冷却 / 每日上限：只挡「准备调用模型」这一步。
  if (noteBlockReason(attempts.get(userId) ?? null, Date.now())) return "skipped";

  let succeeded = false;
  try {
    const prompt = buildNightlyNotePrompt({ ...notePromptInputFor(userId), answered: answeredFeedbackFor(userId) });
    // 后台补跑时若用户正在看讲解 / 小结，先让路（ai-priority.ts）
    await waitForForegroundIdle();
    const raw = await completeChat(
      provider,
      [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
      { temperature: 0.3, maxTokens: 400 },
    );

    const v = validateNote(raw);
    if (!v.ok) {
      console.error("[learner] 老师笔记校验失败:", v.reason);
      recordNoteError(userId, v.reason);
      return "failed";
    }
    saveNote(userId, v.note, "nightly");
    // P62b：顺带执行一次结构化归因与 L3/L4 增量 Patch（独立容错，不拖垮旧笔记）
    try {
      await organizeTeacherNotebookNow(userId, { bypassThrottle: true });
    } catch (err) {
      console.error("[learner] P62b 结构化档案整理失败:", err);
    }
    succeeded = true;
    return "ok";
  } finally {
    // 成功、校验失败、模型抛错 / 60 秒超时，都算一次尝试；失败写入 1 小时冷却起点。
    const state = attempts.get(userId) ?? null;
    attempts.set(userId, settleNoteAttempt(state, { success: succeeded, now: Date.now() }));
  }
}

export type OrganizeNotebookResult = {
  ok: boolean;
  ruleMatched: number;
  aiDiagnosed: number;
  savedCards: number;
  addedMilestones: number;
  markedEvents: number;
  skippedReason?: string;
};

/** 同一时刻每个用户只允许一个档案本整理任务 */
const organizing = new Set<string>();

/**
 * P62b：执行一次「规则预筛 → 受控 JSON 批量 AI 归因 → 状态机增量 Patch」完整整理。
 * - 即使没有配置站级模型，也会先完成零成本的规则预筛与状态机毕业检查；
 * - 有站级模型时，对剩余高价值碎片做一次批量受控 JSON 归因。
 */
export async function organizeTeacherNotebookNow(
  userId: string,
  opts?: { bypassThrottle?: boolean; now?: number },
): Promise<OrganizeNotebookResult> {
  if (organizing.has(userId)) {
    return {
      ok: false,
      ruleMatched: 0,
      aiDiagnosed: 0,
      savedCards: 0,
      addedMilestones: 0,
      markedEvents: 0,
      skippedReason: "整理任务正在进行中",
    };
  }
  organizing.add(userId);
  const now = opts?.now ?? Date.now();
  try {
    const learner = getLearner(userId);
    const profile = getProfileForPrompt(userId);
    const readingP20 = profile.stats?.vocab ?? profile.level?.vocab ?? null;
    const groups = loadUndiagnosedEventGroups(userId, { since: learner.memory_reset_at, limit: 60 });
    const existingCards = listTeacherCards(userId);

    const hits: DiagnosisHit[] = [];
    const eventMarks: EventDiagnosisMark[] = [];
    const aiQueue: { group: (typeof groups)[number]; item: BatchDiagnoseItem }[] = [];
    let ruleMatched = 0;

    for (const g of groups) {
      const pre = preClassifyEvent(
        {
          kind: g.kind,
          via: g.via,
          freqRank: g.freqRank,
          isPhrase: g.isPhrase,
          repeatCount: g.repeatCount,
          hasExplain: g.hasExplain,
        },
        readingP20,
      );
      if (!pre.needsAi && pre.diagnosisId) {
        ruleMatched += 1;
        eventMarks.push({ eventIds: g.eventIds, diagnosisId: pre.diagnosisId, by: "rule" });
        hits.push({
          diagnosisId: pre.diagnosisId,
          evidence: {
            contextId: g.contextId,
            textId: g.textId,
            textTitle: g.textTitle,
            quote: g.word,
            sentence: g.sentence || g.word,
            at: g.createdAt,
          },
        });
      } else if (aiQueue.length < BATCH_DIAGNOSE_MAX_ITEMS) {
        aiQueue.push({
          group: g,
          item: {
            eventId: g.eventId,
            via: g.via,
            word: g.word,
            sentence: g.sentence,
            freqRank: g.freqRank,
            asks: g.asks,
            customQuestion: g.customQuestion,
            feedback: g.feedback,
            candidateId: pre.diagnosisId,
          },
        });
      }
    }

    let aiDiagnosed = 0;
    let pedagogyPatches: ParsedPedagogyPatch[] = [];
    const provider = resolveProvider(allSettings(), process.env);

    if (aiQueue.length > 0 && provider) {
      const blocked = !opts?.bypassThrottle && Boolean(noteBlockReason(attempts.get(userId) ?? null, now));
      if (!blocked) {
        const prompt = buildBatchDiagnosePrompt({
          readingP20,
          items: aiQueue.map((q) => q.item),
          existingCards: existingCards.map((c) => ({
            id: c.id,
            category: c.category,
            diagnosisId: c.diagnosisId,
            status: c.status,
            summary: c.summary,
            userLocked: c.userLocked,
          })),
        });
        await waitForForegroundIdle();
        const raw = await completeChat(
          provider,
          [
            { role: "system", content: prompt.system },
            { role: "user", content: prompt.user },
          ],
          { temperature: 0.2, maxTokens: 900 },
        );
        const parsed = parseBatchDiagnoseResponse(raw);
        if (parsed.ok) {
          pedagogyPatches = parsed.pedagogyPatches;
          const byEventId = new Map(aiQueue.map((q) => [q.group.eventId, q.group]));
          for (const d of parsed.diagnoses) {
            const g = byEventId.get(d.eventId);
            if (!g) continue;
            eventMarks.push({ eventIds: g.eventIds, diagnosisId: d.diagnosisId, by: "ai" });
            if (d.diagnosisId !== "none") {
              aiDiagnosed += 1;
              hits.push({
                diagnosisId: d.diagnosisId,
                summaryHint: d.reason || undefined,
                evidence: {
                  contextId: g.contextId,
                  textId: g.textId,
                  textTitle: g.textTitle,
                  quote: g.word,
                  sentence: g.sentence || g.word,
                  at: g.createdAt,
                },
              });
            }
          }
        }
      }
    }

    const recentActiveTexts = countRecentActiveTexts(userId, 30, now);
    const transition = applyDiagnosesToCards({
      existingCards,
      hits,
      now,
      recentActiveTexts,
    });

    const saved = saveDiagnosisPatch(userId, {
      eventMarks,
      upsertedCards: transition.upserted,
      milestones: transition.milestones,
      pedagogyPatches,
      now,
    });

    return {
      ok: true,
      ruleMatched,
      aiDiagnosed,
      savedCards: saved.savedCards,
      addedMilestones: saved.addedMilestones,
      markedEvents: saved.markedEvents,
    };
  } finally {
    organizing.delete(userId);
  }
}
