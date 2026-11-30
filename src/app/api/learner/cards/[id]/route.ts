/**
 * P62d：PATCH /api/learner/cards/[id] —— 学生对单张观察卡做置顶、微调锁定、划掉或标为已掌握。
 */
import { currentUser } from "@/lib/auth";
import { updateTeacherCardByUser } from "@/lib/teacher-notebook-store";
import type { CardStatus } from "@/lib/learner/cards-state";

export const dynamic = "force-dynamic";

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "请先登录" }, { status: 401 });

  const { id } = await context.params;
  if (!id) return Response.json({ error: "缺少卡片 ID" }, { status: 400 });

  let body: {
    pinned?: unknown;
    summary?: unknown;
    userLocked?: unknown;
    status?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "请求格式错误" }, { status: 400 });
  }

  const patch: {
    pinned?: boolean;
    summary?: string;
    userLocked?: boolean;
    status?: CardStatus;
  } = {};
  if (typeof body.pinned === "boolean") patch.pinned = body.pinned;
  if (typeof body.summary === "string") patch.summary = body.summary;
  if (typeof body.userLocked === "boolean") patch.userLocked = body.userLocked;
  if (
    body.status === "observing" ||
    body.status === "confirmed" ||
    body.status === "mastered" ||
    body.status === "dismissed"
  ) {
    patch.status = body.status;
  }

  const updated = updateTeacherCardByUser(user.id, id, patch);
  if (!updated) return Response.json({ error: "卡片不存在" }, { status: 404 });
  return Response.json({ ok: true, card: updated });
}
