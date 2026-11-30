"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import type { CardStatus, TeacherNoteCard } from "@/lib/learner/cards-state";
import type { TeachingRules } from "@/lib/learner/teaching-rules";

type MilestoneItem = {
  id: string;
  kind: "mastered" | "lesson_review" | "weekly_plan";
  title: string;
  body: string;
  refId: string | null;
  createdAt: number;
};

type NotebookData = {
  level: { vocab: number | null; cefr: string | null } | null;
  rules: TeachingRules;
  legacyNote: string | null;
  readingSummary: { totalWords: number; completedTexts: number; streak: number };
  translateComfort?: { count: number; topDomains: string[]; topCefr: string | null };
  listeningSummary: { totalMinutes: number; weekMinutes: number; logCount: number; streak: number };
  cards: TeacherNoteCard[];
  milestones: MilestoneItem[];
  taxonomyLabels: Record<string, string>;
};

const CATEGORY_LABEL: Record<string, string> = {
  diagnosis: "薄弱病灶",
  pedagogy: "讲解偏好",
  interest: "兴趣领域",
  legacy: "历史笔记",
};

const CHANNEL_LABEL: Record<string, string> = {
  reading: "阅读",
  listening: "听力",
  general: "通用",
};

function fmtDate(ts: number): string {
  return new Date(ts).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

export default function NotebookClient() {
  const [data, setData] = useState<NotebookData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<"active" | "observing" | "archived">("active");
  const [organizing, setOrganizing] = useState(false);
  const [orgMsg, setOrgMsg] = useState("");

  const [adding, setAdding] = useState(false);
  const [newText, setNewText] = useState("");
  const [newChannel, setNewChannel] = useState<"general" | "reading" | "listening">("general");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/learner/notebook", { cache: "no-store" });
      if (!res.ok) throw new Error("加载档案本失败");
      setData(await res.json());
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function runOrganize() {
    setOrganizing(true);
    setOrgMsg("");
    try {
      const res = await fetch("/api/learner/organize-now", { method: "POST" });
      const r = await res.json();
      if (!res.ok || !r.ok) {
        setOrgMsg(r.skippedReason || r.error || "整理未执行");
      } else {
        setOrgMsg(
          `整理完成：规则预筛 ${r.ruleMatched} 条、AI 归因 ${r.aiDiagnosed} 条、更新卡片 ${r.savedCards} 张${
            r.addedMilestones ? `、新毕业里程碑 ${r.addedMilestones} 条` : ""
          }`,
        );
        await load();
      }
    } catch {
      setOrgMsg("网络异常，请稍后再试");
    } finally {
      setOrganizing(false);
    }
  }

  async function patchCard(
    cardId: string,
    patch: { pinned?: boolean; summary?: string; status?: CardStatus; userLocked?: boolean },
  ) {
    const res = await fetch(`/api/learner/cards/${encodeURIComponent(cardId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (res.ok) {
      setEditingId(null);
      await load();
    }
  }

  async function addCard() {
    const summary = newText.trim();
    if (!summary) return;
    const res = await fetch("/api/learner/cards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ summary, channel: newChannel, category: "pedagogy" }),
    });
    if (res.ok) {
      setNewText("");
      setAdding(false);
      setTab("active");
      await load();
    }
  }

  if (loading && !data) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-8">
        <p className="text-sm font-bold text-ink-faint">正在翻开老师档案本…</p>
      </main>
    );
  }

  if (error || !data) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-8">
        <div className="duo-card p-6">
          <p className="text-sm font-bold text-danger">{error || "无法读取档案本"}</p>
          <button type="button" className="duo-btn duo-btn-secondary mt-4" onClick={() => void load()}>
            重试
          </button>
        </div>
      </main>
    );
  }

  const activeCards = data.cards.filter((c) => c.status === "confirmed");
  const observingCards = data.cards.filter((c) => c.status === "observing");
  const archivedCards = data.cards.filter((c) => c.status === "mastered" || c.status === "dismissed");
  const visibleCards =
    tab === "active" ? activeCards : tab === "observing" ? observingCards : archivedCards;

  return (
    <main className="mx-auto max-w-4xl px-4 py-6 space-y-6">
      {/* 顶部标题与手动整理入口 */}
      <section className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold text-ink">一对一老师档案本</h1>
          <p className="mt-1 text-sm text-ink-soft">
            老师记录的薄弱病灶、讲解偏好与成长里程碑；你可以置顶、微调锁定或划掉任意一条。
          </p>
        </div>
        <button
          type="button"
          className="duo-btn duo-btn-primary"
          disabled={organizing}
          onClick={() => void runOrganize()}
        >
          {organizing ? "整理中…" : "请老师整理近期笔记"}
        </button>
      </section>

      {orgMsg && (
        <div className="rounded-xl border border-line bg-subtle px-4 py-3 text-sm font-bold text-ink">
          {orgMsg}
        </div>
      )}

      {/* L2 双维度能力地图 */}
      <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="duo-card p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-extrabold uppercase tracking-wide text-ink-faint">阅读水位（L2）</h2>
            {data.level?.cefr && <span className="duo-badge duo-badge-success">{data.level.cefr}</span>}
          </div>
          <p
            className="mt-2 text-2xl font-extrabold text-ink"
            title="按你近期查词词频的第 20 百分位（P20）估算，不花 AI 费用"
          >
            {data.level?.vocab ? `约 ${data.level.vocab.toLocaleString()} 词` : "积累中"}
          </p>
          <p className="mt-2 text-xs text-ink-soft">
            累计完读 {data.readingSummary.totalWords.toLocaleString()} 词 · {data.readingSummary.completedTexts} 篇 · 连续{" "}
            {data.readingSummary.streak} 天
          </p>
          {data.translateComfort && data.translateComfort.count > 0 && (
            <p className="mt-1 text-xs text-ink-faint">
              插件双语观测（近 30 天）：开启 {data.translateComfort.count} 次
              {data.translateComfort.topCefr ? ` · 常见 ${data.translateComfort.topCefr}` : ""}
              {data.translateComfort.topDomains.length ? ` · ${data.translateComfort.topDomains.join(" / ")}` : ""}
            </p>
          )}
        </div>

        <div className="duo-card p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-extrabold uppercase tracking-wide text-ink-faint">听力水位（L2）</h2>
            <Link href="/stats?tab=listening" className="text-xs font-bold text-brand-edge hover:underline">
              去记录听力 →
            </Link>
          </div>
          <p className="mt-2 text-2xl font-extrabold text-ink">
            {data.listeningSummary.totalMinutes} 分钟
          </p>
          <p className="mt-2 text-xs text-ink-soft">
            本周 {data.listeningSummary.weekMinutes} 分钟 · 累计 {data.listeningSummary.logCount} 次记录 · 连续{" "}
            {data.listeningSummary.streak} 天
          </p>
        </div>
      </section>

      {/* L3 老师结构化观察卡 */}
      <section className="duo-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={`duo-btn ${tab === "active" ? "duo-btn-primary" : "duo-btn-secondary"}`}
              onClick={() => setTab("active")}
            >
              活跃观察 ({activeCards.length})
            </button>
            <button
              type="button"
              className={`duo-btn ${tab === "observing" ? "duo-btn-primary" : "duo-btn-secondary"}`}
              onClick={() => setTab("observing")}
            >
              观察中 ({observingCards.length})
            </button>
            <button
              type="button"
              className={`duo-btn ${tab === "archived" ? "duo-btn-primary" : "duo-btn-secondary"}`}
              onClick={() => setTab("archived")}
            >
              已归档 ({archivedCards.length})
            </button>
          </div>
          <button
            type="button"
            className="duo-btn duo-btn-secondary"
            onClick={() => setAdding((v) => !v)}
          >
            {adding ? "收起" : "+ 补充一条观察"}
          </button>
        </div>

        {adding && (
          <div className="rounded-xl border border-line bg-subtle p-4 space-y-3">
            <textarea
              className="w-full rounded-xl border border-line bg-surface p-3 text-sm text-ink"
              rows={2}
              maxLength={160}
              placeholder="例如：遇到熟词僻义时希望先对比常见本义，再用一句话说明引申画面"
              value={newText}
              onChange={(e) => setNewText(e.target.value)}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold text-ink-soft">
                <span>适用场景：</span>
                {(["general", "reading", "listening"] as const).map((ch) => (
                  <button
                    key={ch}
                    type="button"
                    className={`rounded-lg px-2 py-1 border ${
                      newChannel === ch ? "border-brand bg-brand-soft text-brand-edge" : "border-line bg-surface"
                    }`}
                    onClick={() => setNewChannel(ch)}
                  >
                    {CHANNEL_LABEL[ch]}
                  </button>
                ))}
              </div>
              <button type="button" className="duo-btn duo-btn-primary" onClick={() => void addCard()}>
                保存并锁定
              </button>
            </div>
          </div>
        )}

        {visibleCards.length === 0 ? (
          <p className="py-6 text-center text-sm text-ink-faint">
            {tab === "active"
              ? "暂时还没有已确认的活跃观察卡——多读几篇或点上方「请老师整理近期笔记」即可生成。"
              : "当前分类下暂无卡片。"}
          </p>
        ) : (
          <div className="space-y-3">
            {visibleCards.map((card) => {
              const isEditing = editingId === card.id;
              const diagLabel = card.diagnosisId ? data.taxonomyLabels[card.diagnosisId] : null;
              return (
                <article
                  key={card.id}
                  className="rounded-xl border border-line bg-surface p-4 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="duo-badge">{CATEGORY_LABEL[card.category] ?? card.category}</span>
                      <span className="duo-badge">{CHANNEL_LABEL[card.channel] ?? card.channel}</span>
                      {diagLabel && <span className="font-extrabold text-brand-edge">{diagLabel}</span>}
                      {card.pinned && <span className="duo-badge duo-badge-success">已置顶</span>}
                      {card.userLocked && <span className="duo-badge">已锁定</span>}
                    </div>
                    <span className="text-xs text-ink-faint">
                      记录 {card.evidenceCount} 次 · 更新于 {fmtDate(card.updatedAt)}
                    </span>
                  </div>

                  {isEditing ? (
                    <div className="space-y-2">
                      <textarea
                        className="w-full rounded-xl border border-line bg-subtle p-2 text-sm text-ink"
                        rows={2}
                        maxLength={160}
                        value={editText}
                        onChange={(e) => setEditText(e.target.value)}
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          className="duo-btn duo-btn-primary"
                          onClick={() => void patchCard(card.id, { summary: editText, userLocked: true })}
                        >
                          保存并锁定
                        </button>
                        <button
                          type="button"
                          className="duo-btn duo-btn-secondary"
                          onClick={() => setEditingId(null)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="text-sm font-semibold text-ink leading-relaxed">{card.summary}</p>
                  )}

                  {card.evidences.length > 0 && (
                    <details className="text-xs text-ink-soft">
                      <summary className="cursor-pointer font-bold text-ink-faint">
                        查看 {card.evidences.length} 条原句证据
                      </summary>
                      <ul className="mt-2 space-y-1 pl-3 border-l-2 border-line">
                        {card.evidences.map((ev, idx) => (
                          <li key={idx}>
                            <span className="font-bold text-ink">{ev.quote}</span>
                            {ev.textTitle ? `（《${ev.textTitle}》）` : ""}：{ev.sentence}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}

                  {!isEditing && (
                    <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                      <button
                        type="button"
                        className="rounded-lg border border-line px-2 py-1 font-bold text-ink-soft hover:text-ink"
                        onClick={() => void patchCard(card.id, { pinned: !card.pinned })}
                      >
                        {card.pinned ? "取消置顶" : "置顶"}
                      </button>
                      <button
                        type="button"
                        className="rounded-lg border border-line px-2 py-1 font-bold text-ink-soft hover:text-ink"
                        onClick={() => {
                          setEditingId(card.id);
                          setEditText(card.summary);
                        }}
                      >
                        微调锁定
                      </button>
                      {card.status !== "mastered" && (
                        <button
                          type="button"
                          className="rounded-lg border border-line px-2 py-1 font-bold text-brand-edge"
                          onClick={() => void patchCard(card.id, { status: "mastered" })}
                        >
                          标为已掌握
                        </button>
                      )}
                      {card.status !== "dismissed" ? (
                        <button
                          type="button"
                          className="rounded-lg border border-line px-2 py-1 font-bold text-ink-faint hover:text-danger"
                          onClick={() => void patchCard(card.id, { status: "dismissed" })}
                        >
                          划掉
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="rounded-lg border border-line px-2 py-1 font-bold text-ink-soft hover:text-ink"
                          onClick={() => void patchCard(card.id, { status: "confirmed" })}
                        >
                          恢复活跃
                        </button>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* L5 学生教学红线 */}
      <section className="duo-card p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-extrabold text-ink">我的教学红线（L5 · 最高优先级）</h2>
          <span className="text-xs text-ink-faint">可在右上角「设置 → AI 眼中的你」编辑</span>
        </div>
        {data.rules.can.length === 0 && data.rules.cannot.length === 0 ? (
          <p className="text-sm text-ink-faint">暂未写下明确教学红线。</p>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 text-sm">
            {data.rules.can.length > 0 && (
              <div className="rounded-xl bg-subtle p-3">
                <p className="text-xs font-extrabold text-brand-edge">希望老师做的</p>
                <ul className="mt-1 list-disc pl-4 space-y-1 text-ink">
                  {data.rules.can.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </div>
            )}
            {data.rules.cannot.length > 0 && (
              <div className="rounded-xl bg-subtle p-3">
                <p className="text-xs font-extrabold text-danger">不希望老师做的</p>
                <ul className="mt-1 list-disc pl-4 space-y-1 text-ink">
                  {data.rules.cannot.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>

      {/* L4 成长纪念册 & 课后点评 */}
      <section className="duo-card p-5 space-y-3">
        <h2 className="text-base font-extrabold text-ink">成长纪念册 & 课后点评（L4）</h2>
        {data.milestones.length === 0 ? (
          <p className="text-sm text-ink-faint">
            当某项薄弱点被攻克，或者你在文章读完后点「请老师点评」，记录都会沉淀在这里。
          </p>
        ) : (
          <div className="space-y-3">
            {data.milestones.map((m) => (
              <div key={m.id} className="rounded-xl border border-line bg-subtle p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-extrabold text-ink">{m.title}</span>
                  <span className="text-xs text-ink-faint">{fmtDate(m.createdAt)}</span>
                </div>
                <p className="mt-1 text-sm text-ink-soft leading-relaxed">{m.body}</p>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 兼容展示旧 500 字老师笔记 */}
      {data.legacyNote && (
        <details className="duo-card p-4 text-sm">
          <summary className="cursor-pointer font-bold text-ink-faint">
            查看早期老师总结笔记（兼容保留）
          </summary>
          <p className="mt-2 text-ink-soft leading-relaxed">{data.legacyNote}</p>
        </details>
      )}
    </main>
  );
}
