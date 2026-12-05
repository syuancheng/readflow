"use client";

import { useCallback, useEffect, useState } from "react";
import { normalizeQuestion } from "@/lib/quick-questions";

export type QuickQuestion = { id: string; text: string };

// 整个页面共用一份：AskComposer / ChatTurn / SettingsDialog 之间实时同步，不重复请求
let cache: QuickQuestion[] | null = null;
let inflight: Promise<QuickQuestion[] | null> | null = null;
const listeners = new Set<(next: QuickQuestion[]) => void>();

function publish(next: QuickQuestion[]) {
  cache = next;
  for (const fn of listeners) fn(next);
}

async function fetchQuickQuestions(): Promise<QuickQuestion[] | null> {
  if (cache) return cache;
  if (!inflight) {
    inflight = fetch("/api/quick-questions")
      .then(async (res) => {
        if (!res.ok) return null;
        const data = (await res.json()) as { items?: QuickQuestion[] };
        const list = data.items ?? [];
        publish(list);
        return list;
      })
      .catch(() => null)
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/**
 * 用户自己的常用问题（P44 + 对齐插件常用提问体验）。
 * 页面内多处调用共享同一份缓存，新增/删除会实时同步到对话框、气泡和设置弹窗。
 */
export function useQuickQuestions(opts?: { autoLoad?: boolean }) {
  const autoLoad = opts?.autoLoad ?? false;
  const [items, setItems] = useState<QuickQuestion[]>(cache ?? []);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const onChange = (next: QuickQuestion[]) => setItems(next);
    listeners.add(onChange);
    if (cache) setItems(cache);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  const load = useCallback(async () => {
    if (cache) {
      setItems(cache);
      return;
    }
    setLoading(true);
    try {
      await fetchQuickQuestions();
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (autoLoad && !cache) void load();
  }, [autoLoad, load]);

  const has = useCallback(
    (text: string) => {
      const normalized = normalizeQuestion(text)?.toLowerCase();
      if (!normalized) return false;
      return items.some((q) => q.text.trim().toLowerCase() === normalized);
    },
    [items],
  );

  /** 返回 null 表示成功，否则是失败原因 */
  const add = useCallback(async (text: string): Promise<string | null> => {
    const trimmed = text.trim();
    if (!trimmed) return "请先输入常用提问";
    try {
      const res = await fetch("/api/quick-questions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: trimmed }),
      });
      const data = (await res.json().catch(() => null)) as { item?: QuickQuestion; error?: string } | null;
      if (!res.ok || !data?.item) return data?.error ?? "没存上，稍后再试";
      const prev = cache ?? [];
      if (prev.some((q) => q.id === data.item!.id)) {
        publish(prev);
      } else {
        publish([...prev, data.item]);
      }
      return null;
    } catch {
      return "网络不通，稍后再试";
    }
  }, []);

  const remove = useCallback(async (id: string): Promise<void> => {
    const before = cache ?? [];
    publish(before.filter((q) => q.id !== id)); // 先从界面拿掉
    try {
      const res = await fetch(`/api/quick-questions/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) publish(before); // 没删成就放回来
    } catch {
      publish(before);
    }
  }, []);

  return { items, loading, load, has, add, remove };
}
