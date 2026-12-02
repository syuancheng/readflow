"use client";

/**
 * 词库（P27 改版）：布局参照 Readlang 的词表 —— 左侧筛选栏、右侧紧凑词表、批量操作、排序；
 * 视觉保持多邻国风格（粗边框 + 底部阴影、大圆角、绿色主色、按下有「下沉」手感）。
 *
 * 一行一个词：勾选 / 发音 / 星标 / 原句片段（生词绿色高亮）/ 简短中文 / 来源文章；
 * 点一行展开详情（音标、词性、完整释义、这篇文章里的全部原句、删除）。
 */
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { normalizePhonetic, normalizeTranslation } from "@/lib/text";
import { speakWithDict } from "@/lib/speak";
import MarkdownText from "@/components/MarkdownText";
import type { ExportBadge, Snippet } from "@/lib/word-library";
import { textFragmentUrl } from "@/lib/web-anchor";
import PendingCards, { fetchPendingTotal } from "@/components/PendingCards";
import { groupByArticle } from "@/lib/word-groups";
import Icon from "@/components/Icon";

export type WordContextRow = {
  id: string;
  sentence: string;
  snippet: Snippet;
  textId: string | null;
  paragraphId: string | null;
  textTitle: string;
  /** 来源文章已被删除：原句和释义仍展示，但不再提供「跳到原文」 */
  textDeleted?: boolean;
  /** P31：这条记录是从阅读页还是浏览器插件记的 */
  via?: "reader" | "extension";
  quote: string;
  prefix: string;
  suffix: string;
  /** 'web' = 插件建的网页摘录：来源链接改为原网页 + 文本片段 */
  sourceType?: string | null;
  sourceUrl?: string | null;
};

export type WordRow = {
  id: string;
  lemma: string;
  displayForm: string;
  phonetic: string | null;
  pos: string | null;
  translation: string;
  /** 词表一行里的简短中文 */
  meaning: string;
  starred: number;
  isPhrase: number;
  /** 归属文章（最近查它的那篇）；已删除的文章是 DELETED_ARTICLE */
  articleKey: string | null;
  /** 最近一次查它的时间 */
  lastAt: number;
  /** 导出到各卡片应用的情况；空数组 = 未导出 */
  exported: ExportBadge[];
  /** 只含归属文章里的原句，最新在前 */
  contexts: WordContextRow[];
};

export type ArticleOption = {
  key: string;
  title: string;
  count: number;
  /** 网页摘录用 🌐，整篇导入的文章用 📖 */
  kind?: "article" | "web";
};

/**
 * 一条记录该跳到哪里（P31）：
 * - 整篇导入过的文章 → 阅读页定位到那一段；
 * - 网页摘录 → 打开原网页并用文本片段（#:~:text=）滚动到那句话、高亮它；
 * - 文章已删 / 没有网址 → null，只展示不提供跳转。
 */
function sourceTarget(c: WordContextRow): { href: string; external: boolean } | null {
  if (c.textDeleted) return null;
  if (c.sourceType === "web" && c.sourceUrl) {
    return {
      href: textFragmentUrl(c.sourceUrl, c.quote, c.prefix, c.suffix),
      external: true,
    };
  }
  if (c.textId && c.paragraphId) {
    return { href: `/texts/${c.textId}?p=${c.paragraphId}`, external: false };
  }
  return null;
}

/** 状态筛选：不绑死墨墨，以后接 Anki 等也是这几档 */
type StatusFilter = "all" | "starred" | "todo" | "done" | "pending";
type SortKey = "recent" | "oldest" | "alpha";

const DELETED_KEY = "__deleted__";

function SpeakerIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M11 5 6.5 8.5H3v7h3.5L11 19V5Z" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7" />
    </svg>
  );
}

