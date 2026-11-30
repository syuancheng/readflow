/**
 * P65：POST /api/extension/translate —— Chrome 插件沉浸式双语对照翻译端点。
 */
import { NextResponse } from "next/server";
import { extensionError, preflight, requireExtensionUser, withCors } from "@/lib/extension-http";
import { translateSegmentsForUser } from "@/lib/translate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return preflight();
}

export async function POST(req: Request) {
  const auth = requireExtensionUser(req);
  if ("response" in auth) return auth.response;

  let body: { segments?: unknown; style?: unknown; targetLang?: unknown };
  try {
    body = await req.json();
  } catch {
    return extensionError("请求格式错误", 400);
  }

  const res = await translateSegmentsForUser(auth.user, body);
  if (!res.ok) return extensionError(res.error, res.status);
  return withCors(NextResponse.json(res));
}
