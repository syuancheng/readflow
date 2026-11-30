/**
 * P65：POST /api/translate —— 网站精读器「双语对照」次级开关专用批量段落翻译端点。
 */
import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { translateSegmentsForUser } from "@/lib/translate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ ok: false, error: "请先登录" }, { status: 401 });

  let body: { segments?: unknown; style?: unknown; targetLang?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "请求格式错误" }, { status: 400 });
  }

  const res = await translateSegmentsForUser(user, body);
  if (!res.ok) return NextResponse.json({ ok: false, error: res.error }, { status: res.status });
  return NextResponse.json(res);
}