export default function WordList({
  words: initial,
  articles,
  cardsEnabled = false,
  initialStatus,
  initialArticle,
  focusWordId,
  pushedNotice,
}: {
  words: WordRow[];
  articles: ArticleOption[];
  /** P33：做卡开关（站长在设置里切）；关闭时隐藏「待推送」，已有草稿保留 */
  cardsEnabled?: boolean;
  /** URL ?status=pending 直接打开待推送 */
  initialStatus?: string;
  /** URL ?url=... / ?textId=... 默认选中对应来源文章 */
  initialArticle?: string;
  /** 刚把待推送的卡推完（URL ?pushed=）：在页面上方显示一行结果 */
  pushedNotice?: { done: number; audioMissing: number };
  /** URL ?word= 直接展开这个词 */
  focusWordId?: string;
}) {
  const [words, setWords] = useState(initial);
  const router = useRouter();
  const [notice, setNotice] = useState(pushedNotice ?? null);
  const [status, setStatus] = useState<StatusFilter>(
    cardsEnabled && initialStatus === "pending" ? "pending" : initialStatus === "done" ? "done" : "all",
  );
  const [pendingTotal, setPendingTotal] = useState<number | null>(null);
  useEffect(() => {
    if (!cardsEnabled) return;
    void fetchPendingTotal().then((n) => {
      if (n !== null) setPendingTotal(n);
    });
  }, [cardsEnabled]);
  const [article, setArticle] = useState<string>(() =>
    initialArticle && articles.some((a) => a.key === initialArticle) ? initialArticle : "",
  );
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("recent");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  // P51：复选框平时不出现，点「选择」进入选择模式才出现（避免每行都摆一个控件）
  const [selectMode, setSelectMode] = useState(false);

  const counts = useMemo(() => {
    const c = { all: 0, starred: 0, todo: 0, done: 0 };
    for (const w of words) {
      c.all += 1;
      if (w.starred) c.starred += 1;
      if (w.exported.length) c.done += 1;
      else c.todo += 1;
    }
    return c;
  }, [words]);

  // 文章词数跟着删词实时变（初始列表来自服务端，删光的文章从列表里消失）
  const articleList = useMemo(() => {
    const n = new Map<string, number>();
    for (const w of words) if (w.articleKey) n.set(w.articleKey, (n.get(w.articleKey) ?? 0) + 1);
    return articles.filter((a) => n.get(a.key)).map((a) => ({ ...a, count: n.get(a.key) ?? 0 }));
  }, [words, articles]);

  const articleTitleOf = useMemo(() => new Map(articles.map((a) => [a.key, a.title])), [articles]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = words.filter((w) => {
      if (status === "starred" && !w.starred) return false;
      if (status === "todo" && w.exported.length) return false;
      if (status === "done" && !w.exported.length) return false;
      if (article && w.articleKey !== article) return false;
      if (q) {
        const hay = `${w.displayForm} ${w.lemma} ${w.translation}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (sort === "recent") list.sort((a, b) => b.lastAt - a.lastAt);
    else if (sort === "oldest") list.sort((a, b) => a.lastAt - b.lastAt);
    else list.sort((a, b) => a.displayForm.localeCompare(b.displayForm, "en", { sensitivity: "base" }));
    return list;
  }, [words, status, article, query, sort]);

  const shownSelected = shown.filter((w) => selected.has(w.id));
  const allChecked = shown.length > 0 && shownSelected.length === shown.length;

  function toggleOne(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function toggleAll() {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allChecked) for (const w of shown) next.delete(w.id);
      else for (const w of shown) next.add(w.id);
      return next;
    });
  }

  async function setStar(ids: string[], starred: number) {
    // 乐观更新；失败由刷新页面兜底，不阻塞 UI
    setWords((prev) => prev.map((w) => (ids.includes(w.id) ? { ...w, starred } : w)));
    await Promise.allSettled(
      ids.map((id) =>
        fetch(`/api/words/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ starred }),
        }).then((res) => res.arrayBuffer()), // 消费响应体，连接才能归还池子
      ),
    );
  }

  /** 彻底删除：连同语境一起清掉，想再学就再查一遍（已导出到卡片应用的卡片不受影响） */
  async function remove(ids: string[]) {
    setWords((prev) => prev.filter((w) => !ids.includes(w.id)));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.delete(id);
      return next;
    });
    await Promise.allSettled(
      ids.map((id) => fetch(`/api/words/${id}`, { method: "DELETE" }).then((res) => res.arrayBuffer())),
    );
  }

  async function batch(action: "star" | "unstar" | "delete") {
    const ids = shownSelected.map((w) => w.id);
    if (!ids.length) return;
    if (action === "delete") {
      if (!window.confirm(`删除选中的 ${ids.length} 个词？查词记录会一起删除，不能恢复。`)) return;
      await remove(ids);
    } else {
      await setStar(ids, action === "star" ? 1 : 0);
    }
  }

  const statusItems: [StatusFilter, string, number][] = [
    ["all", "全部", counts.all],
    ["starred", "星标", counts.starred],
    ["todo", "未导出", counts.todo],
    ["done", "已导出", counts.done],
    ...(cardsEnabled ? ([["pending", "待推送", pendingTotal ?? 0]] as [StatusFilter, string, number][]) : []),
  ];

  return (
    <div className="wl-layout">
      {/* ---------- 左侧筛选栏 ---------- */}
      <aside className="wl-side" aria-label="筛选">
        <div className="wl-side-group">
          {statusItems.map(([k, label, n]) => (
            <button
              key={k}
              className={`wl-side-item${status === k ? " wl-side-item-on" : ""}`}
              onClick={() => setStatus(k)}
            >
              <span className="truncate">{label}</span>
              <span className="wl-side-count">{n}</span>
            </button>
          ))}
        </div>

        <p className="wl-side-title">文章</p>
        <div className="wl-side-group wl-side-articles">
          <button
            className={`wl-side-item${article === "" ? " wl-side-item-on" : ""}`}
            onClick={() => setArticle("")}
          >
            <span className="truncate">全部文章</span>
          </button>
          {articleList.map((a) => (
            <button
              key={a.key}
              className={`wl-side-item${article === a.key ? " wl-side-item-on" : ""}`}
              onClick={() => setArticle(a.key)}
              title={a.title}
            >
              <span className="truncate">{a.title}</span>
              <span className="wl-side-count">{a.count}</span>
            </button>
          ))}
        </div>
      </aside>

      {/* ---------- 右侧主区 ---------- */}
      <section className="min-w-0">
        <div className="flex items-center gap-3 mb-3">
          <div className="wl-search">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input placeholder="搜索单词或释义…" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
        </div>

        {notice && (
          <div className="rf-result" role="status">
            <span className="rf-result-icon"><Icon name="check" size={16} /></span>
            <span className="rf-result-text">
              已推送 {notice.done} 张卡到墨墨
              {notice.audioMissing > 0 ? `，其中 ${notice.audioMissing} 张没配上音频` : ""}。
            </span>
            <button type="button" className="rf-btn-text" onClick={() => setNotice(null)}>知道了</button>
          </div>
        )}

        {status === "pending" ? (
          <PendingCards
            articleKey={article}
            focusWordId={focusWordId}
            onTotal={setPendingTotal}
            onPushed={(r) => {
              // 全部推完：退出「待推送」，切到「已导出」并显示一行结果；还有没推的词就留在原地只显示结果
              if (r.remaining === 0) router.replace(`/words?status=done&pushed=${r.done}&missing=${r.audioMissing}`);
              else setNotice({ done: r.done, audioMissing: r.audioMissing });
            }}
          />
        ) : (
        <div className="wl-table">
          {/* 工具条：平时只有「选择 · 数量 · 排序」；选择模式下换成批量操作 */}
          <div className="wl-toolbar">
            {selectMode ? (
              <>
                <label className="wl-check" title={allChecked ? "取消全选" : "全选"}>
                  <input type="checkbox" checked={allChecked} onChange={toggleAll} aria-label="全选" />
                  <span />
                </label>
                <div className="wl-batch" role="group" aria-label="批量操作">
                  <span className="wl-batch-n">已选 {shownSelected.length} 个</span>
                  <button type="button" className="rf-btn-text" disabled={!shownSelected.length} onClick={() => batch("star")}>加星标</button>
                  <button type="button" className="rf-btn-text" disabled={!shownSelected.length} onClick={() => batch("unstar")}>取消星标</button>
                  <button type="button" className="rf-btn-text rf-btn-text-danger" disabled={!shownSelected.length} onClick={() => batch("delete")}>删除</button>
                  <button
                    type="button"
                    className="rf-btn-text"
                    onClick={() => {
                      setSelectMode(false);
                      setSelected(new Set());
                    }}
                  >
                    完成
                  </button>
                </div>
              </>
            ) : (
              <button type="button" className="rf-btn-text" onClick={() => setSelectMode(true)}>
                选择
              </button>
            )}
            <span className="wl-count">{shown.length} 个词</span>
            <select className="wl-sort" aria-label="排序" value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
              <option value="recent">最近查的</option>
              <option value="oldest">最早查的</option>
              <option value="alpha">字母顺序</option>
            </select>
          </div>

          {shown.length === 0 ? (
            <div className="duo-empty">
              <div className="duo-empty-icon"><Icon name="inbox" size={40} /></div>
              <p className="text-lg font-bold mb-2">这里没有词</p>
              <p className="text-sm text-ink-faint">换个筛选条件，或者去阅读器里点几个词</p>
              <Link href="/" className="duo-btn duo-btn-primary mt-5">
                去读一篇
              </Link>
            </div>
          ) : (
            // 「全部文章」视图：一篇文章一个分组标题（原来每行重复一列被截断的文章标题）；选了某篇文章就是平铺
            (article === ""
              ? groupByArticle(shown, (k) => (k === DELETED_KEY ? "已删除的文章" : (articleTitleOf.get(k ?? "") ?? "未归属文章")))
              : [{ key: article, title: "", items: shown }]
            ).map((g) => (
              <div key={g.key || "none"}>
                {g.title && (
                  <h3 className="wl-group-title">
                    {g.title}
                    <span className="wl-group-count">{g.items.length}</span>
                  </h3>
                )}
                <ul className="wl-list">
                  {g.items.map((w) => {
                    const c = w.contexts[0];
                    const open = openId === w.id;
                    return (
                      <li key={w.id} className={`wl-row${open ? " wl-row-open" : ""}${selected.has(w.id) ? " wl-row-checked" : ""}`}>
                        <div
                          className="wl-row-main"
                          onClick={() => setOpenId(open ? null : w.id)}
                          role="button"
                          tabIndex={0}
                          aria-expanded={open}
                          onKeyDown={(e) => {
                            if (e.target !== e.currentTarget) return;
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setOpenId(open ? null : w.id);
                            }
                          }}
                        >
                          {selectMode && (
                            <label className="wl-check" onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={selected.has(w.id)}
                                onChange={() => toggleOne(w.id)}
                                aria-label={`选择 ${w.displayForm}`}
                              />
                              <span />
                            </label>
                          )}

                          <div className="wl-row-body">
                            <div className="wl-row-head">
                              <b className="wl-word">{w.displayForm}</b>
                              <button
                                type="button"
                                className="wl-icon-btn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void speakWithDict(w.displayForm);
                                }}
                                aria-label="发音"
                                title="发音"
                              >
                                <SpeakerIcon />
                              </button>
                              <span className="wl-meaning">{w.meaning || "—"}</span>
                              {c?.via === "extension" && (
                                <span className="wl-tag" title={`通过浏览器插件在网页上记录${c.sourceUrl ? `：${c.sourceUrl}` : ""}`}>
                                  插件
                                </span>
                              )}
                              {w.exported.length > 0 && (
                                <span
                                  className="wl-tag wl-export-tag"
                                  title={w.exported.map((b) => `已导出到${b.app}：${b.cardTypes.join("、")}`).join("；")}
                                >
                                  已建卡
                                </span>
                              )}
                            </div>
                            <p className="wl-snippet">
                              {c && c.snippet.hit ? (
                                <>
                                  {c.snippet.before}
                                  <b>{c.snippet.hit}</b>
                                  {c.snippet.after}
                                </>
                              ) : (
                                <b>{w.displayForm}</b>
                              )}
                            </p>
                          </div>

                          <button
                            type="button"
                            className={`wl-star${w.starred ? " wl-star-on" : ""}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setStar([w.id], w.starred ? 0 : 1);
                            }}
                            aria-label={w.starred ? "取消星标" : "星标"}
                            title={w.starred ? "取消星标" : "星标"}
                          >
                            <Icon name="star" size={18} filled={Boolean(w.starred)} />
                          </button>
                        </div>

                        {open && (
                          <div className="wl-detail">
                            <div className="wl-detail-body">
                              <p className="wl-detail-meta">
                                {[
                                  w.phonetic ? `/${normalizePhonetic(w.phonetic)}/` : null,
                                  w.isPhrase ? "短语" : null,
                                  w.pos,
                                  ...w.exported.map((b) => `已建卡 · ${b.cardTypes.join("·")}`),
                                ]
                                  .filter(Boolean)
                                  .join(" · ") || "\u00a0"}
                              </p>
                              {/* 释义：AI 释义是 Markdown（标题/加粗/列表），与阅读页批注卡同一套渲染 */}
                              <div className="wl-trans">
                                <MarkdownText text={normalizeTranslation(w.translation)} />
                              </div>
                              {w.contexts.map((cx) => (
                                <figure key={cx.id} className="wl-quote">
                                  <p className="wl-quote-text">&ldquo;{cx.sentence}&rdquo;</p>
                                  <figcaption className="wl-quote-src">
                                    {cx.textDeleted ? "来自已删除的文章" : `${cx.via === "extension" ? "插件 · " : ""}来自 ${cx.textTitle}`}
                                    {(() => {
                                      const target = sourceTarget(cx);
                                      if (!target) return null;
                                      return target.external ? (
                                        <>
                                          {" · "}
                                          <a href={target.href} target="_blank" rel="noopener noreferrer">在原网页中打开 ↗</a>
                                        </>
                                      ) : (
                                        <>
                                          {" · "}
                                          <Link href={target.href}>跳到原文 →</Link>
                                        </>
                                      );
                                    })()}
                                  </figcaption>
                                </figure>
                              ))}
                              <div className="wl-detail-actions">
                                <button type="button" className="rf-btn-text rf-btn-text-danger" onClick={() => remove([w.id])} title="彻底删除">
                                  删除
                                </button>
                              </div>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          )}
        </div>
        )}
      </section>
    </div>
  );
}
