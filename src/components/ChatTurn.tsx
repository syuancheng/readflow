"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import FeedbackRow from "@/components/FeedbackRow";
import MarkdownText from "@/components/MarkdownText";
import SelectionAskBar, { type SelectionAsk } from "@/components/SelectionAskBar";
import { shownText } from "@/lib/chat-view";
import { isNotAGloss } from "@/lib/explain-policy";
import { REPLY_ONLY_ASK, type Reply } from "@/lib/ai-thread";
import { normalizeQuestion } from "@/lib/quick-questions";
import { useQuickQuestions } from "@/lib/use-quick-questions";
import type { Feedback } from "@/lib/learner/types";

export type ChatTurnData = {
  ask?: string;
  /** 这次提问针对的、用户在 AI 回答里划选的原文片段（旧数据：单条引用） */
  quote?: string;
  /** P58：这次提问带的回复（引用 + 批注），按顺序 */
  replies?: Reply[];
  text: string;
  status: "loading" | "streaming" | "done" | "error";
  answerId?: string;
  feedback?: Feedback;
  feedbackReason?: string | null;
  feedbackError?: string;
};

/**
 * 对话流里的一轮（P44）：用户的提问靠右（浅灰气泡），AI 的回答在左边、满宽、没有气泡。
 * 每条回答都有一条用户问题（首次讲解是统一的默认问题）；首次讲解下面有「太浅 / 刚好 / 太深」，追问的回答下面没有反馈。
 * 制卡建议显示在这条回答的末尾：一张带明确按钮的小卡片（做成卡片 / 暂不需要），像 Claude Code 问「要不要合并」那样。
 */
