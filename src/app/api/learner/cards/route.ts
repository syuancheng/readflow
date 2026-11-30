/**
 * P62d：POST /api/learner/cards —— 学生手动新增一条观察/偏好卡（自动置顶并锁定）。
 */
import { currentUser } from "@/lib/auth";
import { createUserTeacherCard } from "@/lib/teacher-notebook-store";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "请先登录" }, { status: 401 });

  let body: { summary?: unknown; channel?: unknown; category?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "请求格式错误" }, { status: 400 });
  }
  const summary = typeof body.summary === "string" ? body.summary.trim() : "";
  if (!summary) return Response.json({ error: "请填写卡片内容" }, { status: 400 });

  const channel =
    body.channel === "reading" || body.channel === "listening" || body.channel === "general"
      ? body.channel
      : "general";
  const category =
    body.category === "pedagogy" || body.category === "interest" || body.category === "diagnosis"
      ? body.category
      : "pedagogy";

  const card = createUserTeacherCard(user.id, { summary, channel, category });
  return Response.json({ ok: true, card });
}
