/**
 * P62b：手动触发一次「老师档案本归因整理与增量 Patch」。
 * 供档案本页面按钮与集成测试调用，走站级模型，不扣减用户每日免费 AI 配额。
 */
import { currentUser } from "@/lib/auth";
import { organizeTeacherNotebookNow } from "@/lib/note-generator";

export const dynamic = "force-dynamic";

export async function POST() {
  const user = await currentUser();
  if (!user) return Response.json({ error: "请先登录" }, { status: 401 });
  try {
    const result = await organizeTeacherNotebookNow(user.id, { bypassThrottle: true });
    return Response.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "整理失败";
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
}
