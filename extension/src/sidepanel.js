"use strict";

const $ = (id) => document.getElementById(id);

/** 当前侧边栏绑定的标签页 ID（按标签页独立开关 & 独立会话） */
let boundTabId = null;

/** 与 background 保持按标签页长连接（带断线自动重连），配合 getContexts 双保险检测当前页侧边栏开启状态 */
let presencePort = null;
function connectPresencePort() {
  if (boundTabId == null) return;
  try {
    if (presencePort) {
      try {
        presencePort.disconnect();
      } catch {
        /* 忽略 */
      }
      presencePort = null;
    }
    const port = chrome.runtime.connect({ name: `rf:sidepanelPresence:${boundTabId}` });
    presencePort = port;
    port.onDisconnect.addListener(() => {
      if (presencePort === port) presencePort = null;
      setTimeout(connectPresencePort, 1000);
    });
  } catch {
    /* 扩展重载或关闭时忽略 */
  }
}

function sessionStorageArea() {
  return chrome.storage?.session || chrome.storage?.local;
}

let persistTimer = null;
function persistTabSession() {
  if (boundTabId == null) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const store = sessionStorageArea();
    if (!store) return;
    const key = `rfTabSession_${boundTabId}`;
    const safeHistory = chatHistory
      .filter((m) => !(m.role === "lookup" && m.queued))
      .slice(-40)
      .map((m) => {
        if (m.role === "lookup") {
          const { sel: _omitSel, ...rest } = m;
          void _omitSel;
          return { ...rest, dictLoading: false, aiLoading: false };
        }
        if (m.role === "assistant") {
          // 刷新/重启后未完成的流式占位不能永久停留在「思考中」
          const { reqMeta: _omit, ...rest } = m;
          void _omit;
          if (rest.status === "streaming" || rest.status === "queued") {
            return rest.content
              ? { ...rest, status: "done" }
              : { ...rest, status: "error", errorText: "连接已中断" };
          }
          return rest;
        }
        return m;
      });
    store
      .set({
        [key]: {
          view: currentView === "settings" ? prevViewBeforeSettings || "home" : currentView,
          chatHistory: safeHistory,
          activeWordCtx,
          explicitQuote,
          savedAt: Date.now(),
        },
      })
      .catch(() => {});
  }, 120);
}

async function restoreTabSession() {
  if (boundTabId == null) return;
  const store = sessionStorageArea();
  if (!store) return;
  const key = `rfTabSession_${boundTabId}`;
  try {
    const data = await store.get(key);
    const saved = data?.[key];
    if (!saved) return;
    if (Array.isArray(saved.chatHistory)) chatHistory = saved.chatHistory;
    if (saved.activeWordCtx) activeWordCtx = saved.activeWordCtx;
    if (saved.explicitQuote) explicitQuote = saved.explicitQuote;
    renderSelectedCtx();
    renderChat();
    if (saved.view === "chat" && chatHistory.length > 0) {
      setView("chat");
    }
  } catch {
    /* 忽略 */
  }
}

const STREAM_RESET = "\u0000RF_RESET\u0000";
const QUICK_GLOSS_PROMPT =
  "按以下两段输出选中词/短语在这句话里的语境解释（严禁写「释义：」「语境释义：」等前缀，不要举额外例句，也不要拆解语法术语）：\n" +
  "第一行：只给出它在当前语境下最贴切的 1～2 个中文意思（用分号隔开，简洁明了）。\n" +
  "第二行：用 1～2 句自然流畅的中文，结合原句中的具体搭配说明它在这里指什么、为什么取这个意思。";
const SPEAKER_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6.5 8.5H3v7h3.5L11 19V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 6a8.5 8.5 0 0 1 0 12"/></svg>`;

let currentState = null;
let currentSummary = null;
let currentView = "home"; // "home" | "chat" | "settings"
let prevViewBeforeSettings = "home";

let chatHistory = []; // [{ role: 'user'|'assistant'|'lookup'|'divider'|'card_run', ... }]
let chatPort = null;
let chatStreaming = false;
/** 上一条仍在运行时的待发送队列（FIFO），等当前条结束后自动依次执行 */
let chatQueue = [];
const MAX_LOOKUP_QUEUE = 3;
let lookupPort = null;
let lookupSeq = 0;
let lookupRunning = false;
let lookupQueue = [];
let activeLookupEntry = null;
/** 当前对话聚焦的已查词（由上方速查卡片展示，不再在底部引用框重复显示） */
let activeWordCtx = null; // { word, sentence, url, title }
/** 底部显式引用框：仅在「左侧划选长句/段落」或「划选 AI 回答点击引用」时展示 */
let explicitQuote = null; // { kind: 'passage' | 'ai_reply', text, sentence?, url?, title? }
let pendingAiQuote = "";

function send(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!res?.ok) return reject(new Error(res?.error || "后台出错"));
      resolve(res.result);
    });
  });
}

function showMsg(id, text, kind = "") {
  const el = $(id);
  el.hidden = !text;
  el.textContent = text;
  el.className = `notice${kind ? ` ${kind}` : ""}`;
}

function esc(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function cleanTranslation(s) {
  return String(s || "").replace(/\\n/g, "\n").trim();
}

function normalizePhonetic(s) {
  return String(s || "").replace(/^\/+|\/+$/g, "").trim();
}

function speakText(text) {
  const t = String(text || "").trim();
  if (!t) return;
  try {
    const u = new SpeechSynthesisUtterance(t.slice(0, 600));
    u.lang = currentState?.config?.language || "en";
    speechSynthesis.speak(u);
  } catch {
    /* 忽略 */
  }
}

/** 抹掉流式输出时行尾尚未闭合的孤立 ==，避免渲染时闪烁（与网站 markdown-inline.ts 同步） */
function stripUnclosedSpine(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => {
      const count = (line.match(/==/g) || []).length;
      if (count % 2 === 0) return line;
      const last = line.lastIndexOf("==");
      return line.slice(0, last) + line.slice(last + 2);
    })
    .join("\n");
}

/** 轻量 Markdown 渲染：支持句子地图 ==成分：原文==（绿色下划线+下方标签）、加粗、行内代码、无序列表与分段 */
function renderMd(raw) {
  const inline = (s) => {
    const out = [];
    const re = /(\*\*[^*]+\*\*|`[^`]+`|==[^=]+==)/g;
    let last = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      if (m.index > last) out.push(esc(s.slice(last, m.index)));
      const t = m[0];
      if (t.startsWith("==")) {
        const inner = t.slice(2, -2);
        const roleMatch = inner.match(/^([^：:\n]+)[：:](.+)$/);
        if (roleMatch) {
          const role = roleMatch[1].trim();
          const spine = roleMatch[2];
          out.push(
            `<span class="rf-md-spine-wrap"><span class="rf-md-spine">${esc(spine)}</span><span class="rf-md-role">${esc(role)}</span></span>`,
          );
        } else {
          out.push(`<span class="rf-md-spine">${esc(inner)}</span>`);
        }
      } else if (t.startsWith("**")) {
        out.push(`<strong>${esc(t.slice(2, -2))}</strong>`);
      } else {
        out.push(`<code>${esc(t.slice(1, -1))}</code>`);
      }
      last = m.index + t.length;
    }
    if (last < s.length) out.push(esc(s.slice(last)));
    return out.join("");
  };

  const lines = stripUnclosedSpine(raw).split(/\r?\n/);
  const out = [];
  let inList = false;
  for (const line of lines) {
    const m = line.match(/^\s*[-*•]\s+(.*)$/);
    if (m) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${inline(m[1])}</li>`);
    } else {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      const trimmed = line.trim();
      if (trimmed) out.push(`<p>${inline(trimmed)}</p>`);
    }
  }
  if (inList) out.push("</ul>");
  return out.join("") || `<p>${esc(raw)}</p>`;
}

function setView(view) {
  currentView = view;
  $("view-home").hidden = view !== "home";
  $("view-chat").hidden = view !== "chat";
  $("view-settings").hidden = view !== "settings";
  $("chat-box").hidden = view === "settings";
  $("toggle-view-btn").textContent = view === "chat" ? "首页 ↙" : "对话 ↗";
  closeSlashMenu();
  renderQueueTray();
  if (view !== "settings") persistTabSession();
}

