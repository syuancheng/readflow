/* ReadFlow 插件 · Service Worker
 * 词表同步与所有后端请求都在这里发：扩展发请求不走网页的 CORS，
 * 也便于统一加重试、统一带 Token。
 */
"use strict";

const DEFAULTS = {
  serverUrl: "http://127.0.0.1:3000",
  token: "",
  enabled: true,
  language: "en",
  mode: "learn", // "learn" | "translate"
  translateStyle: "default", // "default" | "tech" | "casual"
  bilingual: true,
  translateDisplay: "wavy", // "wavy" | "muted" | "hover"
  quickPrompts: null, // null = 使用内置默认常用提问；数组 = 用户自定义列表
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getConfig() {
  const stored = await chrome.storage.sync.get(DEFAULTS);
  return { ...DEFAULTS, ...stored, serverUrl: String(stored.serverUrl || DEFAULTS.serverUrl).replace(/\/+$/, "") };
}

async function setConfig(patch) {
  const next = { ...(await getConfig()), ...patch };
  next.serverUrl = String(next.serverUrl || DEFAULTS.serverUrl).replace(/\/+$/, "");
  await chrome.storage.sync.set(next);
  return next;
}

/** 服务器的错误响应是 { ok:false, error }，取出 error 给人看；绝不把 HTML 源码塞给前端 */
function errorText(text, status) {
  try {
    const data = JSON.parse(text);
    if (data && typeof data.error === "string" && data.error) return data.error.slice(0, 160);
  } catch {
    /* 不是 JSON */
  }
  const s = String(text || "").trim();
  if (/^<!doctype|^<html|<head>|<link\s+rel=/i.test(s) || s.includes("__next_error__")) {
    if (status === 404) return "接口不存在（HTTP 404）：请确认 ReadFlow 服务端已更新并重启到最新版";
    if (status === 401) return "未登录或插件 Token 无效（HTTP 401）";
    if (status >= 500) return `服务端异常（HTTP ${status}），请检查 ReadFlow 服务日志`;
    return `服务返回了非预期页面（HTTP ${status}）`;
  }
  if (status === 429) return (s ? s.slice(0, 140) : "") || "请求过于频繁或模型额度已用完（HTTP 429）";
  if (status === 401) return (s ? s.slice(0, 140) : "") || "插件 Token 无效或登录已过期（HTTP 401）";
  if (status === 502 || status === 503 || status === 504) {
    return (s ? s.slice(0, 140) : "") || `上游模型繁忙或响应超时（HTTP ${status}）`;
  }
  return (s ? s.slice(0, 140) : "") || `HTTP ${status}`;
}

/** 网络失败 / 限流 / 网关错误自动重试；401/400 不重试 */
async function retryFetch(url, init = {}, attempts = 3, timeoutMs = 20_000) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return res;
      const status = res.status;
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        const text = await res.text().catch(() => "");
        throw Object.assign(new Error(errorText(text, status)), { status, noRetry: true });
      }
      throw Object.assign(new Error(`HTTP ${status}`), { status });
    } catch (err) {
      lastError = err;
      if (err.noRetry || i === attempts - 1) throw err;
      await sleep(600 * 2 ** i + Math.random() * 200);
    }
  }
  throw lastError;
}

function authHeaders(config, extra = {}) {
  return { "x-readflow-token": config.token || "", ...extra };
}

