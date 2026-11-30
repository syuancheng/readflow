/**
 * P66b：POST /api/extension/observe —— 上报插件开启整页双语翻译的中信号观测。
 * 只记录域名、标题与估算 CEFR，绝不把整页词记为生词，绝不污染阅读 P20 水位。
 */
import { NextResponse } from "next/server";
import { extensionError, preflight, requireExtensionUser, withCors } from "@/lib/extension-http";
import { estimateCefrForParts } from "@/lib/cefr-dict";
import { logPageTranslateEvent } from "@/lib/teacher-notebook-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return preflight();
}

export async function POST(req: Request) {
  const auth = requireExtensionUser(req);
  if ("response" in auth) return auth.response;

  let body: { url?: unknown; title?: unknown; sampleText?: unknown };
  try {
    body = await req.json();
  } catch {
    return extensionError("请求格式错误", 400);
  }

  const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
  let domain = "";
  try {
    domain = new URL(rawUrl).host;
  } catch {
    return extensionError("缺少有效网页地址", 400);
  }

  const title = typeof body.title === "string" ? body.title.trim().slice(0, 180) : domain;
  const sample = typeof body.sampleText === "string" ? body.sampleText.trim().slice(0, 6000) : "";

  let cefr: string | null = null;
  if (sample.length >= 80) {
    try {
      const est = estimateCefrForParts(sample.split(/\n+/).filter(Boolean));
      if (est?.level) cefr = est.level;
    } catch {
      /* 本地词典未导入时跳过 CEFR 估算 */
    }
  }

  const id = logPageTranslateEvent(auth.user.id, { domain, title, cefr });
  return withCors(NextResponse.json({ ok: true, id, domain, cefr }));
}