function renderSelectedCtx() {
  const box = $("sel-quote");
  const body = $("sel-quote-body");
  if (explicitQuote?.text) {
    box.hidden = false;
    body.textContent = explicitQuote.text;
    body.title = explicitQuote.text;
    $("chat-input").placeholder =
      explicitQuote.kind === "ai_reply"
        ? "针对引用的 AI 回答继续追问…"
        : "就上面选中的这段内容向 AI 老师提问…";
  } else {
    box.hidden = true;
    body.textContent = "";
    $("chat-input").placeholder = activeWordCtx?.word
      ? `就「${activeWordCtx.word}」继续提问，或按 / 唤出常用提问…`
      : "输入问题，或按 / 唤出常用提问…";
  }
}

/* ---------- 折叠式常用提问浮层（支持设置页自定义 + 对话中一键收藏） ---------- */

const DEFAULT_QUICK_PROMPTS = [
  "讲讲选中内容在原句里的词性、用法和常见搭配",
  "拆解包含选中内容的整句话结构，指出主干和修饰关系",
  "用选中内容在这句里的意思，再给 2 个地道英文例句并附中文翻译",
  "用 3 句话总结这篇网页的核心要点",
  "挑出这篇网页里 3 个最值得学的地道英文表达并结合原句讲解",
];

let slashOpen = false;
let slashItems = [];
let slashActiveIdx = 0;

function getQuickPrompts() {
  const saved = currentState?.config?.quickPrompts;
  if (Array.isArray(saved)) return saved.filter((s) => typeof s === "string" && s.trim());
  return DEFAULT_QUICK_PROMPTS;
}

async function saveQuickPrompts(list) {
  const cleaned = list
    .map((s) => String(s || "").trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 20);
  await updateConfigPatch({ quickPrompts: cleaned });
  renderQuickPromptsSettings();
  renderChat();
  if (slashOpen) openSlashMenu("");
}

function renderQuickPromptsSettings() {
  const listEl = $("qp-list");
  if (!listEl) return;
  const prompts = getQuickPrompts();
  if (!prompts.length) {
    listEl.innerHTML = `<div style="font-size:12px;color:var(--ink-3);padding:4px 0;">还没有常用提问，在下方添加一句吧</div>`;
    return;
  }
  listEl.innerHTML = prompts
    .map(
      (q, i) => `
      <div class="qp-item">
        <span>${esc(q)}</span>
        <button class="qp-del" type="button" data-qp-del="${i}" title="删除">×</button>
      </div>`,
    )
    .join("");
}

function latestActiveLookup() {
  for (let i = chatHistory.length - 1; i >= 0; i--) {
    const m = chatHistory[i];
    if (m.role === "lookup" && m.contextId && !m.cancelled) return m;
  }
  return null;
}

function getSlashPresets() {
  const list = getQuickPrompts().map((q) => ({ title: q, desc: "", q }));
  const focusWord = activeWordCtx?.word || "";
  if (focusWord) {
    const activeLk = latestActiveLookup();
    if (activeLk && activeLk.word.toLowerCase() === focusWord.trim().toLowerCase()) {
      list.unshift({
        title: "做成卡片",
        desc: "生成复习卡片并同步到网站",
        action: "makeCard",
        entry: activeLk,
      });
    }
  }
  list.push({ title: "管理常用提问…", desc: "去设置页增删", action: "managePrompts" });
  return list;
}

function renderSlashMenu() {
  const menu = $("slash-menu");
  if (!slashOpen || !slashItems.length) {
    menu.hidden = true;
    menu.innerHTML = "";
    return;
  }
  menu.hidden = false;
  menu.innerHTML = slashItems
    .map(
      (item, i) => `
      <button class="slash-item${i === slashActiveIdx ? " active" : ""}" type="button" data-slash-idx="${i}">
        <span class="slash-title">${esc(item.title)}</span>
        <span class="slash-desc">${esc(item.desc)}</span>
      </button>`,
    )
    .join("");
}

function openSlashMenu(filter = "") {
  const f = String(filter || "").trim().toLowerCase();
  const all = getSlashPresets();
  slashItems = f
    ? all.filter((it) => it.title.toLowerCase().includes(f) || it.desc.toLowerCase().includes(f))
    : all;
  slashActiveIdx = 0;
  slashOpen = slashItems.length > 0;
  renderSlashMenu();
}

function closeSlashMenu() {
  slashOpen = false;
  slashItems = [];
  slashActiveIdx = 0;
  const menu = $("slash-menu");
  if (menu) {
    menu.hidden = true;
    menu.innerHTML = "";
  }
}

function pickSlashPreset(idx) {
  const item = slashItems[idx];
  if (!item) return;
  closeSlashMenu();
  $("chat-input").value = "";
  if (item.action === "makeCard" && item.entry) {
    void triggerSidePanelMakeCard(item.entry);
    return;
  }
  if (item.action === "managePrompts") {
    prevViewBeforeSettings = currentView === "settings" ? "home" : currentView;
    setView("settings");
    $("qp-input")?.focus();
    return;
  }
  void sendPageChat(item.q);
}

/* ---------- 制卡与完成通知条 ---------- */

let cardToastTimer = null;
let cardToastUrl = "";

function showCardToast({ word, status, cardCount, error, viewUrl }) {
  const box = $("card-toast");
  const msgEl = $("card-toast-msg");
  const openBtn = $("card-toast-open");
  const isOk = status === "ready" || status === "pushed";
  const label = word ? `「${word}」` : "";
  msgEl.textContent = isOk
    ? `✓ ${label}制卡完成${cardCount ? `（共 ${cardCount} 张）` : ""}`
    : `制卡失败${error ? `：${error}` : ""}`;
  openBtn.hidden = !isOk;
  cardToastUrl = viewUrl || `${currentState?.config?.serverUrl || "http://127.0.0.1:3000"}/words?status=pending`;
  box.hidden = false;
  clearTimeout(cardToastTimer);
  cardToastTimer = setTimeout(() => {
    box.hidden = true;
  }, 9000);
}

function splitCardSuggestion(raw) {
  const lines = String(raw || "").split(/\r?\n/);
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;
  if (last < 0) return { body: "", suggestion: "" };
  const line = lines[last].trim();
  if (/^制卡建议\s*[：:]/.test(line)) {
    return {
      body: lines.slice(0, last).join("\n").trimEnd(),
      suggestion: line.replace(/^制卡建议\s*[：:]\s*/, "").trim() || "建议做成复习卡片",
    };
  }
  return { body: String(raw || ""), suggestion: "" };
}

async function triggerSidePanelMakeCard(entry, { force = false, reuseRun = null } = {}) {
  if (!entry?.contextId || entry.cancelled) return;
  if (currentView !== "chat") setView("chat");
  const st = entry.cardStatus || "none";
  if (st === "generating" && !force) return;
  if ((st === "ready" || st === "pushed") && !force) {
    const base = currentState?.config?.serverUrl || "http://127.0.0.1:3000";
    await send({ type: "rf:openReadflow", url: `${base}/words?status=pending` });
    return;
  }
  entry.cardStatus = "generating";
  let runBlock = reuseRun;
  if (!runBlock) {
    chatHistory.push({ role: "user", content: "做成卡片" });
    runBlock = {
      role: "card_run",
      contextId: entry.contextId,
      word: entry.word,
      status: "generating",
      cardCount: 0,
      error: "",
    };
    chatHistory.push(runBlock);
  } else {
    runBlock.status = "generating";
    runBlock.error = "";
  }
  renderChat();
  try {
    const res = await send({
      type: "rf:cardGenerate",
      contextId: entry.contextId,
      word: entry.word,
      force: force || st === "failed",
      tabId: currentSummary?.tab?.id,
    });
    if (res?.ok === false) throw new Error(res.error || "制卡发起失败");
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "制卡失败";
    entry.cardStatus = "failed";
    runBlock.status = "failed";
    runBlock.error = errMsg;
    renderChat();
  }
}

