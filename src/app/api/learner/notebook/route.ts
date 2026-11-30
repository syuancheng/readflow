/**
 * P62d：GET /api/learner/notebook —— 返回完整的五层「老师档案本」数据。
 */
import { currentUser } from "@/lib/auth";
import { getLearner, getProfileForPrompt } from "@/lib/learner-store";
import { getListeningStats, getReadingStats } from "@/lib/stats";
import { listTeacherCards, listTeacherMilestones, translateComfortSummaryFor } from "@/lib/teacher-notebook-store";
import { DIAGNOSIS_TAXONOMY } from "@/lib/learner/taxonomy";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await currentUser();
  if (!user) return Response.json({ error: "请先登录" }, { status: 401 });

  const row = getLearner(user.id);
  const profile = getProfileForPrompt(user.id);
  const cards = listTeacherCards(user.id);
  const milestones = listTeacherMilestones(user.id, { limit: 30 });
  const translateComfort = translateComfortSummaryFor(user.id, 30);
  const [readingStats, listeningStats] = await Promise.all([
    getReadingStats(user.id, 14, 18),
    getListeningStats(user.id, 14, 18),
  ]);

  const taxonomyLabels = Object.fromEntries(DIAGNOSIS_TAXONOMY.map((t) => [t.id, t.label]));

  return Response.json({
    level: profile.level,
    levelOverride: profile.levelOverride,
    survey: profile.survey,
    stats: profile.stats,
    rules: profile.rules,
    legacyNote: row.note,
    legacyNoteUpdatedAt: row.note_updated_at,
    readingSummary: {
      totalWords: readingStats.totalWords,
      completedTexts: readingStats.completedCount,
      streak: readingStats.streakDays,
    },
    translateComfort,
    listeningSummary: {
      totalMinutes: listeningStats.totalMinutes,
      weekMinutes: listeningStats.weekMinutes,
      logCount: listeningStats.logCount,
      streak: listeningStats.streakDays,
    },
    cards,
    milestones,
    taxonomyLabels,
  });
}
