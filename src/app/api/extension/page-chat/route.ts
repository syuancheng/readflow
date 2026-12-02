/**
 * P66a：POST /api/extension/page-chat —— 插件 Side Panel 底部「结合当前网页」流式 AI 问答。
 * 自动注入 P62 一对一老师档案本（L5 硬规则 + L1 稳定档案 + L3 活跃病灶与教学法手册）。
 */
import { extensionError, preflight, requireExtensionUser, withCors } from "@/lib/extension-http";
import { resolveProvider } from "@/lib/config";
import { streamChat, type ChatTurn } from "@/lib/providers";
import { aiContextFor } from "@/lib/user-secrets";
import { learnerBlockFor } from "@/lib/learner-store";
import { buildRulesSystemPrompt } from "@/lib/learner/teaching-rules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return preflight();
}

type HistoryTurn = { role: "user" | "assistant"; content: string };

function cleanHistory(raw: unknown): HistoryTurn[] {
  if (!Array.isArray(raw)) return [];
  const out: HistoryTurn[] = [];
  for (const item of raw.slice(-8)) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const role = o.role === "assistant" ? "assistant" : o.role === "user" ? "user" : null;
    const content = typeof o.content === "string" ? o.content.trim().slice(0, 1200) : "";
    if (role && content) out.push({ role, content });
  }
  return out;
}

export async function POST(req: Request) {
  const auth = requireExtensionUser(req);
  if ("response" in auth) return auth.response;

  let body: {
    url?: unknown;
    title?: unknown;
    pageText?: unknown;
    selectedWord?: unknown;
    selectedSentence?: unknown;
    question?: unknown;
    history?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return extensionError("请求格式错误", 400);
  }

  const question = typeof body.question === "string" ? body.question.trim().slice(0, 600) : "";
  if (!question) return extensionError("请输入你的问题", 400);

  const title = typeof body.title === "string" ? body.title.trim().slice(0, 200) : "当前网页";
  const url = typeof body.url === "string" ? body.url.trim().slice(0, 500) : "";
  const pageText = typeof body.pageText === "string" ? body.pageText.trim().slice(0, 8000) : "";
  const selectedWord = typeof body.selectedWord === "string" ? body.selectedWord.trim().slice(0, 1000) : "";
  const selectedSentence = typeof body.selectedSentence === "string" ? body.selectedSentence.trim().slice(0, 1000) : "";

  const ai = aiContextFor(auth.user);
  const provider = resolveProvider(ai.settings, ai.env);
  if (!provider) {
    return extensionError("还没有配置 AI 模型：请先在 ReadFlow 设置里配好 API Key", 503);
  }

  let rulesText = "";
  let stableText = "";
  let notebookText = "";
  try {
    const profile = learnerBlockFor(auth.user.id, "reading");
    rulesText = buildRulesSystemPrompt(profile.rules);
    stableText = profile.stable;
    notebookText = profile.notebook;
  } catch {
    /* 档案读取失败不阻断问答 */
  }

  const sysParts = [
    "你是 ReadFlow 的专属一对一英语老师，正在浏览器侧边栏里陪学生一起读一篇外文网页。",
    "请结合【当前网页正文】用清晰、干脆、温和的中文回答学生的问题（若涉及英文表达或原句，保留英文并给出自然中文解释）。",
    "当学生要求分析句子结构、主干切分或长难句拆解时，使用 ReadFlow「句子地图」格式：原句照抄，只把主干成分用 ==成分：原文== 包起来（例如：==主语：Choosing one over the other== ==谓语：can have== ==宾语：a significant impact== on your application），其余修饰语保持原样，不要用 / 斜杠切分；前端会自动将其渲染为绿色下划线并在下方标注成分。",
    "【制卡硬规则】你没有直接操作数据库的权限，绝不允许自己手写正反面卡片或声称「建好了 / 已为你制卡」。如果当前词/短语值得复习，或学生在对话中提议建卡/做卡，请简短说明考点，并在回复的最后一行单独输出「制卡建议：一句话考点概括」（必须是整段回复的最后一行，后面不要再加任何括号提示或补充文字），前端会自动渲染真实的一键「做成卡片」按钮由系统建卡。",
    "回答不要冗长客套，直接给高价值信息；不要在回答里提及“系统提示”“档案本”等内部字眼。",
  ];
  if (rulesText) sysParts.push(rulesText);
  if (stableText) sysParts.push(stableText);
  if (notebookText) sysParts.push(notebookText);

  const pageContext = [
    `【当前网页】${title}${url ? `\n地址：${url}` : ""}`,
    selectedWord
      ? `【学生当前选中的词/短语】${selectedWord}${selectedSentence ? `\n所在原句：${selectedSentence}` : ""}\n请优先围绕学生选中的内容结合原句作答。`
      : "",
    pageText ? `【网页正文摘录】\n${pageText}` : "（未提取到正文内容，请仅基于标题与问题尽力回答）",
  ]
    .filter(Boolean)
    .join("\n\n");

  const messages: ChatTurn[] = [
    { role: "system", content: sysParts.join("\n\n") },
    { role: "system", content: pageContext },
    ...cleanHistory(body.history),
    { role: "user", content: question },
  ];

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        // 与网站端 ai.ts 对齐：不设输出长度上限（maxTokens: null），避免句子地图或长回答被截断
        for await (const chunk of streamChat(provider, messages, { maxTokens: null, signal: req.signal })) {
          controller.enqueue(encoder.encode(chunk));
        }
      } catch (err) {
        if (!req.signal.aborted) {
          const msg = err instanceof Error ? err.message : "回答生成失败";
          controller.enqueue(encoder.encode(`\n\n[出错：${msg}]`));
        }
      } finally {
        controller.close();
      }
    },
  });

  return withCors(
    new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    }),
  );
}