function renderState(state) {
  currentState = state;
  const c = state.config;
  $("server").value = c.serverUrl || "";
  $("token").value = c.token || "";
  $("lang").value = c.language || "en";
  $("translate-style").value = c.translateStyle || "default";
  $("translate-display").value = c.translateDisplay || "wavy";
  $("bilingual-switch").classList.toggle("on", c.bilingual !== false);
  renderQuickPromptsSettings();

  const dot = $("status-dot");
  const txt = $("status-text");
  if (!c.token) {
    dot.classList.add("err");
    txt.textContent = "未填写 Token";
    setView("settings");
  } else if (state.syncError) {
    dot.classList.add("err");
    txt.textContent = "同步失败 · 点击重试";
  } else {
    dot.classList.remove("err");
    txt.textContent = currentSummary?.translating
      ? "翻译态 · 双语运行中"
      : `已连接 · ${state.count} 词`;
  }
}

function renderTranslateState() {
  const active = Boolean(currentSummary?.translating);
  const btn = $("translate-btn");
  btn.textContent = active ? "取消翻译" : "翻译该网页";
  btn.style.background = active ? "#eefae4" : "";
  btn.style.color = active ? "#245c00" : "";
  btn.style.border = active ? "1px solid #cdebb6" : "";

  if (currentState?.config?.token && !currentState?.syncError) {
    $("status-text").textContent = active
      ? "翻译态 · 双语运行中"
      : `已连接 · ${currentState.count} 词`;
  }
}

function renderWordList() {
  /* 首页「本页新收」已替换为直达网站「我的词库 ↗」，保留空函数兼容现有调用 */
}

function renderSummary(summary) {
  currentSummary = summary;
  const tab = summary?.tab;
  $("page-title").textContent = tab?.title || tab?.host || "当前页面";
  $("page-host").textContent = tab?.host || "";
  $("chat-page-title").textContent = tab?.title || "AI 老师对话";
  $("import-btn").disabled = !summary?.importable || !currentState?.config?.token;
  $("translate-btn").disabled = !summary?.importable || !currentState?.config?.token;
  renderTranslateState();
  renderWordList();
}

function renderChat() {
  const stream = $("chat-stream");
  if (!chatHistory.length) {
    stream.innerHTML = `<div class="chat-empty">侧边栏开启时，左侧划词将直接显示在这里，不再弹出遮挡浮卡。<br/>选中单词或短语会自动速查；选中长句可直接针对它提问。</div>`;
    return;
  }
  const savedPromptSet = new Set(getQuickPrompts());
  stream.innerHTML = chatHistory
    .map((m, idx) => {
      if (m.role === "divider") {
        return `<div class="msg-divider"><span>切换至：${esc(m.label)}</span></div>`;
      }
      if (m.role === "user") {
        const isSaved = savedPromptSet.has(String(m.content || "").trim());
        const pinBtn = isSaved
          ? `<button class="msg-user-pin saved" type="button" disabled>✓ 已存常用</button>`
          : `<button class="msg-user-pin" type="button" data-act="pin-prompt" data-idx="${idx}">设为常用</button>`;
        return `<div class="msg-user">${esc(m.content)}<div class="msg-user-bar">${pinBtn}</div></div>`;
      }
      if (m.role === "card_run") {
        if (m.status === "generating") {
          return `<div class="card-run"><span>正在为「${esc(m.word)}」制作复习卡片…</span></div>`;
        }
        if (m.status === "ready" || m.status === "pushed") {
          return `<div class="card-run ok">
            <span>✓ 「${esc(m.word)}」已生成${m.cardCount ? ` ${m.cardCount} 张` : ""}卡片</span>
            <button class="card-run-btn" type="button" data-act="open-cards">去查看 →</button>
          </div>`;
        }
        return `<div class="card-run err">
          <span>制卡失败${m.error ? `：${esc(m.error)}` : ""}</span>
          <button class="card-run-btn" type="button" data-act="retry-card" data-idx="${idx}">重试</button>
        </div>`;
      }
      if (m.role === "lookup") {
        if (m.queued) {
          return `<div class="lk-queued">
            <span class="lk-queued-left"><span class="lk-queued-dot" aria-hidden="true"></span><span class="lk-queued-word">${esc(m.word)}</span></span>
            <button class="lk-queued-x" type="button" data-act="lk-drop-queue" data-idx="${idx}" aria-label="移除">×</button>
          </div>`;
        }
        const ipa = m.phonetic ? `<span class="lk-ipa">/${esc(normalizePhonetic(m.phonetic))}/</span>` : "";
        const dictBlock = m.dictLoading
          ? `<div class="lk-dict" style="color:var(--ink-3);">…</div>`
          : m.dictTrans
            ? `<div class="lk-dict">${esc(m.dictTrans)}</div>`
            : "";
        const { body: cleanAiBody, suggestion: aiSuggest } = splitCardSuggestion(
          (m.aiText || "").replace(/^(?:语境)?释义\s*[：:]\s*/gm, ""),
        );
        const aiBody = m.aiError
          ? `<p style="color:var(--red);">${esc(m.aiError)}</p>`
          : cleanAiBody
            ? renderMd(cleanAiBody)
            : m.aiLoading
              ? `<p style="color:var(--ink-3);">…</p>`
              : "";
        const aiBlock = aiBody ? `<div class="lk-ai">${aiBody}</div>` : "";
        const suggestBlock =
          aiSuggest &&
          !m.suggestionDismissed &&
          m.contextId &&
          !m.cancelled &&
          m.cardStatus !== "ready" &&
          m.cardStatus !== "pushed"
            ? `<div class="card-suggest">
                <span>${esc(aiSuggest)}</span>
                <div class="card-suggest-actions">
                  <button class="card-suggest-btn" type="button" data-act="lk-card" data-idx="${idx}">做成卡片</button>
                  <button class="card-suggest-skip" type="button" data-act="dismiss-suggest" data-idx="${idx}">暂时不做</button>
                </div>
              </div>`
            : "";
        const footText = m.cancelled
          ? "已取消记录"
          : m.contextId
            ? m.cardStatus === "ready" || m.cardStatus === "pushed"
              ? "✓ 已记入词库 · 已制卡"
              : "✓ 已记入词库"
            : "";
        const isRunningThis = m === activeLookupEntry && (m.dictLoading || m.aiLoading);
        const stopBtn = isRunningThis
          ? `<button class="lk-stop" type="button" data-act="lk-stop" aria-label="停止"><svg viewBox="0 0 12 12" width="8" height="8" fill="currentColor" aria-hidden="true"><rect x="2" y="2" width="8" height="8" rx="1.5"/></svg></button>`
          : "";
        const cancelBtn =
          m.contextId && !m.cancelled
            ? `<button class="lk-cancel" type="button" data-act="lk-cancel" data-idx="${idx}">取消记录</button>`
            : "";
        return `<div class="msg-lookup">
          <div class="lk-head">
            <div class="lk-title-wrap">
              <span class="lk-word">${esc(m.word)}</span>
              ${ipa}
              <button class="lk-speak" type="button" data-act="lk-speak" data-word="${esc(m.word)}" title="发音" aria-label="发音">${SPEAKER_SVG}</button>
            </div>
            <div class="lk-head-actions">${stopBtn}${cancelBtn}</div>
          </div>
          ${dictBlock}
          ${aiBlock}
          ${suggestBlock}
          ${footText ? `<div class="lk-foot"><span>${footText}</span></div>` : ""}
        </div>`;
      }
      if (m.status === "queued") {
        return `<div class="msg-ai"><p style="color:var(--ink-3);font-size:12.5px;">排队中，等待上一条回答完成…</p></div>`;
      }
      if (m.status === "error") {
        const retryBtn = m.reqMeta
          ? `<button class="card-run-btn" type="button" data-act="retry-chat" data-idx="${idx}">重试</button>`
          : "";
        return `<div class="msg-ai-err">
          <span>${esc(m.errorText || "请求超时或连接中断")}</span>
          ${retryBtn}
        </div>`;
      }
      const { body: aiMain, suggestion } = splitCardSuggestion(m.content || "");
      const activeLk = latestActiveLookup();
      const aiSuggestHtml =
        suggestion && !m.suggestionDismissed && activeLk
          ? `<div class="card-suggest">
              <span>${esc(suggestion)}</span>
              <div class="card-suggest-actions">
                <button class="card-suggest-btn" type="button" data-act="make-active-card" data-idx="${idx}">做成卡片</button>
                <button class="card-suggest-skip" type="button" data-act="dismiss-suggest" data-idx="${idx}">暂时不做</button>
              </div>
            </div>`
          : "";
      const fallback = m.status === "streaming" ? `<p style="color:var(--ink-3);">AI 老师思考中…</p>` : "";
      return `<div class="msg-ai">${aiMain ? renderMd(aiMain) : fallback}${aiSuggestHtml}</div>`;
    })
    .join("");
  stream.scrollTop = stream.scrollHeight;
  persistTabSession();
}