/** 拉词表，成功写缓存；失败保留上次缓存并返回错误，不让页面丢失高亮 */
async function syncWords() {
  const config = await getConfig();
  if (!config.token) {
    await chrome.storage.local.set({ syncError: "还没填插件 Token" });
    return { ok: false, error: "还没填插件 Token" };
  }
  try {
    const res = await retryFetch(`${config.serverUrl}/api/extension/words`, {
      headers: authHeaders(config),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "词表返回异常");
    await chrome.storage.local.set({
      words: data.words || [],
      syncedAt: Date.now(),
      syncError: "",
    });
    return { ok: true, count: (data.words || []).length, syncedAt: Date.now() };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await chrome.storage.local.set({ syncError: error });
    return { ok: false, error };
  }
}

async function getState() {
  const [config, cache] = await Promise.all([
    getConfig(),
    chrome.storage.local.get({ words: [], syncedAt: 0, syncError: "" }),
  ]);
  return {
    config,
    words: cache.words || [],
    syncedAt: cache.syncedAt,
    syncError: cache.syncError,
    count: (cache.words || []).length,
  };
}

/** 通用后端请求（词典 / AI 释义 / 收词），统一带 Token 与重试 */
async function apiRequest({ path, method = "GET", body, raw = false }, attempts = 3) {
  const config = await getConfig();
  const init = {
    method,
    headers: authHeaders(config, body ? { "Content-Type": "application/json" } : {}),
    ...(body ? { body: JSON.stringify(body) } : {}),
  };
  const res = await retryFetch(`${config.serverUrl}${path}`, init, attempts);
  if (raw) return { text: await res.text() };
  const text = await res.text();
  try {
    return { json: JSON.parse(text) };
  } catch {
    return { text };
  }
}

/* ---------------- 导入当前网页（P30） ----------------
 * 服务器可能访问不到国外网站，但浏览器打得开：由插件把已经渲染好的页面交给服务器，
 * 服务器不联网，走和「URL 导入」完全相同的解析。
 */

const MAX_HTML = 5 * 1024 * 1024;
const MAX_MARKDOWN = 2 * 1024 * 1024;

/**
 * 在网页里执行：复制一份页面，去掉脚本 / 样式 / 插件自己画的高亮，补全懒加载图片，
 * 返回精简后的 HTML 和站点声明的官方 Markdown 地址。
 * 注意：这个函数会被序列化后注入页面，不能引用外部变量。
 */
function snapshotPage() {
  const abs = (u) => {
    try {
      return new URL(u, location.href).href;
    } catch {
      return "";
    }
  };
  const mdHref = document.querySelector('link[rel~="alternate"][type="text/markdown"]')?.getAttribute("href");
  const root = document.documentElement.cloneNode(true);

  // 插件自己的工具条 / 卡片，以及高亮上方的中文释义小标签、双语译文块，都不能混进正文
  root.querySelectorAll("#rf-ext-host, .rf-gloss, .rf-tr-block").forEach((n) => n.remove());
  root.querySelectorAll(".rf-hl").forEach((n) => n.replaceWith(...n.childNodes));

  root
    .querySelectorAll('script, style, noscript, template, iframe, canvas, video, audio, object, embed, link[rel="stylesheet"], link[rel="preload"], link[rel="modulepreload"]')
    .forEach((n) => n.remove());
  // 装饰性 SVG 图标很占体积；正文配图一般是 <img>
  root.querySelectorAll("svg").forEach((n) => n.remove());

  // 懒加载图片：真实地址常在 data-src / data-srcset 里，src 只是占位
  root.querySelectorAll("img").forEach((img) => {
    const cur = img.getAttribute("src") || "";
    const lazy =
      img.getAttribute("data-src") ||
      img.getAttribute("data-original") ||
      img.getAttribute("data-lazy-src") ||
      (img.getAttribute("data-srcset") || img.getAttribute("srcset") || "").split(",")[0].trim().split(/\s+/)[0];
    const src = !cur || cur.startsWith("data:") ? lazy : cur;
    if (src) img.setAttribute("src", abs(src));
    img.removeAttribute("srcset");
    img.removeAttribute("data-srcset");
  });

  return {
    url: location.href,
    title: document.title,
    html: "<!doctype html>\n" + root.outerHTML,
    markdownUrl: mdHref ? abs(mdHref) : null,
  };
}

/** 站点声明的官方 Markdown（Mintlify 等文档站都有）：保真度最高，拿不到就算了 */
async function fetchMarkdown(url) {
  try {
    const res = await fetch(url, {
      headers: { accept: "text/markdown,text/plain,*/*;q=0.8" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("markdown") && !ct.includes("text/plain")) return null;
    const body = await res.text();
    return body.trim() && body.length <= MAX_MARKDOWN ? body : null;
  } catch {
    return null;
  }
}

/** 要导入的标签页：显式给了 tabId 用它，否则用当前窗口的活动标签页 */
async function targetTab(tabId) {
  if (tabId) return chrome.tabs.get(tabId);
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

async function importTab({ tabId, force = false } = {}) {
  const config = await getConfig();
  if (!config.token) throw new Error("还没填插件 Token：在下面的设置里填好并保存");

  const tab = await targetTab(tabId);
  if (!tab?.id || !/^https?:/i.test(tab.url || "")) {
    throw new Error("这个页面不能导入：只支持普通的 http / https 网页");
  }

  let page;
  try {
    const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: snapshotPage });
    page = injected?.result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`读取页面失败：${msg}（浏览器自带页面、扩展商店不允许读取）`);
  }
  if (!page?.html) throw new Error("没有读到页面内容，刷新页面后再试");
  if (page.html.length > MAX_HTML) throw new Error("页面太大了（超过 5MB），可以复制正文用「粘贴」导入");

  const markdown = page.markdownUrl ? await fetchMarkdown(page.markdownUrl) : null;

  const res = await retryFetch(
    `${config.serverUrl}/api/extension/import`,
    {
      method: "POST",
      headers: authHeaders(config, { "Content-Type": "application/json" }),
      body: JSON.stringify({ url: page.url, title: page.title, html: page.html, markdown, force }),
    },
    // 导入不是幂等操作：超时后服务器可能其实已经建好了文章，自动重试会导入出好几份
    // （P30 实测）。所以只发一次、给足时间，失败让用户自己决定要不要再点。
    1,
    90_000,
  );
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "导入失败");
  return { ...data, readUrl: `${config.serverUrl}${data.readPath}`, usedMarkdown: Boolean(markdown) };
}

