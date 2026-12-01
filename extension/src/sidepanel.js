"use strict";

const $ = (id) => document.getElementById(id);

/** 与 background 保持长连接（带断线自动重连），配合 getContexts 双保险检测侧边栏开启状态 */
let presencePort = null;
function connectPresencePort() {
  try {
    presencePort = chrome.runtime.connect({ name: "rf:sidepanelPresence" });
    presencePort.onDisconnect.addListener(() => {
      presencePort = null;
      setTimeout(connectPresencePort, 1000);
    });
  } catch {
    /* 扩展重载或关闭时忽略 */
  }
}
connectPresencePort();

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

let chatHistory = []; // [{ role: 'user'|'assistant'|'lookup'|'divider', ... }]
let chatPort = null;
let chatStreaming = false;
let lookupPort = null;
let lookupSeq = 0;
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

/** 轻量 Markdown 渲染：支持加粗、行内代码、无序列表与分段，让全屏对话清晰易读 */
function renderMd(raw) {
  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const lines = String(raw || "").split(/\r?\n/);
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
        const ipa = m.phonetic ? `<span class="lk-ipa">/${esc(normalizePhonetic(m.phonetic))}/</span>` : "";
        const dictBlock = m.dictLoading
          ? `<div class="lk-dict" style="color:var(--ink-3);">查词典中…</div>`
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
              ? `<p style="color:var(--ink-3);">正在生成语境释义…</p>`
              : "";
        const aiBlock = aiBody ? `<div class="lk-ai">${aiBody}</div>` : "";
        const suggestBlock =
          aiSuggest && m.contextId && !m.cancelled && m.cardStatus !== "ready" && m.cardStatus !== "pushed"
            ? `<div class="card-suggest">
                <span>${esc(aiSuggest)}</span>
                <button class="card-suggest-btn" type="button" data-act="lk-card" data-idx="${idx}">做成卡片</button>
              </div>`
            : "";
        const footText = m.cancelled
          ? "已取消记录"
          : m.contextId
            ? m.cardStatus === "ready" || m.cardStatus === "pushed"
              ? "✓ 已自动记入词库 · 已制卡"
              : "✓ 已自动记入词库"
            : m.dictLoading
              ? "记录中…"
              : "仅词典速查";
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
            ${cancelBtn}
          </div>
          ${dictBlock}
          ${aiBlock}
          ${suggestBlock}
          <div class="lk-foot"><span>${footText}</span></div>
        </div>`;
      }
      const { body: aiMain, suggestion } = splitCardSuggestion(m.content || "");
      const activeLk = latestActiveLookup();
      const aiSuggestHtml =
        suggestion && activeLk
          ? `<div class="card-suggest">
              <span>${esc(suggestion)}</span>
              <button class="card-suggest-btn" type="button" data-act="make-active-card">做成卡片</button>
            </div>`
          : "";
      return `<div class="msg-ai">${
        aiMain ? renderMd(aiMain) : `<p style="color:var(--ink-3);">AI 老师思考中…</p>`
      }${aiSuggestHtml}</div>`;
    })
    .join("");
  stream.scrollTop = stream.scrollHeight;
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
  chatStreaming = false;
  $("chat-send").disabled = false;
  chatHistory = [];
  $("chat-hint").hidden = true;
  renderChat();
}

/** 方案 B：侧边栏打开时选中短词/短语，直接在对话区展示词典 + 一句话 AI 语境释义，同时保留底部引用框便于追问 */
async function runSidePanelLookup(sel) {
  if (!sel?.word || !currentState?.config?.token) return;
  if (currentView !== "chat") setView("chat");
  abortLookupPort();
  const seq = ++lookupSeq;

  const entry = {
    role: "lookup",
    word: sel.word,
    phonetic: "",
    dictTrans: "",
    dictLoading: true,
    aiText: "",
    aiLoading: true,
    aiError: "",
    wordId: "",
    contextId: "",
    cardStatus: "none",
    cancelled: false,
    content: "",
  };
  if (chatHistory.length > 0) {
    chatHistory.push({ role: "divider", label: sel.word });
  }
  chatHistory.push(entry);
  renderChat();

  let contextLayers = { sentence: sel.sentence || "", nearContext: [] };
  let signals = undefined;

  try {
    if (sel.recordBody) {
      const res = await send({ type: "rf:record", body: sel.recordBody });
      if (seq !== lookupSeq) return;
      const payload = res?.json ?? res;
      entry.dictLoading = false;
      if (payload?.quote) {
        entry.word = payload.quote;
        entry.phonetic = payload.dict?.entry?.phonetic || "";
        entry.dictTrans = cleanTranslation(payload.dict?.entry?.translation || "");
        entry.wordId = payload.wordId || "";
        entry.contextId = payload.contextId || "";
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
        if (payload.contextLayers) contextLayers = payload.contextLayers;
        if (payload.signals) signals = { ...payload.signals, dictHit: Boolean(payload.dict?.entry) };
        if (payload.wordId && currentSummary) {
          const gloss = entry.dictTrans.split(/[\n；;]/)[0]?.trim() || payload.gloss || "";
          const prev = currentSummary.sessionWords || [];
          currentSummary.sessionWords = [
            { id: String(payload.wordId), text: entry.word, gloss, recordedAt: Date.now() },
            ...prev.filter((w) => String(w.id) !== String(payload.wordId)),
          ];
          renderWordList();
        }
      }
    } else {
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
    }
  } catch (err) {
    if (seq !== lookupSeq) return;
    entry.dictLoading = false;
    entry.aiError = err instanceof Error ? err.message : "查询失败";
    entry.aiLoading = false;
    renderChat();
    return;
  }

  entry.content = [entry.word, entry.dictTrans].filter(Boolean).join(" — ");
  renderChat();

  const port = chrome.runtime.connect({ name: "rf:explainStream" });
  lookupPort = port;
  const ctxId = entry.contextId;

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
      renderChat();
      try {
        port.disconnect();
      } catch {
        /* 忽略 */
      }
      if (lookupPort === port) lookupPort = null;
    } else if (msg?.done) {
      entry.aiLoading = false;
      entry.content = [entry.word, entry.dictTrans, entry.aiText].filter(Boolean).join("\n");
      renderChat();
      if (ctxId && entry.aiText.trim()) {
        void send({ type: "rf:gloss", body: { contextId: ctxId, turns: [{ text: entry.aiText.trim() }] } }).catch(() => {});
      }
      try {
        port.disconnect();
      } catch {
        /* 忽略 */
      }
      if (lookupPort === port) lookupPort = null;
    }
  });

  port.onDisconnect.addListener(() => {
    if (lookupPort === port) lookupPort = null;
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
      ...(signals ? { signals } : {}),
    },
  });
}

async function sendPageChat(questionText) {
  const q = String(questionText || "").trim();
  if (!q || chatStreaming) return;
  if (!currentState?.config?.token) {
    $("chat-hint").hidden = false;
    $("chat-hint").textContent = "请先在「设置」里填好插件 Token";
    return;
  }
  // 用户直接发「做成卡片 / 制卡」时，按网站同款交互直接发起制卡
  if (/^(?:帮我|请|把这个|把这词)?\s*(?:做成?卡片|制卡|做张卡)[。！!]?$/.test(q)) {
    $("chat-input").value = "";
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

  // 上下文智能隔离：只带「最新查词之后」的完整对话 + 一句「本页此前查过的词」极简摘要（既省 token 又不丢跨词对比能力）
  let topicStart = 0;
  for (let i = chatHistory.length - 1; i >= 0; i--) {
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
  const recentTurns = chatHistory
    .slice(topicStart)
    .filter((m) => m.role !== "divider" && m.content)
    .slice(-8)
    .map((m) => ({ role: m.role === "lookup" ? "assistant" : m.role, content: m.content }));
  const historyForReq = earlierWords.length
    ? [{ role: "assistant", content: `本页此前查过的词：${earlierWords.slice(-8).join("；")}` }, ...recentTurns]
    : recentTurns;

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

  chatHistory.push({ role: "user", content: q });
  const aiTurn = { role: "assistant", content: "" };
  chatHistory.push(aiTurn);
  chatStreaming = true;
  $("chat-send").disabled = true;
  renderChat();

  let page = { url: currentSummary?.tab?.url || "", title: currentSummary?.tab?.title || "", text: "" };
  try {
    const extracted = await send({ type: "rf:getPageText", tabId: currentSummary?.tab?.id });
    if (extracted && typeof extracted.text === "string") page = extracted;
  } catch {
    /* 提取失败仍按标题与选中内容问答 */
  }

  const port = chrome.runtime.connect({ name: "rf:pageChatStream" });
  chatPort = port;

  port.onMessage.addListener((msg) => {
    if (msg.chunk) {
      aiTurn.content += msg.chunk;
      renderChat();
    } else if (msg.error) {
      aiTurn.content = aiTurn.content || `提问失败：${msg.error}`;
      chatStreaming = false;
      $("chat-send").disabled = false;
      renderChat();
      try {
        port.disconnect();
      } catch {
        /* 忽略 */
      }
    } else if (msg.done) {
      chatStreaming = false;
      $("chat-send").disabled = false;
      renderChat();
      try {
        port.disconnect();
      } catch {
        /* 忽略 */
      }
    }
  });

  port.onDisconnect.addListener(() => {
    if (chatPort === port) chatPort = null;
    if (chatStreaming) {
      chatStreaming = false;
      $("chat-send").disabled = false;
      renderChat();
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

async function refreshTab() {
  try {
    const summary = await send({ type: "rf:getTabSummary" });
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
    if (h && Date.now() - Number(h.at || 0) < 15_000) {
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
  await send({ type: "rf:openReadflow", url: `${base}/words` });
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
  if (btn.dataset.act === "lk-card") {
    const idx = Number(btn.dataset.idx);
    const entry = chatHistory[idx];
    if (entry) void triggerSidePanelMakeCard(entry);
    return;
  }
  if (btn.dataset.act === "make-active-card") {
    const activeLk = latestActiveLookup();
    if (activeLk) void triggerSidePanelMakeCard(activeLk);
    return;
  }
  if (btn.dataset.act === "open-cards") {
    const base = currentState?.config?.serverUrl || "http://127.0.0.1:3000";
    await send({ type: "rf:openReadflow", url: `${base}/words?status=pending` });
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

/* ---------- 实时监听标签页切换、选区引用与翻译错误 ---------- */

chrome.tabs?.onActivated?.addListener(() => {
  showMsg("action-msg", "");
  $("after-import").hidden = true;
  activeWordCtx = null;
  explicitQuote = null;
  hideAiQuotePop();
  renderSelectedCtx();
  resetChat();
  void refreshTab();
});

chrome.tabs?.onUpdated?.addListener((_tabId, info, tab) => {
  if (tab.active && (info.status === "complete" || info.url)) {
    void refreshTab();
  }
});

chrome.runtime.onMessage.addListener((msg) => {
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
      // 短词/短语：上方直接展示「切换至：xxx」与速查卡片，底部不再重复挂引用框
      activeWordCtx = msg.selection;
      explicitQuote = null;
      renderSelectedCtx();
      void runSidePanelLookup(msg.selection);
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