function abortLookupPort() {
  if (lookupPort) {
    try {
      lookupPort.disconnect();
    } catch {
      /* 忽略 */
    }
    lookupPort = null;
  }
  // 清理被中途打断的旧速查卡片的加载状态，避免一直卡在「正在生成语境释义…」
  for (const m of chatHistory) {
    if (m.role === "lookup" && (m.aiLoading || m.dictLoading)) {
      m.aiLoading = false;
      m.dictLoading = false;
    }
  }
}

function hideAiQuotePop() {
  pendingAiQuote = "";
  const pop = $("ai-quote-pop");
  if (pop) pop.hidden = true;
}

function resetChat() {
  if (chatPort) {
    try {
      chatPort.disconnect();
    } catch {
      /* 忽略 */
    }
    chatPort = null;
  }
  abortLookupPort();
  lookupSeq++;
  lookupRunning = false;
  lookupQueue = [];
  activeLookupEntry = null;
  chatStreaming = false;
  chatQueue = [];
  $("chat-send").disabled = false;
  chatHistory = [];
  activeWordCtx = null;
  explicitQuote = null;
  renderSelectedCtx();
  $("chat-hint").hidden = true;
  renderQueueTray();
  renderChat();
  if (boundTabId != null) {
    sessionStorageArea()?.remove?.(`rfTabSession_${boundTabId}`)?.catch?.(() => {});
  }
}

/* ---------- Google 风格可折叠待处理队列浮卡（统一收纳待查词与待发提问） ---------- */

const QUEUE_ARROW_SVG = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h10M9 4l4 4-4 4"/></svg>`;
const QUEUE_TRASH_SVG = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.2"/></svg>`;

function renderQueueTray() {
  const tray = $("queue-tray");
  const countEl = $("queue-count");
  const listEl = $("queue-list");
  if (!tray || !countEl || !listEl) return;

  const items = [
    ...lookupQueue.map((entry, idx) => ({ kind: "lookup", idx, text: entry.word })),
    ...chatQueue.map((item, idx) => ({ kind: "chat", idx, text: item.q })),
  ];
  if (currentView === "settings" || items.length === 0) {
    tray.hidden = true;
    listEl.innerHTML = "";
    countEl.textContent = "0";
    return;
  }
  tray.hidden = false;
  countEl.textContent = String(items.length);
  listEl.innerHTML = items
    .map(
      (it) => `
      <div class="queue-row">
        <span class="queue-text" title="${esc(it.text)}">${esc(it.text)}</span>
        <span class="queue-acts">
          <button class="queue-icon-btn" type="button" data-q-act="run" data-q-kind="${it.kind}" data-q-idx="${it.idx}" aria-label="立即执行">${QUEUE_ARROW_SVG}</button>
          <button class="queue-icon-btn del" type="button" data-q-act="del" data-q-kind="${it.kind}" data-q-idx="${it.idx}" aria-label="删除">${QUEUE_TRASH_SVG}</button>
        </span>
      </div>`,
    )
    .join("");
}

function drainLookupQueue() {
  if (lookupRunning) return;
  while (lookupQueue.length > 0) {
    const next = lookupQueue.shift();
    if (next) {
      next.queued = false;
      renderQueueTray();
      chatHistory.push(next);
      void executeSidePanelLookup(next);
      return;
    }
  }
  renderQueueTray();
}

function stopActiveLookup() {
  if (!lookupRunning) return;
  const cur = activeLookupEntry;
  lookupSeq++;
  abortLookupPort();
  lookupRunning = false;
  activeLookupEntry = null;
  if (cur) {
    // 手动停止的词绝不记入生词库；若尚未落库则直接从对话流移除该卡片与它前面的分割线
    const idx = chatHistory.indexOf(cur);
    if (idx >= 0) {
      chatHistory.splice(idx, 1);
      if (idx > 0 && chatHistory[idx - 1]?.role === "divider") {
        chatHistory.splice(idx - 1, 1);
      }
    }
  }
  renderChat();
  drainLookupQueue();
}

function dropQueuedLookup(idx) {
  if (idx < 0 || idx >= lookupQueue.length) return;
  lookupQueue.splice(idx, 1);
  $("chat-hint").hidden = true;
  renderQueueTray();
}

function runQueuedLookupNow(idx) {
  if (idx < 0 || idx >= lookupQueue.length) return;
  const [picked] = lookupQueue.splice(idx, 1);
  if (!picked) return;
  lookupQueue.unshift(picked);
  renderQueueTray();
  if (lookupRunning) stopActiveLookup();
  else drainLookupQueue();
}

let queueFullHintTimer = null;

/** 方案 2：查词队列（最多 3 个等待；排队项收纳在输入框上方可折叠浮卡中，排队期不落库） */
function enqueueSidePanelLookup(sel) {
  if (!sel?.word || !currentState?.config?.token) return;
  if (currentView !== "chat") setView("chat");
  const key = sel.word.trim().toLowerCase();

  // 去重：与当前正在查或排队里的词重复则忽略
  if (lookupRunning && activeLookupEntry?.word?.trim().toLowerCase() === key) return;
  if (lookupQueue.some((item) => item.word?.trim().toLowerCase() === key)) return;

  const entry = {
    role: "lookup",
    queued: lookupRunning,
    sel,
    word: sel.word,
    phonetic: "",
    dictTrans: "",
    dictLoading: !lookupRunning,
    aiText: "",
    aiLoading: !lookupRunning,
    aiError: "",
    stopped: false,
    wordId: "",
    contextId: "",
    cardStatus: "none",
    cancelled: false,
    content: "",
  };

  if (lookupRunning) {
    if (lookupQueue.length >= MAX_LOOKUP_QUEUE) {
      $("chat-hint").hidden = false;
      $("chat-hint").textContent = `队列已满 (${MAX_LOOKUP_QUEUE}/${MAX_LOOKUP_QUEUE})`;
      clearTimeout(queueFullHintTimer);
      queueFullHintTimer = setTimeout(() => {
        $("chat-hint").hidden = true;
      }, 2200);
      return;
    }
    $("chat-hint").hidden = true;
    lookupQueue.push(entry);
    renderQueueTray();
    return;
  }

  $("chat-hint").hidden = true;
  chatHistory.push(entry);
  void executeSidePanelLookup(entry);
}

/** 仅在「AI 释义完整生成」或「词典释义完整生成」后才真正写入生词库（手动停止绝不入库） */
async function commitLookupRecord(entry, sel, seq) {
  if (!sel?.recordBody || entry.contextId || entry.cancelled) return;
  try {
    const res = await send({ type: "rf:record", body: sel.recordBody });
    if (seq !== lookupSeq && !chatHistory.includes(entry)) return;
    const payload = res?.json ?? res;
    if (payload?.wordId) {
      entry.wordId = payload.wordId || "";
      entry.contextId = payload.contextId || "";
      if (entry.contextId && entry.aiText.trim()) {
        void send({
          type: "rf:gloss",
          body: { contextId: entry.contextId, turns: [{ text: entry.aiText.trim() }] },
        }).catch(() => {});
      }
      if (entry.contextId) {
        const cid = entry.contextId;
        void send({ type: "rf:cardState", contextId: cid })
          .then((st) => {
            const nextState = st?.state || st?.status;
            if (entry.contextId === cid && nextState) {
              entry.cardStatus = nextState;
              renderChat();
            }
          })
          .catch(() => {});
      }
      renderChat();
    }
  } catch {
    /* 落库失败不打断阅读 */
  }
}