/** 配置「按标签页独立」侧边栏：仅在安装/浏览器启动时初始化，绝不在每次 Service Worker 唤醒时重复重置 */
function configurePerTabSidePanel() {
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  }
  if (chrome.sidePanel?.setOptions) {
    chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  }
}

chrome.runtime.onStartup?.addListener(() => {
  configurePerTabSidePanel();
});

chrome.action?.onClicked?.addListener((tab) => {
  if (tab?.id == null || !chrome.sidePanel?.open) return;
  chrome.sidePanel.setOptions({ tabId: tab.id, path: "src/sidepanel.html", enabled: true }).catch(() => {});
  chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
});

async function sendToTab(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    return null;
  }
}

/** 获取当前活动标签页元数据 + 本页命中旧词 / 本页新收词（P64） */
async function getTabSummary({ tabId } = {}) {
  const tab = await targetTab(tabId);
  if (!tab?.id) {
    return {
      tab: null,
      importable: false,
      reason: "未找到当前标签页",
      matchedWords: [],
      sessionWords: [],
      onOwnSite: false,
      contentReady: false,
    };
  }
  const url = tab.url || "";
  const importable = /^https?:/i.test(url);
  let host = "";
  if (importable) {
    try {
      host = new URL(url).host;
    } catch {
      host = "";
    }
  }
  const base = {
    tab: { id: tab.id, title: tab.title || url || "当前页面", url, host },
    importable,
    reason: importable ? "" : "浏览器内置页面不支持读取与高亮，打开任意英文网页试试",
    matchedWords: [],
    sessionWords: [],
    onOwnSite: false,
    contentReady: false,
  };
  if (!importable) return base;

  const summary = await sendToTab(tab.id, { type: "rf:pageSummary" });
  if (!summary) return base;
  return {
    ...base,
    contentReady: true,
    matchedWords: Array.isArray(summary.matchedWords) ? summary.matchedWords : [],
    sessionWords: Array.isArray(summary.sessionWords) ? summary.sessionWords : [],
    onOwnSite: Boolean(summary.onOwnSite),
    translating: Boolean(summary.translating),
  };
}

/** P66：按标签页实时追踪 Chrome Side Panel 是否处于打开状态（tabId -> 连接数） */
const openSidePanelTabCounts = new Map();

