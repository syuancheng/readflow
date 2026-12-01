import { NextResponse } from "next/server";
import { extensionError, preflight, requireExtensionUser, withCors } from "@/lib/extension-http";
import { startGenerate } from "@/lib/cards/generate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return preflight();
}

/**
 * POST /api/extension/cards/generate
 * 插件发起异步制卡（与网站 POST /api/cards/generate 同一逻辑）。
 * Body: { contextId, answerId?, force? }
 */
export async function POST(req: Request) {
  const auth = requireExtensionUser(req);
  if ("response" in auth) return auth.response;

  let body: { contextId?: unknown; answerId?: unknown; force?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return extensionError("请求格式错误", 400);
  }
  const contextId = typeof body.contextId === "string" ? body.contextId.trim() : "";
  if (!contextId) return extensionError("缺少 contextId", 400);

  const out = startGenerate(auth.user, {
    contextId,
    answerId: typeof body.answerId === "string" ? body.answerId : undefined,
    force: body.force === true,
  });
  if (!out.ok) return extensionError(out.error, out.status);
  return withCors(
    NextResponse.json({
      ok: true,
      setId: out.setId,
      status: "generating",
      reused: out.reused,
    }),
  );
}