/** 真正执行单条速查：先只读查词典 → 流式生成 AI 语境释义 → 完整完成后才落库 */
async function executeSidePanelLookup(entry) {
  const sel = entry?.sel;
  if (!sel?.word || !currentState?.config?.token) return;
  lookupRunning = true;
  activeLookupEntry = entry;
  const seq = ++lookupSeq;

  activeWordCtx = sel;
  explicitQuote = null;
  renderSelectedCtx();

  const entryIdx = chatHistory.indexOf(entry);
  if (entryIdx > 0 && chatHistory[entryIdx - 1]?.role !== "divider") {
    chatHistory.splice(entryIdx, 0, { role: "divider", label: sel.word });
  }
  entry.dictLoading = true;
  entry.aiLoading = true;
  entry.aiError = "";
  entry.stopped = false;
  renderChat();

  const finishLookup = () => {
    if (activeLookupEntry === entry) activeLookupEntry = null;
    lookupRunning = false;
    renderChat();
    drainLookupQueue();
  };

  const contextLayers = { sentence: sel.sentence || "", nearContext: [] };

  // 第 1 步：只读查词典（不写库）
  try {
    const r = await send({
      type: "rf:api",
      payload: { path: `/api/extension/dict?word=${encodeURIComponent(sel.word)}` },
    });
    if (seq !== lookupSeq) return;
    entry.dictLoading = false;
    const d = r?.json?.entry;
    if (d) {
      entry.phonetic = d.phonetic || "";
      entry.dictTrans = cleanTranslation(d.translation || "");
    }
  } catch {
    if (seq !== lookupSeq) return;
    entry.dictLoading = false;
  }

  entry.content = [entry.word, entry.dictTrans].filter(Boolean).join(" — ");
  renderChat();

  // 第 2 步：流式生成 AI 语境释义（未完成前不写库；手动停止绝不写库）
  const port = chrome.runtime.connect({ name: "rf:explainStream" });
  lookupPort = port;
  let streamEnded = false;

  const endStream = (completedOk) => {
    if (streamEnded) return;
    streamEnded = true;
    if (lookupPort === port) lookupPort = null;
    try {
      port.disconnect();
    } catch {
      /* 忽略 */
    }
    if (seq !== lookupSeq) return;
    // 只有「AI 完整生成」或「词典释义完整生成」才落库
    if (completedOk || entry.dictTrans) {
      void commitLookupRecord(entry, sel, seq);
    }
    finishLookup();
  };

  port.onMessage.addListener((msg) => {
    if (seq !== lookupSeq) {
      try {
        port.disconnect();
      } catch {
        /* 忽略 */
      }
      return;
    }
    if (msg?.chunk) {
      entry.aiText += msg.chunk;
      if (entry.aiText.includes(STREAM_RESET)) entry.aiText = entry.aiText.split(STREAM_RESET).pop() || "";
      entry.aiLoading = false;
      renderChat();
    } else if (msg?.error) {
      entry.aiError = msg.error;
      entry.aiLoading = false;
      endStream(false);
    } else if (msg?.done) {
      entry.aiLoading = false;
      entry.content = [entry.word, entry.dictTrans, entry.aiText].filter(Boolean).join("\n");
      endStream(Boolean(entry.aiText.trim()));
    }
  });

  port.onDisconnect.addListener(() => {
    if (!streamEnded && seq === lookupSeq) {
      entry.aiLoading = false;
      if (!entry.aiText.trim() && !entry.aiError) {
        entry.aiError = "连接已中断";
      }
      endStream(false);
    }
  });

  port.postMessage({
    type: "start",
    body: {
      word: entry.word,
      contextLayers,
      language: currentState?.config?.language || "en",
      monolingual: false,
      askKind: "auto",
      prompt: QUICK_GLOSS_PROMPT,
    },
  });
}

/** 按时间线提取某条 aiTurn 之前的有效历史（自动跳过失败/排队中的轮次，避免污染上下文） */
function buildHistoryBeforeTurn(aiTurn) {
  const endIdx = chatHistory.indexOf(aiTurn);
  const sliceEnd = endIdx >= 0 ? endIdx : chatHistory.length;
  // 去掉紧挨在 aiTurn 前面的那条对应 user 消息（它会在 question 里发送）
  const beforeUserEnd = sliceEnd > 0 && chatHistory[sliceEnd - 1]?.role === "user" ? sliceEnd - 1 : sliceEnd;

  let topicStart = 0;
  for (let i = beforeUserEnd - 1; i >= 0; i--) {
    if (chatHistory[i].role === "divider" || chatHistory[i].role === "lookup") {
      topicStart = i;
      break;
    }
  }
  const earlierWords = [];
  const seenEarlier = new Set();
  for (let i = 0; i < topicStart; i++) {
    const item = chatHistory[i];
    if (item.role !== "lookup" || !item.word) continue;
    const key = item.word.toLowerCase();
    if (seenEarlier.has(key)) continue;
    seenEarlier.add(key);
    const shortGloss = (item.aiText || item.dictTrans || "").replace(/\s+/g, " ").trim().slice(0, 36);
    earlierWords.push(shortGloss ? `${item.word}（${shortGloss}）` : item.word);
  }

  const recentTurns = [];
  for (let i = topicStart; i < beforeUserEnd; i++) {
    const m = chatHistory[i];
    if (m.role === "divider" || m.role === "card_run" || !m.content) continue;
    if (m.role === "assistant" && (m.status === "error" || m.status === "queued" || m.status === "streaming")) {
      // 跳过失败/未完成的回复，同时弹出它前面孤立的 user 提问
      if (recentTurns.length && recentTurns[recentTurns.length - 1].role === "user") {
        recentTurns.pop();
      }
      continue;
    }
    recentTurns.push({ role: m.role === "lookup" ? "assistant" : m.role, content: m.content });
  }
  const trimmed = recentTurns.slice(-8);
  return earlierWords.length
    ? [{ role: "assistant", content: `本页此前查过的词：${earlierWords.slice(-8).join("；")}` }, ...trimmed]
    : trimmed;
}

function drainChatQueue() {
  if (chatStreaming) return;
  while (chatQueue.length > 0) {
    const next = chatQueue.shift();
    if (next) {
      renderQueueTray();
      chatHistory.push({ role: "user", content: next.q });
      const aiTurn = {
        role: "assistant",
        content: "",
        status: "streaming",
        errorText: "",
        reqMeta: {
          effectiveQuestion: next.effectiveQuestion,
          reqSelectedWord: next.reqSelectedWord,
          reqSelectedSentence: next.reqSelectedSentence,
        },
      };
      chatHistory.push(aiTurn);
      renderChat();
      void runChatTurn(aiTurn);
      return;
    }
  }
  renderQueueTray();
}

async function runChatTurn(aiTurn) {
  if (!aiTurn?.reqMeta) return;
  chatStreaming = true;
  aiTurn.status = "streaming";
  aiTurn.errorText = "";
  renderChat();

  const historyForReq = buildHistoryBeforeTurn(aiTurn);
  const { effectiveQuestion, reqSelectedWord, reqSelectedSentence } = aiTurn.reqMeta;

  let page = { url: currentSummary?.tab?.url || "", title: currentSummary?.tab?.title || "", text: "" };
  try {
    const extracted = await send({ type: "rf:getPageText", tabId: boundTabId ?? currentSummary?.tab?.id });
    if (extracted && typeof extracted.text === "string") page = extracted;
  } catch {
    /* 提取失败仍按标题与选中内容问答 */
  }

  // 若等待页面提取期间会话被清空，直接退出
  if (!chatHistory.includes(aiTurn)) {
    chatStreaming = false;
    drainChatQueue();
    return;
  }

  const port = chrome.runtime.connect({ name: "rf:pageChatStream" });
  chatPort = port;
  let finished = false;

  const finishTurn = (nextStatus, errMsg = "") => {
    if (finished) return;
    finished = true;
    if (chatPort === port) chatPort = null;
    chatStreaming = false;
    if (nextStatus === "done") {
      aiTurn.status = aiTurn.content.trim() ? "done" : "error";
      if (aiTurn.status === "error") aiTurn.errorText = "未收到 AI 回复，请重试";
    } else {
      aiTurn.status = "error";
      aiTurn.errorText = errMsg || "请求超时或连接中断";
    }
    renderChat();
    try {
      port.disconnect();
    } catch {
      /* 忽略 */
    }
    drainChatQueue();
  };

  port.onMessage.addListener((msg) => {
    if (msg.chunk) {
      aiTurn.content += msg.chunk;
      renderChat();
    } else if (msg.error) {
      finishTurn("error", `提问失败：${msg.error}`);
    } else if (msg.done) {
      finishTurn("done");
    }
  });

  port.onDisconnect.addListener(() => {
    if (!finished) {
      if (aiTurn.content.trim()) finishTurn("done");
      else finishTurn("error", "请求超时或连接中断");
    }
  });

  port.postMessage({
    type: "start",
    body: {
      url: page.url,
      title: page.title,
      pageText: page.text,
      selectedWord: reqSelectedWord,
      selectedSentence: reqSelectedSentence,
      question: effectiveQuestion,
      history: historyForReq,
    },
  });
}