export default function ChatTurn({
  turn,
  question,
  showFeedback,
  suggestion,
  onMakeCard,
  onRetry,
  onEditQuestion,
  onRate,
  onReason,
  onReply,
  repliesFull = false,
}: {
  turn: ChatTurnData;
  /** 这条回答对应的用户问题：显示在右边。每条 AI 回答都有，首次讲解用统一的默认问题 */
  question: string;
  showFeedback: boolean;
  /** 这条回答末尾的制卡建议理由；不显示传 null */
  suggestion: string | null;
  onMakeCard: () => void;
  onRetry: () => void;
  /** 把这条问题填回输入框，让用户改完自己发（失败态专用） */
  onEditQuestion?: () => void;
  onRate: (r: Feedback) => void;
  onReason: (r: string | null) => void;
  /** 划选这段回答里的文字、写好批注后回车：把「原话 + 批注」交给上层加进输入框 */
  onReply?: (text: string, note: string) => void;
  /** 输入框里的回复已加满：浮层按钮禁用 */
  repliesFull?: boolean;
}) {
  // 「暂不需要」只对这一条建议生效：关掉后这条回答下面不再出现
  const [dismissed, setDismissed] = useState(false);
  const [selection, setSelection] = useState<SelectionAsk | null>(null);
  const [copied, setCopied] = useState(false);
  const [savingQuick, setSavingQuick] = useState(false);
  const [quickErr, setQuickErr] = useState<string | null>(null);
  const replyRef = useRef<HTMLDivElement>(null);
  const quick = useQuickQuestions({ autoLoad: true });
  const failed = turn.status === "error" || (turn.status === "done" && isNotAGloss(turn.text));

  // 「已复制」一闪即逝，重设计时避免连点后提前消失
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);

  async function copyQuestion() {
    try {
      await navigator.clipboard.writeText(question);
      setCopied(true);
    } catch {
      /* 剪贴板不可用就什么都不做：失败态还有「修改」可以手动复制 */
    }
  }

  // 只在已完成的回答里允许划选；选区必须完全落在本条回答容器内，避免跨轮/跨正文
  const captureSelection = useCallback(() => {
    if (turn.status !== "done" || !onReply) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const text = sel.toString().trim();
    if (!text) return;
    const range = sel.getRangeAt(0);
    if (!replyRef.current?.contains(range.commonAncestorContainer)) return;
    const rect = range.getBoundingClientRect();
    const above = rect.top >= 64;
    setSelection({
      text,
      top: above ? rect.top - 8 : rect.bottom + 8,
      // 左边缘贴选区起点，且不出视口右界（A-03：浮层是选区的附属，不是独立居中弹窗）
      left: Math.max(8, Math.min(window.innerWidth - 120, rect.left)),
      below: !above,
    });
  }, [turn.status, onReply]);

  const replyToSelection = useCallback(
    (text: string, note: string) => {
      setSelection(null);
      window.getSelection()?.removeAllRanges();
      onReply?.(text, note);
    },
    [onReply],
  );
  // 这一轮带的回复；旧数据只有单条引用时还原成一条无批注的回复
  const replies: Reply[] = turn.replies?.length ? turn.replies : turn.quote ? [{ text: turn.quote }] : [];
  const replyOnly = replies.length > 0 && turn.ask === REPLY_ONLY_ASK;
  const quickCandidate = !replyOnly ? normalizeQuestion(question) : null;
  const isSavedQuick = quickCandidate ? quick.has(quickCandidate) : false;

  async function saveAsQuick() {
    if (!quickCandidate || isSavedQuick || savingQuick) return;
    setSavingQuick(true);
    setQuickErr(null);
    const err = await quick.add(quickCandidate);
    setSavingQuick(false);
    if (err) setQuickErr(err);
  }

  return (
    <div className="rf-chat-turn">
      <div className="rf-user-block">
        <div className="rf-bubble-user">
          {replies.map((r, i) => (
            <div className="rf-bubble-reply" key={i}>
              <div className="rf-bubble-quote" title={r.text}>
                {r.text}
              </div>
              {r.note && <p className="rf-bubble-note">{r.note}</p>}
            </div>
          ))}
          {!replyOnly && question}
        </div>
        {(failed || quickCandidate) && (
          <div className={`rf-turn-actions${failed ? " rf-turn-actions-visible" : ""}`} role="group" aria-label="问题操作">
            {quickCandidate && (
              <button
                type="button"
                className={`rf-turn-quick${isSavedQuick ? " rf-turn-quick-saved" : ""}`}
                disabled={isSavedQuick || savingQuick}
                onClick={() => void saveAsQuick()}
                title={quickErr ?? (isSavedQuick ? "已保存到常用提问" : "收藏到常用提问，之后按 / 可快速选用")}
              >
                {isSavedQuick ? "✓ 已存常用" : savingQuick ? "保存中…" : "设为常用"}
              </button>
            )}
            {failed && (
              <>
                <button type="button" className="rf-turn-action" onClick={onRetry} title="重试" aria-label="重试">
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                    <path d="M21 3v6h-6" />
                  </svg>
                </button>
                <button
                  type="button"
                  className={`rf-turn-action${copied ? " rf-turn-action-ok" : ""}`}
                  onClick={() => void copyQuestion()}
                  title={copied ? "已复制" : "复制"}
                  aria-label={copied ? "已复制" : "复制"}
                >
                  {copied ? (
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M20 6 9 17l-5-5" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <rect x="9" y="9" width="13" height="13" rx="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                  )}
                </button>
                {onEditQuestion && (
                  <button type="button" className="rf-turn-action" onClick={onEditQuestion} title="修改" aria-label="修改">
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
                    </svg>
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {quickErr && (
          <p className="rf-turn-quick-err" role="alert">
            {quickErr}
          </p>
        )}
      </div>
      <div className="rf-ai-reply" ref={replyRef} onMouseUp={captureSelection}>
        {(turn.status === "loading" || turn.status === "streaming" || failed) && (
          <div className="rf-chat-status">
            {turn.status === "loading" && <span>正在思考…</span>}
            {turn.status === "streaming" && <span className="rf-chat-status-live">生成中…</span>}
            {failed && (
              <button type="button" className="rf-ask-mini" onClick={onRetry}>
                {turn.status === "error" ? "重试" : "配置好模型后重试"}
              </button>
            )}
          </div>
        )}
        <div className="rf-md text-sm leading-relaxed text-ink">
          <MarkdownText text={shownText(turn)} />
          {turn.status === "streaming" && <span className="rf-stream-caret" aria-hidden />}
        </div>
        {suggestion && !dismissed && (
          <div className="rf-suggest-card" role="group" aria-label="制卡建议">
            <p className="rf-suggest-text">
              <b>建议做成卡片</b>
              {suggestion}
            </p>
            <div className="rf-suggest-actions">
              <button type="button" className="rf-btn-solid" onClick={onMakeCard}>
                做成卡片
              </button>
              <button type="button" className="rf-btn-quiet" onClick={() => setDismissed(true)}>
                暂不需要
              </button>
            </div>
          </div>
        )}
        {showFeedback && (
          <FeedbackRow
            value={turn.feedback}
            reason={turn.feedbackReason}
            error={turn.feedbackError}
            onRate={onRate}
            onReason={onReason}
          />
        )}
      </div>
      <SelectionAskBar selection={selection} full={repliesFull} onAsk={replyToSelection} onDismiss={() => setSelection(null)} />
    </div>
  );
}
