import { NextResponse } from "next/server";
import { extensionError, preflight, requireExtensionUser, withCors } from "@/lib/extension-http";
import { cardStateFor } from "@/lib/cards/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return preflight();
}

/**
 * GET /api/extension/cards/state?contextId=...
 * 查询一条记录的制卡状态（与网站 GET /api/cards/state 同一逻辑）。
 */
export async function GET(req: Request) {
  const auth = requireExtensionUser(req);
  if ("response" in auth) return auth.response;

  const contextId = new URL(req.url).searchParams.get("contextId")?.trim() ?? "";
  if (!contextId) return extensionError("缺少 contextId", 400);

  return withCors(NextResponse.json(cardStateFor(auth.user.id, contextId)));
}