function isCardIntentMessage(q) {
  if (!q || q.length > 22) return false;
  if (/(?:制卡|建卡|做成?一?张?卡片|做一?张?卡|建一?张?卡)/.test(q)) return true;
  // 若上一轮 AI 刚聊到建卡/制卡，用户说「建一下 / 就这样建 / 好的建吧」也直接触发真实制卡
  if (/(?:建一下|这样建|建吧|做吧)/.test(q)) {
    for (let i = chatHistory.length - 1; i >= 0; i--) {
      const m = chatHistory[i];
      if (m.role === "assistant" && m.content) {
        return /卡/.test(m.content);
      }
      if (m.role === "divider" || m.role === "lookup") break;
    }
  }
  return false;
}

async function sendPageChat(questionText) {
  const q = String(questionText || "").trim();
  if (!q) return;
  if (!currentState?.config?.token) {
    $("chat-hint").hidden = false;
    $("chat-hint").textContent = "请先在「设置」里填好插件 Token";
    return;
  }
  // 用户自然表达「做成卡片 / 制卡 / 建卡 / 帮我建一下」时，直接触发真实制卡流程，绝不让大模型口头假装建卡
  if (isCardIntentMessage(q)) {
    $("chat-input").value = "";
    $("chat-send").classList.remove("ready");
    const activeLk = latestActiveLookup();
    if (!activeLk) {
      $("chat-hint").hidden = false;
      $("chat-hint").textContent = "请先在左侧网页划选一个词或短语，再发起制卡";
      return;
    }
    $("chat-hint").hidden = true;
    void triggerSidePanelMakeCard(activeLk);
    return;
  }
  // 发起提问自动切入全屏沉浸对话视图（对标混元图 2）
  if (currentView !== "chat") setView("chat");
  $("chat-hint").hidden = true;
  $("chat-input").value = "";
  $("chat-send").classList.remove("ready");

  // 解析本轮提问对应的上下文（显式引用优先，发送后自动清空显式引用；未显式引用时静默沿用当前速查词）
  const quoteForSend = explicitQuote;
  explicitQuote = null;
  renderSelectedCtx();

  const effectiveQuestion =
    quoteForSend?.kind === "ai_reply"
      ? `针对你刚才回答中的「${quoteForSend.text.slice(0, 300)}」：${q}`
      : q;
  const reqSelectedWord =
    quoteForSend?.kind === "passage" ? quoteForSend.text : activeWordCtx?.word || "";
  const reqSelectedSentence =
    quoteForSend?.kind === "passage"
      ? quoteForSend.sentence || quoteForSend.text
      : activeWordCtx?.sentence || "";

  if (chatStreaming) {
    chatQueue.push({ q, effectiveQuestion, reqSelectedWord, reqSelectedSentence });
    renderQueueTray();
  } else {
    chatHistory.push({ role: "user", content: q });
    const aiTurn = {
      role: "assistant",
      content: "",
      status: "streaming",
      errorText: "",
      reqMeta: { effectiveQuestion, reqSelectedWord, reqSelectedSentence },
    };
    chatHistory.push(aiTurn);
    renderChat();
    void runChatTurn(aiTurn);
  }
}

async function refreshTab() {
  try {
    const summary = await send({
      type: "rf:getTabSummary",
      ...(boundTabId != null ? { tabId: boundTabId } : {}),
    });
    if (boundTabId == null && summary?.tab?.id != null) {
      boundTabId = summary.tab.id;
      connectPresencePort();
    }
    renderSummary(summary);
  } catch {
    renderSummary(null);
  }
}

/** 接收从左侧悬浮框点「在侧边栏深挖 →」转交过来的词与已有释义，直接切入对话页继续追问 */
function applySidePanelHandoff(handoff) {
  if (!handoff?.word) return;
  activeWordCtx = {
    word: handoff.word,
    sentence: handoff.sentence || "",
    url: handoff.url || currentSummary?.tab?.url || "",
    title: handoff.title || currentSummary?.tab?.title || "",
  };
  explicitQuote = null;
  renderSelectedCtx();
  setView("chat");

  // 避免重复插入同一个词
  const last = chatHistory[chatHistory.length - 1];
  if (!(last?.role === "lookup" && last.word === handoff.word && last.contextId === (handoff.contextId || ""))) {
    if (chatHistory.length > 0) {
      chatHistory.push({ role: "divider", label: handoff.word });
    }
    chatHistory.push({
      role: "lookup",
      word: handoff.word,
      phonetic: handoff.phonetic || "",
      dictTrans: handoff.dictTrans || "",
      dictLoading: false,
      aiText: handoff.aiText || "",
      aiLoading: false,
      aiError: "",
      wordId: handoff.wordId || "",
      contextId: handoff.contextId || "",
      cardStatus: "none",
      cancelled: false,
      content: [handoff.word, handoff.dictTrans, handoff.aiText].filter(Boolean).join("\n"),
    });
    renderChat();
  }
  $("chat-input").focus();
}

async function consumePendingHandoff() {
  try {
    const data = await chrome.storage.local.get({ pendingSidePanelHandoff: null });
    const h = data?.pendingSidePanelHandoff;
    if (
      h &&
      Date.now() - Number(h.at || 0) < 15_000 &&
      (h.tabId == null || boundTabId == null || h.tabId === boundTabId)
    ) {
      await chrome.storage.local.remove("pendingSidePanelHandoff");
      applySidePanelHandoff(h);
    }
  } catch {
    /* 忽略 */
  }
}

async function loadAll() {
  try {
    const state = await send({ type: "rf:getState" });
    renderState(state);
    await refreshTab();
    await restoreTabSession();
    await consumePendingHandoff();
  } catch (err) {
    $("status-dot").classList.add("err");
    $("status-text").textContent = `初始化失败：${err.message}`;
  }
}

async function updateConfigPatch(patch) {
  try {
    const next = await send({ type: "rf:setConfig", patch });
    renderState(next);
  } catch (err) {
    showMsg("settings-msg", `保存失败：${err.message}`, "err");
  }
}

/* ---------- 视图切换与事件绑定 ---------- */

$("open-settings").addEventListener("click", () => {
  prevViewBeforeSettings = currentView === "settings" ? "home" : currentView;
  setView("settings");
});
$("settings-back").addEventListener("click", () => setView(prevViewBeforeSettings || "home"));
$("chat-back").addEventListener("click", () => setView("home"));
$("chat-new").addEventListener("click", () => {
  resetChat();
  $("chat-input").focus();
});
$("toggle-view-btn").addEventListener("click", () => {
  setView(currentView === "chat" ? "home" : "chat");
});