/** 标签页关闭时清理该页的临时对话缓存，避免残留 */
chrome.tabs?.onRemoved?.addListener((tabId) => {
  openSidePanelTabCounts.delete(tabId);
  const store = chrome.storage?.session || chrome.storage?.local;
  store?.remove?.(`rfTabSession_${tabId}`)?.catch?.(() => {});
});

/** 正在轮询中的制卡任务（按 contextId 去重） */
const cardPollers = new Set();

async function broadcastCardStatus(payload, preferredTabId) {
  try {
    chrome.runtime.sendMessage(payload, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    /* 忽略 */
  }
  try {
    const tab = await targetTab(preferredTabId);
    if (tab?.id) await sendToTab(tab.id, payload);
  } catch {
    /* 忽略 */
  }
}

/** 后台轮询制卡状态：切走/关掉浮卡也不中断，完成后向侧边栏与网页广播通知 */
function startCardPolling(contextId, word, tabId) {
  if (!contextId || cardPollers.has(contextId)) return;
  cardPollers.add(contextId);
  (async () => {
    try {
      const config = await getConfig();
      const viewUrl = `${config.serverUrl}/words?status=pending`;
      for (let i = 0; i < 40; i++) {
        await sleep(2500);
        let st = null;
        try {
          const r = await apiRequest(
            { path: `/api/extension/cards/state?contextId=${encodeURIComponent(contextId)}` },
            1,
          );
          st = r?.json ?? null;
        } catch {
          continue;
        }
        const status = st?.state || st?.status;
        if (status === "ready" || status === "pushed" || status === "failed") {
          const cardCount = Number(st?.count ?? st?.cardCount ?? 0) || 0;
          await broadcastCardStatus(
            {
              type: "rf:cardStatusUpdated",
              tabId: tabId ?? null,
              contextId,
              word: word || "",
              status,
              cardCount,
              error: st?.error || "",
              viewUrl,
            },
            tabId,
          );
          return;
        }
      }
    } finally {
      cardPollers.delete(contextId);
    }
  })();
}

chrome.runtime.onInstalled.addListener(async () => {
  configurePerTabSidePanel();
  await setConfig({});
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Chrome MV3 硬性要求：chrome.sidePanel.open() 必须在用户手势触发的同步调用栈里执行，
  // 绝不能在任何 await 之后调用，否则会报 "may only be called in response to a user gesture"。
  if (msg?.type === "rf:openSidePanel") {
    const tabId = _sender?.tab?.id;
    const handoff = msg.handoff ? { ...msg.handoff, tabId } : null;
    if (handoff) {
      chrome.storage.local.set({ pendingSidePanelHandoff: { ...handoff, at: Date.now() } }).catch(() => {});
    }
    if (chrome.sidePanel?.open && tabId != null) {
      chrome.sidePanel.setOptions({ tabId, path: "src/sidepanel.html", enabled: true }).catch(() => {});
      chrome.sidePanel
        .open({ tabId })
        .then(() => {
          if (handoff) {
            chrome.runtime.sendMessage({ type: "rf:sidePanelHandoff", handoff }, () => {
              void chrome.runtime.lastError;
            });
          }
          sendResponse({ ok: true, result: { ok: true } });
        })
        .catch((err) => {
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
        });
      return true;
    }
    sendResponse({ ok: false, error: "当前浏览器不支持 Side Panel 或无法定位标签页" });
    return false;
  }

  (async () => {
    switch (msg?.type) {
      case "rf:getState":
        return getState();
      case "rf:setConfig":
        await setConfig(msg.patch || {});
        return getState();
      case "rf:sync":
        await syncWords();
        return getState();
      case "rf:api":
        return apiRequest(msg.payload || {});
      case "rf:record":
        // 按锚点幂等，超时可以安全重试一次
        return apiRequest({ path: "/api/extension/record", method: "POST", body: msg.body || {} }, 2);
      case "rf:unrecord": {
        const q = new URLSearchParams({
          wordId: String(msg.wordId || ""),
          contextId: String(msg.contextId || ""),
        });
        // 删除不是幂等操作（重试时第二条会拿到 404），只发一次
        return apiRequest({ path: `/api/extension/record?${q}`, method: "DELETE" }, 1);
      }
      case "rf:gloss":
        // 覆盖写，重试幂等
        return apiRequest({ path: "/api/extension/gloss", method: "POST", body: msg.body || {} });
      case "rf:word":
        return apiRequest({ path: `/api/extension/word/${encodeURIComponent(String(msg.id || ""))}` });
      case "rf:feedback":
        // 覆盖写入，重试幂等（同一段讲解只能反馈一次，可以改选）
        return apiRequest({ path: "/api/extension/feedback", method: "POST", body: msg.body || {} }, 2);
      case "rf:cardGenerate": {
        const contextId = String(msg.contextId || "").trim();
        if (!contextId) return { ok: false, error: "缺少 contextId" };
        const res = await apiRequest(
          {
            path: "/api/extension/cards/generate",
            method: "POST",
            body: {
              contextId,
              ...(msg.answerId ? { answerId: msg.answerId } : {}),
              ...(msg.force === true ? { force: true } : {}),
            },
          },
          1,
        );
        const data = res?.json ?? {};
        if (data?.ok !== false) {
          startCardPolling(contextId, String(msg.word || ""), msg.tabId ?? _sender?.tab?.id);
        }
        return data;
      }
      case "rf:cardState": {
        const contextId = String(msg.contextId || "").trim();
        if (!contextId) return { status: "none" };
        const res = await apiRequest(
          { path: `/api/extension/cards/state?contextId=${encodeURIComponent(contextId)}` },
          1,
        );
        return res?.json ?? { status: "none" };
      }
      case "rf:openReadflow": {
        const config = await getConfig();
        // 只允许打开 ReadFlow 自己的页面（网页里的 content script 也能发这个消息）
        const url = typeof msg.url === "string" && msg.url.startsWith(`${config.serverUrl}/`) ? msg.url : config.serverUrl;
        await chrome.tabs.create({ url });
        return { ok: true };
      }
      case "rf:importTab":
        return importTab({ tabId: msg.tabId, force: msg.force === true });
      case "rf:getTabSummary":
        return getTabSummary({ tabId: msg.tabId });
      case "rf:scrollToWord": {
        const tab = await targetTab(msg.tabId);
        if (!tab?.id) return { ok: false, error: "未找到当前标签页" };
        const r = await sendToTab(tab.id, {
          type: "rf:scrollToWord",
          wordId: msg.wordId,
          text: msg.text,
          openCard: msg.openCard !== false,
        });
        return r || { ok: false, error: "当前页面尚未加载插件脚本，刷新页面后再试" };
      }
      case "rf:openSidePanel": {
        const tab = await targetTab(msg.tabId);
        if (chrome.sidePanel?.open && tab?.windowId != null) {
          await chrome.sidePanel.open({ windowId: tab.windowId });
          return { ok: true };
        }
        return { ok: false, error: "当前浏览器不支持 Side Panel" };
      }
      case "rf:isSidePanelOpen": {
        const tabId = msg.tabId ?? _sender?.tab?.id ?? null;
        if (tabId == null) return { open: false };
        // 直接实时 ping 打开中的侧边栏页面（侧边栏打开时 JS 永不休眠，<2ms 响应，100% 精准到当前 tabId）
        const pingOpen = await new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              resolve(false);
            }
          }, 150);
          try {
            chrome.runtime.sendMessage({ type: "rf:pingSidePanel", tabId }, (res) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (chrome.runtime.lastError) return resolve(false);
              resolve(Boolean(res?.open));
            });
          } catch {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(false);
            }
          }
        });
        return { open: pingOpen };
      }
      case "rf:translate":
        return apiRequest({ path: "/api/extension/translate", method: "POST", body: msg.body || {} }, 2);
      case "rf:observeTranslate":
        return apiRequest({ path: "/api/extension/observe", method: "POST", body: msg.body || {} }, 1);
      case "rf:getPageText": {
        const tab = await targetTab(msg.tabId);
        if (!tab?.id) return { ok: false, error: "未找到当前标签页" };
        const r = await sendToTab(tab.id, { type: "rf:extractPageText" });
        return r || { url: tab.url || "", title: tab.title || "", text: "" };
      }
      case "rf:togglePageTranslate": {
        const tab = await targetTab(msg.tabId);
        if (!tab?.id) return { ok: false, error: "未找到当前标签页" };
        const r = await sendToTab(tab.id, {
          type: "rf:togglePageTranslate",
          active: msg.active,
          style: msg.style,
          bilingual: msg.bilingual,
          display: msg.display,
        });
        return r || { ok: false, error: "当前页面未加载插件脚本，刷新页面后再试" };
      }
      default:
        return { ok: false, error: "未知消息" };
    }
  })()
    .then((result) => sendResponse({ ok: true, result }))
    .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  return true; // 异步 sendResponse
});

