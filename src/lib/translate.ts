/**
 * P65：统一段落批量翻译服务（网站端 /api/translate 与插件端 /api/extension/translate 共用）。
 */
import type { AuthUser } from "@/lib/auth";
import { resolveProvider } from "@/lib/config";
import { completeChat } from "@/lib/providers";
import { aiContextFor } from "@/lib/user-secrets";
import {
  buildBatchTranslatePrompt,
  normalizeSegments,
  normalizeTranslateStyle,
  parseBatchTranslateResponse,
  type TranslateStyle,
} from "./translate-core";

export type TranslateResult =
  | { ok: true; translations: string[]; style: TranslateStyle }
  | { ok: false; error: string; status: number };

export async function translateSegmentsForUser(
  user: Pick<AuthUser, "id" | "isOwner">,
  body: { segments?: unknown; style?: unknown; targetLang?: unknown },
): Promise<TranslateResult> {
  const segments = normalizeSegments(body.segments);
  if (segments.length === 0) {
    return { ok: false, error: "缺少要翻译的段落内容", status: 400 };
  }
  const style = normalizeTranslateStyle(body.style);
  const targetLang = body.targetLang === "en" ? "en" : "zh";

  const ai = aiContextFor(user);
  const provider = resolveProvider(ai.settings, ai.env);
  if (!provider) {
    return {
      ok: false,
      error: "还没有配置 AI 模型：请先在 ReadFlow「设置 → 模型」里配好 API Key",
      status: 503,
    };
  }

  const prompt = buildBatchTranslatePrompt({ segments, style, targetLang });
  const totalChars = segments.reduce((sum, s) => sum + s.length, 0);
  const maxTokens = Math.min(4096, Math.max(600, Math.round(totalChars * 1.4)));

  try {
    const raw = await completeChat(
      provider,
      [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
      { temperature: 0.2, maxTokens },
    );
    const translations = parseBatchTranslateResponse(raw, segments.length);
    return { ok: true, translations, style };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "翻译请求失败";
    return { ok: false, error: msg, status: 502 };
  }
}