$("save-settings").addEventListener("click", async () => {
  const btn = $("save-settings");
  btn.disabled = true;
  btn.textContent = "保存中…";
  showMsg("settings-msg", "");
  try {
    await send({
      type: "rf:setConfig",
      patch: {
        serverUrl: $("server").value.trim(),
        token: $("token").value.trim(),
      },
    });
    const synced = await send({ type: "rf:sync" });
    renderState(synced);
    await refreshTab();
    if (synced.syncError) {
      showMsg("settings-msg", `同步失败：${synced.syncError}`, "err");
    } else {
      showMsg("settings-msg", `✓ 已同步 ${synced.count} 个词`, "ok");
      setTimeout(() => setView("home"), 550);
    }
  } catch (err) {
    showMsg("settings-msg", `失败：${err.message}`, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "保存并同步";
  }
});

$("sync-pill").addEventListener("click", async () => {
  $("status-text").textContent = "同步中…";
  try {
    const synced = await send({ type: "rf:sync" });
    renderState(synced);
    await refreshTab();
  } catch (err) {
    $("status-dot").classList.add("err");
    $("status-text").textContent = "同步失败";
    showMsg("action-msg", err.message, "err");
  }
});

$("lang").addEventListener("change", (e) => void updateConfigPatch({ language: e.target.value }));
$("translate-style").addEventListener("change", (e) => void updateConfigPatch({ translateStyle: e.target.value }));
$("translate-display").addEventListener("change", (e) => void updateConfigPatch({ translateDisplay: e.target.value }));
$("bilingual-switch").addEventListener("click", (e) => {
  const next = !e.currentTarget.classList.contains("on");
  void updateConfigPatch({ bilingual: next });
});

async function addQuickPromptFromInput() {
  const input = $("qp-input");
  const text = String(input.value || "").trim();
  if (!text) return;
  const cur = getQuickPrompts();
  if (!cur.includes(text)) {
    await saveQuickPrompts([...cur, text]);
  }
  input.value = "";
}
$("qp-add").addEventListener("click", () => void addQuickPromptFromInput());
$("qp-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void addQuickPromptFromInput();
  }
});
$("qp-list").addEventListener("click", async (e) => {
  const btn = e.target.closest?.("button[data-qp-del]");
  if (!btn) return;
  const idx = Number(btn.dataset.qpDel);
  const cur = getQuickPrompts();
  if (idx >= 0 && idx < cur.length) {
    await saveQuickPrompts(cur.filter((_, i) => i !== idx));
  }
});
$("qp-reset").addEventListener("click", async () => {
  await updateConfigPatch({ quickPrompts: null });
  renderQuickPromptsSettings();
  renderChat();
  if (slashOpen) openSlashMenu("");
});

$("translate-btn").addEventListener("click", async () => {
  const want = !currentSummary?.translating;
  const btn = $("translate-btn");
  btn.disabled = true;
  try {
    const r = await send({
      type: "rf:togglePageTranslate",
      tabId: currentSummary?.tab?.id,
      active: want,
      style: currentState?.config?.translateStyle || "default",
      bilingual: currentState?.config?.bilingual !== false,
      display: currentState?.config?.translateDisplay || "wavy",
    });
    if (r?.ok === false) {
      showMsg("action-msg", r.error || "切换翻译失败", "err");
    } else {
      if (currentSummary) currentSummary.translating = Boolean(r?.translating);
      renderTranslateState();
      showMsg(
        "action-msg",
        r?.translating ? "已开启按屏双语翻译，向下滚动自动续翻" : "已取消翻译，恢复纯英文阅读",
        "ok",
      );
    }
  } catch (err) {
    showMsg("action-msg", err.message, "err");
  } finally {
    btn.disabled = !currentSummary?.importable || !currentState?.config?.token;
  }
});

async function runImport(force = false) {
  const btn = $("import-btn");
  btn.disabled = true;
  btn.textContent = "正在导入…";
  $("after-import").hidden = true;
  showMsg("action-msg", "正在读取当前页面并发给 ReadFlow…");
  try {
    const r = await send({ type: "rf:importTab", tabId: currentSummary?.tab?.id, force });
    $("open-read").href = r.readUrl;
    $("after-import").hidden = false;
    $("force-import").hidden = !r.duplicate;
    if (r.duplicate) {
      showMsg("action-msg", `这篇已经导入过了：《${r.title}》`, "ok");
    } else {
      const how = r.usedMarkdown ? "（官方 Markdown 原文）" : "";
      showMsg("action-msg", `✓ 已导入《${r.title}》，共 ${r.wordCount.toLocaleString()} 词${how}`, "ok");
    }
  } catch (err) {
    showMsg("action-msg", `导入失败：${err.message}`, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "导入精读";
  }
}

$("import-btn").addEventListener("click", () => void runImport(false));
$("force-import").addEventListener("click", () => void runImport(true));

$("open-words").addEventListener("click", async () => {
  const base = currentState?.config?.serverUrl || "http://127.0.0.1:3000";
  const pageUrl = currentSummary?.tab?.url || "";
  const url = /^https?:/i.test(pageUrl)
    ? `${base}/words?url=${encodeURIComponent(pageUrl)}`
    : `${base}/words`;
  await send({ type: "rf:openReadflow", url });
});
$("open-notebook").addEventListener("click", async () => {
  const base = currentState?.config?.serverUrl || "http://127.0.0.1:3000";
  await send({ type: "rf:openReadflow", url: `${base}/notebook` });
});

$("chat-stream").addEventListener("click", async (e) => {
  const btn = e.target.closest?.("button[data-act]");
  if (!btn) return;
  if (btn.dataset.act === "lk-speak") {
    speakText(btn.dataset.word || "");
    return;
  }
  if (btn.dataset.act === "lk-stop") {
    stopActiveLookup();
    return;
  }
  if (btn.dataset.act === "lk-drop-queue") {
    dropQueuedLookup(Number(btn.dataset.idx));
    return;
  }
  if (btn.dataset.act === "lk-card") {
    const idx = Number(btn.dataset.idx);
    const entry = chatHistory[idx];
    if (entry) void triggerSidePanelMakeCard(entry);
    return;
  }
  if (btn.dataset.act === "make-active-card") {
    const idx = Number(btn.dataset.idx);
    if (Number.isFinite(idx) && chatHistory[idx]) chatHistory[idx].suggestionDismissed = true;
    const activeLk = latestActiveLookup();
    if (activeLk) void triggerSidePanelMakeCard(activeLk);
    return;
  }
  if (btn.dataset.act === "dismiss-suggest") {
    const idx = Number(btn.dataset.idx);
    if (Number.isFinite(idx) && chatHistory[idx]) {
      chatHistory[idx].suggestionDismissed = true;
      renderChat();
    }
    return;
  }
  if (btn.dataset.act === "open-cards") {
    const base = currentState?.config?.serverUrl || "http://127.0.0.1:3000";
    await send({ type: "rf:openReadflow", url: `${base}/words?status=pending` });
    return;
  }
  if (btn.dataset.act === "retry-chat") {
    const idx = Number(btn.dataset.idx);
    const aiTurn = chatHistory[idx];
    if (!aiTurn || aiTurn.role !== "assistant" || !aiTurn.reqMeta) return;
    aiTurn.content = "";
    aiTurn.errorText = "";
    if (chatStreaming) {
      const prevUser = idx > 0 && chatHistory[idx - 1]?.role === "user" ? chatHistory[idx - 1].content : aiTurn.reqMeta.effectiveQuestion;
      chatQueue.push({ q: prevUser, ...aiTurn.reqMeta });
      chatHistory.splice(idx, 1);
      if (idx > 0 && chatHistory[idx - 1]?.role === "user") chatHistory.splice(idx - 1, 1);
      renderQueueTray();
      renderChat();
    } else {
      void runChatTurn(aiTurn);
    }
    return;
  }
  if (btn.dataset.act === "retry-card") {
    const idx = Number(btn.dataset.idx);
    const runBlock = chatHistory[idx];
    if (!runBlock || runBlock.role !== "card_run") return;
    const entry = chatHistory.find((m) => m.role === "lookup" && m.contextId === runBlock.contextId) || {
      contextId: runBlock.contextId,
      word: runBlock.word,
      cardStatus: "failed",
      cancelled: false,
    };
    void triggerSidePanelMakeCard(entry, { force: true, reuseRun: runBlock });
    return;
  }
  if (btn.dataset.act === "pin-prompt") {
    const idx = Number(btn.dataset.idx);
    const msgItem = chatHistory[idx];
    const text = String(msgItem?.content || "").trim();
    if (!text) return;
    const cur = getQuickPrompts();
    if (!cur.includes(text)) {
      await saveQuickPrompts([text, ...cur]);
    }
    return;
  }
  if (btn.dataset.act === "lk-cancel") {
    const idx = Number(btn.dataset.idx);
    const entry = chatHistory[idx];
    if (!entry || !entry.contextId || entry.cancelled) return;
    btn.disabled = true;
    try {
      await send({ type: "rf:unrecord", wordId: entry.wordId, contextId: entry.contextId });
      entry.cancelled = true;
      if (currentSummary && entry.wordId) {
        currentSummary.sessionWords = (currentSummary.sessionWords || []).filter(
          (w) => String(w.id) !== String(entry.wordId),
        );
        renderWordList();
      }
      renderChat();
    } catch {
      btn.disabled = false;
    }
  }
});

$("queue-head").addEventListener("click", () => {
  $("queue-tray").classList.toggle("collapsed");
});
$("queue-list").addEventListener("click", (e) => {
  const btn = e.target.closest?.("button[data-q-act]");
  if (!btn) return;
  const act = btn.dataset.qAct;
  const kind = btn.dataset.qKind;
  const idx = Number(btn.dataset.qIdx);
  if (kind === "lookup") {
    if (act === "del") dropQueuedLookup(idx);
    else if (act === "run") runQueuedLookupNow(idx);
  } else if (kind === "chat") {
    if (act === "del") {
      if (idx >= 0 && idx < chatQueue.length) {
        chatQueue.splice(idx, 1);
        renderQueueTray();
      }
    } else if (act === "run") {
      if (idx >= 0 && idx < chatQueue.length) {
        const [picked] = chatQueue.splice(idx, 1);
        if (picked) {
          chatQueue.unshift(picked);
          renderQueueTray();
          if (chatPort) {
            try {
              chatPort.disconnect();
            } catch {
              /* 忽略 */
            }
          } else {
            drainChatQueue();
          }
        }
      }
    }
  }
});

$("chat-send").addEventListener("click", () => {
  closeSlashMenu();
  void sendPageChat($("chat-input").value);
});
$("slash-toggle").addEventListener("click", (e) => {
  e.stopPropagation();
  if (slashOpen) closeSlashMenu();
  else openSlashMenu("");
});
$("slash-menu").addEventListener("click", (e) => {
  const btn = e.target.closest?.(".slash-item");
  if (!btn) return;
  pickSlashPreset(Number(btn.dataset.slashIdx));
});
$("chat-input").addEventListener("input", () => {
  const val = $("chat-input").value;
  $("chat-send").classList.toggle("ready", Boolean(val.trim()));
  if (val.startsWith("/")) {
    openSlashMenu(val.slice(1));
  } else if (slashOpen) {
    closeSlashMenu();
  }
});
$("chat-input").addEventListener("keydown", (e) => {
  if (slashOpen) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      slashActiveIdx = (slashActiveIdx + 1) % slashItems.length;
      renderSlashMenu();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      slashActiveIdx = (slashActiveIdx - 1 + slashItems.length) % slashItems.length;
      renderSlashMenu();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      pickSlashPreset(slashActiveIdx);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closeSlashMenu();
      return;
    }
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    void sendPageChat($("chat-input").value);
  }
});
$("chat-ctx-clear").addEventListener("click", () => {
  explicitQuote = null;
  renderSelectedCtx();
  if (slashOpen) openSlashMenu("");
});

