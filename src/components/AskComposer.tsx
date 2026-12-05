"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ASK_MAX_CHARS, type AskPreset, type AskReq } from "@/lib/ask-presets";
import { REPLY_ONLY_ASK, REPLY_ONLY_PROMPT, type Reply } from "@/lib/ai-thread";
import { OPEN_SETTINGS_EVENT } from "@/lib/settings-form";
import { useQuickQuestions } from "@/lib/use-quick-questions";

type MenuEntry = {
  id: string;
  group: "builtin" | "custom" | "manage";
  label: string;
  hint?: string;
  disabled?: boolean;
  title?: string;
  run: () => void;
};

/**
 * 右栏底部的对话输入区（P44 + 对齐插件常用提问体验）：
 * - 点击左侧「＋」或直接在输入框打 `/` 唤出常用提问浮层；
 * - `/` 后继续打字可实时模糊筛选，支持 ↑ / ↓ 选择、Enter 直接发送、Esc 收起；
 * - 底部「管理常用提问…」一键打开设置弹窗的常用提问页，集中增删。
 */
export default function AskComposer({
  presets,
  busy,
  card,
  cardTitle,
  onAsk,
  onMakeCard,
  replies = [],
  onRemoveReply,
  prefill,
}: {
  presets: AskPreset[];
  /** AI 正在回答：菜单里的问题和发送暂停，输入框仍可输入 */
  busy: boolean;
  /** 「做成卡片」菜单项的状态 */
  card: "hidden" | "enabled" | "disabled";
  /** 置灰时的提示（例如「正在保存这条记录…」） */
  cardTitle?: string;
  onAsk: (req: AskReq) => void;
  onMakeCard: () => void;
  /** 用户在 AI 回答里划选、写好批注、要随这次提问一起发的回复（P58，最多 5 条）；显示在输入框里面 */
  replies?: Reply[];
  onRemoveReply?: (index: number) => void;
  /** 从失败轮次「修改」过来的预填文字：填进输入框、聚焦、光标到末尾，不自动发送。序号变化才生效 */
  prefill?: { text: string; seq: number } | null;
}) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [slashMode, setSlashMode] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const box = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const plus = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const quick = useQuickQuestions({ autoLoad: true });

  // 失败轮次点「修改」：把原问题填回输入框，聚焦并把光标放到末尾；用户改完自己发
  useEffect(() => {
    if (!prefill) return;
    setText(prefill.text);
    setOpen(false);
    setSlashMode(false);
    const el = box.current;
    if (el) {
      el.focus();
      const end = prefill.text.length;
      el.setSelectionRange(end, end);
    }
  }, [prefill?.seq]); // 只认序号：文本相同但再次点「修改」时也要重新触发

  // 随内容增高，上限 160px，超过内部滚动
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  // 菜单：点到外面收起
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) {
        setOpen(false);
        setSlashMode(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // 所有提问都从这里走：有回复就自动带上，发送后由 Reader 清空
  function emit(req: AskReq) {
    if (busy) return;
    onAsk({ ...req, ...(replies.length > 0 ? { replies } : {}) });
  }

  function closeMenu(focusTarget: "none" | "plus" | "box" = "none") {
    setOpen(false);
    setSlashMode(false);
    if (focusTarget === "plus") plus.current?.focus();
    else if (focusTarget === "box") box.current?.focus();
  }

  function toggleMenu() {
    if (open && !slashMode) return closeMenu();
    setSlashMode(false);
    setActiveIdx(0);
    setOpen(true);
    void quick.load();
  }

  function openManageQuickQuestions() {
    closeMenu();
    if (slashMode) setText("");
    window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: { tab: "quick-questions" } }));
  }

  // `/` 模式下的筛选关键词
  const filterQuery = useMemo(() => {
    if (!slashMode) return "";
    const m = text.match(/^\/([^\n]*)$/);
    return m ? m[1].trim().toLowerCase() : "";
  }, [slashMode, text]);

  // 组装浮层条目：内置场景项 + 我的常用提问 + 底部管理入口
  const entries = useMemo<MenuEntry[]>(() => {
    const all: MenuEntry[] = [];
    for (const p of presets) {
      all.push({
        id: `preset:${p.key}`,
        group: "builtin",
        label: p.label,
        disabled: busy,
        run: () => emit(p.req),
      });
    }
    if (card !== "hidden") {
      all.push({
        id: "preset:make-card",
        group: "builtin",
        label: "做成卡片",
        disabled: card === "disabled" || busy,
        title: cardTitle,
        run: onMakeCard,
      });
    }
    for (const q of quick.items) {
      all.push({
        id: `quick:${q.id}`,
        group: "custom",
        label: q.text,
        disabled: busy,
        run: () => emit({ ask: q.text, prompt: q.text, askKind: "custom" }),
      });
    }
    all.push({
      id: "action:manage",
      group: "manage",
      label: "管理常用提问…",
      hint: "去设置页增删",
      run: openManageQuickQuestions,
    });
    if (!filterQuery) return all;
    return all.filter(
      (it) =>
        it.label.toLowerCase().includes(filterQuery) ||
        (it.hint && it.hint.toLowerCase().includes(filterQuery)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presets, busy, card, cardTitle, quick.items, filterQuery, replies, slashMode]);

  // 筛选项变化时把高亮索引限制在合法范围内
  const safeIdx = entries.length > 0 ? Math.min(activeIdx, entries.length - 1) : 0;

  // 键盘移动高亮项时确保滚动可见
  useEffect(() => {
    if (!open || !menuRef.current) return;
    const el = menuRef.current.querySelector<HTMLElement>(`[data-menu-idx="${safeIdx}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [open, safeIdx]);

  function pickEntry(entry: MenuEntry) {
    if (entry.disabled) return;
    const wasSlash = slashMode;
    closeMenu();
    if (wasSlash) setText("");
    entry.run();
  }

  function handleInputChange(next: string) {
    setText(next);
    if (/^\/[^\n]*$/.test(next)) {
      setSlashMode(true);
      setOpen(true);
      setActiveIdx(0);
      void quick.load();
    } else if (slashMode) {
      setSlashMode(false);
      setOpen(false);
    }
  }

  function send() {
    const q = text.trim();
    // 底部没写字但有回复：照样能发（引用 + 批注就是这次的提问）
    if ((!q && replies.length === 0) || busy) return;
    setText("");
    setOpen(false);
    setSlashMode(false);
    emit(q ? { ask: q, prompt: q, askKind: "custom" } : { ask: REPLY_ONLY_ASK, prompt: REPLY_ONLY_PROMPT, askKind: "custom" });
    box.current?.focus();
  }

  const builtinEntries = entries.filter((e) => e.group === "builtin");
  const customEntries = entries.filter((e) => e.group === "custom");
  const manageEntries = entries.filter((e) => e.group === "manage");

  const idxOf = new Map<string, number>();
  entries.forEach((e, i) => idxOf.set(e.id, i));

  function renderEntry(entry: MenuEntry) {
    const idx = idxOf.get(entry.id) ?? 0;
    const isActive = idx === safeIdx;
    return (
      <button
        key={entry.id}
        type="button"
        role="menuitem"
        data-menu-idx={idx}
        className={`rf-menu-item${isActive ? " rf-menu-item-active" : ""}${entry.group === "manage" ? " rf-menu-item-manage" : ""}`}
        disabled={entry.disabled}
        title={entry.title}
        onMouseEnter={() => setActiveIdx(idx)}
        onMouseDown={(e) => {
          // 阻止 textarea 失焦导致菜单闪动
          e.preventDefault();
        }}
        onClick={() => pickEntry(entry)}
      >
        <span className="rf-menu-item-label">{entry.label}</span>
        {entry.hint && <span className="rf-menu-item-hint">{entry.hint}</span>}
      </button>
    );
  }

  return (
    <div
      className="rf-composer"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          // Next 的 React 根就是 document，阅读页「Esc 关右栏」的监听也挂在 document 上：
          // 光 stopPropagation 拦不住同一个节点上的其它监听，要 stopImmediatePropagation
          e.nativeEvent.stopImmediatePropagation();
          e.stopPropagation();
          closeMenu(slashMode ? "box" : "plus");
        }
      }}
    >
      {open && (
        <div className="rf-menu" ref={menuRef} role="menu" aria-label="常用提问">
          {entries.length === 0 ? (
            <div className="rf-menu-empty">没有匹配的常用提问</div>
          ) : (
            <>
              {builtinEntries.length > 0 && (
                <div className="rf-menu-group">{builtinEntries.map(renderEntry)}</div>
              )}
              {customEntries.length > 0 && (
                <div className="rf-menu-group">{customEntries.map(renderEntry)}</div>
              )}
              {manageEntries.length > 0 && (
                <div className="rf-menu-group">{manageEntries.map(renderEntry)}</div>
              )}
            </>
          )}
        </div>
      )}
      <div className="rf-composer-box">
        {replies.length > 0 && (
          <div className="rf-replies" role="group" aria-label="要回复的回答片段">
            {replies.map((r, i) => (
              <div className="rf-quote-chip" key={`${i}-${r.text.slice(0, 20)}`}>
                <svg className="rf-quote-chip-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M9 14L4 9l5-5" />
                  <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
                </svg>
                <span className="rf-quote-chip-text" title={r.text}>{`“${r.text}”`}</span>
                {r.note && <span className="rf-quote-chip-note" title={r.note}>{r.note}</span>}
                <button
                  type="button"
                  className="rf-quote-chip-del"
                  aria-label="移除这条回复"
                  title="移除这条回复"
                  onClick={() => onRemoveReply?.(i)}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <button
          ref={plus}
          type="button"
          className="rf-composer-plus"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label="常用提问"
          title="常用提问（也可以直接按 / 唤出）"
          onClick={toggleMenu}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
        <textarea
          ref={box}
          className="rf-composer-input"
          aria-label="向 AI 提问"
          placeholder="我有别的问题…（按 / 唤出常用提问，Shift+Enter 换行）"
          rows={1}
          maxLength={ASK_MAX_CHARS}
          value={text}
          onChange={(e) => handleInputChange(e.target.value)}
          onKeyDown={(e) => {
            if (open && entries.length > 0 && !e.nativeEvent.isComposing) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((safeIdx + 1) % entries.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((safeIdx - 1 + entries.length) % entries.length);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                pickEntry(entries[safeIdx]);
                return;
              }
            }
            // Enter 发送，Shift+Enter 换行——多行输入的标准约定
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        {(text.trim() !== "" || replies.length > 0) && (
          <button type="button" className="rf-composer-send" disabled={busy} onClick={send} aria-label="发送问题" title="发送（Enter）">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}
