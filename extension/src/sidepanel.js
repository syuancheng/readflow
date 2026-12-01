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

let chatHistory = []; // [{ role: 'user'|'assistant'|'lookup', ... }]
let chatPort = null;
let chatStreaming = false;
let lookupPort = null;
let lookupSeq = 0;
let selectedCtx = null; // { word, sentence, url, title }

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
  if (selectedCtx?.word) {
    box.hidden = false;
    body.textContent = selectedCtx.word;
    body.title = selectedCtx.word;
    $("chat-input").placeholder = "就选中内容提问，或按 / 唤出常用提问…";
  } else {
    box.hidden = true;
    body.textContent = "";
    $("chat-input").placeholder = "输入问题，或按 / 唤出常用提问…";
  }
}

/* ---------- 折叠式 / 快捷键常用提问浮层 ---------- */

let slashOpen = false;
let slashItems = [];
let slashActiveIdx = 0;

function latestActiveLookup() {
  for (let i = chatHistory.length - 1; i >= 0; i--) {
    const m = chatHistory[i];
    if (m.role === "lookup" && m.contextId && !m.cancelled) return m;
  }
  return null;
}

function getSlashPresets() {
  if (selectedCtx?.word) {
    const activeLk = latestActiveLookup();
    const list = [
      { title: "词性与用法", desc: "词性、搭配与语境辨析", q: "讲讲选中内容在原句里的词性、用法和常见搭配" },
      { title: "拆解句子结构", desc: "主干、修饰关系与难点", q: "拆解包含选中内容的整句话结构，指出主干和修饰关系" },
      { title: "再给 2 个例句", desc: "同义地道例句 + 中文", q: "用选中内容在这句里的意思，再给 2 个地道英文例句并附中文翻译" },
      { title: "通俗翻译这段", desc: "自然流畅中文译文", q: "把上面选中的这段内容翻译成自然流畅的中文" },
      { title: "总结全文要点", desc: "3 句话概括当前网页", q: "用 3 句话总结这篇网页的核心要点" },
    ];
    if (activeLk && activeLk.word.toLowerCase() === selectedCtx.word.trim().toLowerCase()) {
      list.unshift({
        title: "做成卡片",
        desc: "生成复习卡片并同步到网站",
        action: "makeCard",
        entry: activeLk,
      });
    }
    return list;
  }
  return [
    { title: "总结全文要点", desc: "3 句话概括当前网页", q: "用 3 句话总结这篇网页的核心要点" },
    { title: "挑 3 个好表达", desc: "地道英文表达 + 原句讲解", q: "挑出这篇网页里 3 个最值得学的地道英文表达并结合原句讲解" },
    { title: "拆解最难长句", desc: "挑出 2 个难句讲清主干", q: "挑出这篇网页里最难的 2 个长难句并拆解主干结构" },
  ];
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

function lookupCardBtnHtml(m, idx) {
  if (!m.contextId || m.cancelled) return "";
  const st = m.cardStatus || "none";
  if (st === "generating") {
    return `<button class="lk-card-btn" type="button" data-act="lk-card" data-idx="${idx}" disabled>制卡中…</button>`;
  }
  if (st === "ready" || st === "pushed") {
    return `<button class="lk-card-btn" type="button" data-act="lk-card" data-idx="${idx}">查看卡片 ↗</button>`;
  }
  if (st === "failed") {
    return `<button class="lk-card-btn" type="button" data-act="lk-card" data-idx="${idx}">重试制卡</button>`;
  }
  return `<button class="lk-card-btn" type="button" data-act="lk-card" data-idx="${idx}">做成卡片</button>`;
}

async function triggerSidePanelMakeCard(entry) {
  if (!entry?.contextId || entry.cancelled) return;
  const st = entry.cardStatus || "none";
  if (st === "generating") return;
  if (st === "ready" || st === "pushed") {
    const base = currentState?.config?.serverUrl || "http://127.0.0.1:3000";
    await send({ type: "rf:openReadflow", url: `${base}/words?status=pending` });
    return;
  }
  entry.cardStatus = "generating";
  renderChat();
  try {
    const res = await send({
      type: "rf:cardGenerate",
      contextId: entry.contextId,
      word: entry.word,
      force: st === "failed",
      tabId: currentSummary?.tab?.id,
    });
    if (res?.ok === false) throw new Error(res.error || "制卡发起失败");
  } catch (err) {
    entry.cardStatus = "failed";
    renderChat();
    showCardToast({
      word: entry.word,
      status: "failed",
      error: err instanceof Error ? err.message : "制卡失败",
    });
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
  const card = $("word-list-card");
  const listEl = $("word-list");
  const session = currentSummary?.sessionWords || [];
  $("session-count").textContent = String(session.length);
  if (!session.length) {
    card.hidden = true;
    listEl.innerHTML = "";
    return;
  }
  listEl.innerHTML = session
    .map(
      (w) => `
      <button class="word-item" type="button" data-id="${esc(w.id)}" data-text="${esc(w.text)}">
        <div>
          <div class="word-main">${esc(w.text)}</div>
          ${w.gloss ? `<div class="word-gloss">${esc(w.gloss)}</div>` : ""}
        </div>
        <span class="word-cnt">新收</span>
      </button>`,
    )
    .join("");
}

function renderSummary(summary) {
  currentSummary = summary;
  const tab = summary?.tab;
  $("page-host").textContent = tab?.host || "当前页面";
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
  stream.innerHTML = chatHistory
    .map((m, idx) => {
      if (m.role === "divider") {
        return `<div class="msg-divider"><span>切换至：${esc(m.label)}</span></div>`;
      }
      if (m.role === "user") {
        return `<div class="msg-user">${esc(m.content)}</div>`;
      }
      if (m.role === "lookup") {
        const ipa = m.phonetic ? `<span class="lk-ipa">/${esc(normalizePhonetic(m.phonetic))}/</span>` : "";
        const dictBlock = m.dictLoading
          ? `<div class="lk-dict" style="color:var(--ink-3);">查词典中…</div>`
          : m.dictTrans
            ? `<div class="lk-dict">${esc(m.dictTrans)}</div>`
            : "";
        const aiBody = m.aiError
          ? `<p style="color:var(--red);">${esc(m.aiError)}</p>`
          : m.aiText
            ? renderMd(m.aiText.replace(/^(?:语境)?释义\s*[：:]\s*/gm, ""))
            : m.aiLoading
              ? `<p style="color:var(--ink-3);">正在生成语境释义…</p>`
              : "";
        const aiBlock = aiBody ? `<div class="lk-ai">${aiBody}</div>` : "";
        const footText = m.cancelled
          ? "已取消记录"
          : m.contextId
            ? "✓ 已自动记入词库"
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
          <div class="lk-foot">
            <span>${footText}</span>
            ${lookupCardBtnHtml(m, idx)}
          </div>
        </div>`;
      }
      return `<div class="msg-ai">${
        m.content ? renderMd(m.content) : `<p style="color:var(--ink-3);">AI 老师思考中…</p>`
      }</div>`;
    })
    .join("");
  stream.scrollTop = stream.scrollHeight;
}

function abortLookupPort() {
  if (!lookupPort) return;
  try {
    lookupPort.disconnect();
  } catch {
    /* 忽略 */
  }
  lookupPort = null;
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
              if (entry.contextId === cid && st?.status) {
                entry.cardStatus = st.status;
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
  // 发起提问自动切入全屏沉浸对话视图（对标混元图 2）
  if (currentView !== "chat") setView("chat");
  $("chat-hint").hidden = true;
  $("chat-input").value = "";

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
  const ctxLabel = selectedCtx?.word
    ? `引用：${selectedCtx.word.slice(0, 36)}${selectedCtx.word.length > 36 ? "…" : ""}`
    : currentSummary?.tab?.title || "";

  chatHistory.push({ role: "user", content: q, ctxLabel });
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
      selectedWord: selectedCtx?.word || "",
      selectedSentence: selectedCtx?.sentence || "",
      question: q,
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

async function loadAll() {
  try {
    const state = await send({ type: "rf:getState" });
    renderState(state);
    await refreshTab();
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
    btn.textContent = "导入到 ReadFlow 精读";
  }
}

$("import-btn").addEventListener("click", () => void runImport(false));
$("force-import").addEventListener("click", () => void runImport(true));

$("tab-session").addEventListener("click", () => {
  const card = $("word-list-card");
  if ((currentSummary?.sessionWords || []).length > 0) {
    card.hidden = !card.hidden;
  } else {
    showMsg("action-msg", "在左侧网页按住选中任意英文词或短语即可查义并收词");
  }
});
$("open-notebook").addEventListener("click", async () => {
  const base = currentState?.config?.serverUrl || "http://127.0.0.1:3000";
  await send({ type: "rf:openReadflow", url: `${base}/notebook` });
});

$("word-list").addEventListener("click", async (e) => {
  const item = e.target.closest?.(".word-item");
  if (!item) return;
  selectedCtx = { word: item.dataset.text || "", sentence: "", url: currentSummary?.tab?.url || "", title: currentSummary?.tab?.title || "" };
  renderSelectedCtx();
  setView("chat");
  $("chat-input").focus();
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
  selectedCtx = null;
  renderSelectedCtx();
  if (slashOpen) openSlashMenu("");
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
});

/* ---------- 实时监听标签页切换、选区引用与翻译错误 ---------- */

chrome.tabs?.onActivated?.addListener(() => {
  showMsg("action-msg", "");
  $("after-import").hidden = true;
  selectedCtx = null;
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
  } else if (msg?.type === "rf:selectionContext" && msg.selection?.word) {
    selectedCtx = msg.selection;
    renderSelectedCtx();
    if (msg.selection.autoLookup) {
      void runSidePanelLookup(msg.selection);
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
      }
    }
    if (touched) renderChat();
    showCardToast(msg);
  }
});

void loadAll();