/* ---------------- 流式 AI 释义（P31 §5.5） ----------------
 * rf:api 会等整个响应读完才返回，看不到逐字显示，所以流式请求单独用 port：
 * 每收到一块就 postMessage 给 content script；content 断开 port 时立刻 abort 上游，
 * 避免用户切到别的词后旧请求还在烧 token。
 */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "rf:sidepanelPresence" || port.name.startsWith("rf:sidepanelPresence:")) {
    const rawId = port.name.includes(":") ? Number(port.name.split(":")[2]) : NaN;
    const tabId = Number.isFinite(rawId) ? rawId : null;
    if (tabId != null) {
      openSidePanelTabCounts.set(tabId, (openSidePanelTabCounts.get(tabId) || 0) + 1);
      port.onDisconnect.addListener(() => {
        const next = Math.max(0, (openSidePanelTabCounts.get(tabId) || 1) - 1);
        if (next === 0) openSidePanelTabCounts.delete(tabId);
        else openSidePanelTabCounts.set(tabId, next);
      });
    }
    return;
  }
  if (port.name !== "rf:explainStream" && port.name !== "rf:pageChatStream") return;
  const endpoint = port.name === "rf:pageChatStream" ? "/api/extension/page-chat" : "/api/extension/explain";
  let controller = null;
  let closed = false;
  let keepAlive = null;
  const clearKeepAlive = () => {
    if (keepAlive) {
      clearInterval(keepAlive);
      keepAlive = null;
    }
  };

  port.onDisconnect.addListener(() => {
    closed = true;
    clearKeepAlive();
    controller?.abort();
  });

  port.onMessage.addListener(async (msg) => {
    if (msg?.type !== "start") return;
    controller = new AbortController();
    // 每 15 秒发一次空心跳，防止等待慢模型思考超过 30 秒时 Chrome MV3 回收 Service Worker
    clearKeepAlive();
    keepAlive = setInterval(() => {
      if (closed) return clearKeepAlive();
      try {
        port.postMessage({ ping: true });
      } catch {
        clearKeepAlive();
      }
    }, 15_000);
    try {
      const config = await getConfig();
      const res = await fetch(`${config.serverUrl}${endpoint}`, {
        method: "POST",
        headers: authHeaders(config, { "Content-Type": "application/json" }),
        body: JSON.stringify(msg.body || {}),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        port.postMessage({ error: errorText(text, res.status) });
        return;
      }
      // P32：响应头先给 content script，反馈行靠这个 id 定位「这段回答」
      const answerId = res.headers.get("X-RF-Answer-Id");
      if (answerId) port.postMessage({ answerId });
      if (!res.body) {
        port.postMessage({ error: "浏览器不支持流式响应，请升级 Chrome" });
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (closed) {
          controller.abort();
          return;
        }
        port.postMessage({ chunk: decoder.decode(value, { stream: true }) });
      }
      port.postMessage({ done: true });
    } catch (err) {
      if (closed || err?.name === "AbortError") return;
      const raw = err instanceof Error ? err.message : String(err);
      const friendly = /Failed to fetch|NetworkError/i.test(raw)
        ? "无法连接 ReadFlow 服务，请检查网络或服务状态"
        : raw;
      port.postMessage({ error: friendly });
    } finally {
      clearKeepAlive();
    }
  });
});