/* 划选 AI 回答中的任意一句 → 弹出「引用追问」浮钮（对齐网站阅读页） */
$("chat-stream").addEventListener("mouseup", () => {
  const sel = window.getSelection?.();
  const text = sel && !sel.isCollapsed ? sel.toString().trim() : "";
  if (!text || text.length < 2) {
    hideAiQuotePop();
    return;
  }
  const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
  if (!anchorEl?.closest?.(".msg-ai, .lk-ai")) {
    hideAiQuotePop();
    return;
  }
  let rect = null;
  try {
    rect = sel.getRangeAt(0).getBoundingClientRect();
  } catch {
    rect = null;
  }
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    hideAiQuotePop();
    return;
  }
  pendingAiQuote = text.slice(0, 600);
  const pop = $("ai-quote-pop");
  pop.hidden = false;
  const top = Math.max(8, rect.top - 34);
  const left = Math.max(10, Math.min(rect.left + rect.width / 2 - 36, window.innerWidth - 90));
  pop.style.top = `${Math.round(top)}px`;
  pop.style.left = `${Math.round(left)}px`;
});

$("ai-quote-pop").addEventListener("click", (e) => {
  e.stopPropagation();
  if (!pendingAiQuote) return;
  explicitQuote = { kind: "ai_reply", text: pendingAiQuote };
  hideAiQuotePop();
  window.getSelection?.()?.removeAllRanges?.();
  renderSelectedCtx();
  $("chat-input").focus();
});

$("card-toast-open").addEventListener("click", async () => {
  $("card-toast").hidden = true;
  if (cardToastUrl) {
    await send({ type: "rf:openReadflow", url: cardToastUrl });
  }
});
$("card-toast-close").addEventListener("click", () => {
  $("card-toast").hidden = true;
});

document.addEventListener("click", (e) => {
  if (slashOpen && !$("chat-box").contains(e.target)) {
    closeSlashMenu();
  }
  if (pendingAiQuote && e.target !== $("ai-quote-pop") && !$("chat-stream").contains(e.target)) {
    hideAiQuotePop();
  }
});

/* ---------- 实时监听本标签页刷新、选区引用与翻译错误（按 boundTabId 严格隔离，切标签页绝不清空对话） ---------- */

chrome.tabs?.onUpdated?.addListener((tabId, info) => {
  if (boundTabId != null && tabId === boundTabId && (info.status === "complete" || info.url)) {
    void refreshTab();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // 响应 background 的实时存活探针：仅当本侧边栏绑定了目标 tabId 且当前可见时才回 open: true
  if (msg?.type === "rf:pingSidePanel") {
    if (
      document.visibilityState !== "hidden" &&
      (boundTabId == null || msg.tabId == null || boundTabId === msg.tabId)
    ) {
      sendResponse({ open: true, tabId: boundTabId });
      return false;
    }
    return false;
  }

  const fromTabId = msg?.tabId ?? msg?.handoff?.tabId ?? sender?.tab?.id ?? null;
  if (boundTabId != null && fromTabId != null && fromTabId !== boundTabId) return;

  if (msg?.type === "rf:pageSummaryUpdated" && msg.summary && currentSummary) {
    currentSummary = {
      ...currentSummary,
      sessionWords: msg.summary.sessionWords || [],
      onOwnSite: Boolean(msg.summary.onOwnSite),
      translating: Boolean(msg.summary.translating),
    };
    renderTranslateState();
    renderWordList();
  } else if (msg?.type === "rf:sidePanelHandoff" && msg.handoff?.word) {
    void chrome.storage.local.remove("pendingSidePanelHandoff").catch(() => {});
    applySidePanelHandoff(msg.handoff);
  } else if (msg?.type === "rf:selectionContext" && msg.selection?.word) {
    if (msg.selection.autoLookup) {
      // 短词/短语：进入查词队列（若无正在执行的词则立刻开始，否则排队等待，绝不强杀正在生成的词）
      enqueueSidePanelLookup(msg.selection);
    } else {
      // 长句/整段：不自动出速查卡，也不插入「切换至」，直接挂到底部引用框等你提问
      explicitQuote = {
        kind: "passage",
        text: msg.selection.word,
        sentence: msg.selection.sentence || "",
        url: msg.selection.url || "",
        title: msg.selection.title || "",
      };
      renderSelectedCtx();
    }
  } else if (msg?.type === "rf:translateError" && msg.error) {
    if (currentSummary) currentSummary.translating = false;
    renderTranslateState();
    showMsg("action-msg", `翻译失败：${msg.error}`, "err");
  } else if (msg?.type === "rf:cardStatusUpdated") {
    let touched = false;
    for (const m of chatHistory) {
      if (m.role === "lookup" && m.contextId === msg.contextId && msg.status) {
        m.cardStatus = msg.status;
        touched = true;
      } else if (m.role === "card_run" && m.contextId === msg.contextId && msg.status) {
        m.status = msg.status;
        m.cardCount = Number(msg.cardCount || 0);
        m.error = msg.error || "";
        touched = true;
      }
    }
    if (touched) renderChat();
    showCardToast(msg);
  }
});

void loadAll();
