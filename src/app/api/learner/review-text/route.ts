/**
 * P62d：POST /api/learner/review-text —— 课后轻量点评。
 * 用户在阅读器点击「请老师点评本篇」时按需生成 3 句话简评，并归档至 L4 teacher_milestones。
 */
import { currentUser } from "@/lib/auth";
import { allSettings } from "@/lib/settings-store";
import { resolveProvider } from "@/lib/config";
import { completeChat } from "@/lib/providers";
import { getProfileForPrompt } from "@/lib/learner-store";
import { addTeacherMilestone, lessonReviewContextFor } from "@/lib/teacher-notebook-store";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "请先登录" }, { status: 401 });

  let body: { textId?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "请求格式错误" }, { status: 400 });
  }
  const textId = typeof body.textId === "string" ? body.textId.trim() : "";
  if (!textId) return Response.json({ error: "缺少 textId" }, { status: 400 });

  const ctx = lessonReviewContextFor(user.id, textId);
  if (!ctx) return Response.json({ error: "文章不存在" }, { status: 404 });

  const profile = getProfileForPrompt(user.id);
  const provider = resolveProvider(allSettings(user.id), process.env) ?? resolveProvider(allSettings(), process.env);

  let reviewText = "";
  if (provider) {
    try {
      const userPrompt = [
        `文章标题：《${ctx.title}》`,
        `文章难度与篇幅：${ctx.cefr ?? "未知"}，约 ${ctx.wordCount} 词`,
        `学生当前估算水平：${profile.level?.cefr ?? "未知"}${profile.level?.vocab ? `（约 ${profile.level.vocab} 词）` : ""}`,
        `本篇查过的词（共 ${ctx.lookups.length} 个）：${ctx.lookups.join("、") || "无（全程裸读）"}`,
        `本篇深度追问：${ctx.asks.join("；") || "无"}`,
        "",
        "请用 3 句简洁温和的中文写一段「课后点评」（总字数 ≤160 字，不分点、不用 Markdown）：",
        "1) 这篇对他来说难度适配度如何；",
        "2) 本篇卡壳主要集中在什么类型；",
        "3) 最值得带走的 1~2 个表达或下次阅读的小建议。",
      ].join("\n");
      const raw = await completeChat(
        provider,
        [
          { role: "system", content: "你是一位温暖、干脆的一对一英语私教，擅长用 3 句话给学生做精准课后复盘。" },
          { role: "user", content: userPrompt },
        ],
        { temperature: 0.4, maxTokens: 260 },
      );
      reviewText = raw.replace(/\s+/g, " ").trim().slice(0, 300);
    } catch {
      /* 模型调用失败时回退到客观简评，不打断体验 */
    }
  }

  if (!reviewText) {
    const rate = ctx.wordCount > 0 ? ((ctx.lookups.length / ctx.wordCount) * 100).toFixed(1) : "0";
    reviewText =
      ctx.lookups.length === 0
        ? `这篇《${ctx.title}》（${ctx.cefr ?? "常规难度"}，约 ${ctx.wordCount} 词）你几乎全程裸读通过，说明它完全在你的舒适区内。下次可以尝试稍微提高半档难度的同主题文章，保持 i+1 的输入张力。`
        : `这篇《${ctx.title}》（${ctx.cefr ?? "常规难度"}，约 ${ctx.wordCount} 词）你共查了 ${ctx.lookups.length} 处（约 ${rate}%），节奏很扎实。重点回头看一眼 ${ctx.lookups.slice(0, 2).join("、")} 这几个表达在原句里的用法就够了。`;
  }

  const milestone = addTeacherMilestone(user.id, {
    kind: "lesson_review",
    title: `课后点评：《${ctx.title.slice(0, 28)}》`,
    body: reviewText,
    refId: textId,
    meta: { cefr: ctx.cefr, lookupCount: ctx.lookups.length, wordCount: ctx.wordCount },
  });

  return Response.json({ ok: true, milestone });
}
