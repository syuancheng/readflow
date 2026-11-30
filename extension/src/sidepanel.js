"use strict";

const $ = (id) => document.getElementById(id);

let currentState = null;
let currentSummary = null;
let activeWordTab = "matched"; // "matched" | "session"
let chatHistory = []; // [{ role: 'user'|'assistant', content: string }]
let chatPort = null;
let chatStreaming = false;
let selectedCtx = null; // { word, sentence, url, title }

function renderSelectedCtx() {
  const label = $("chat-ctx-label");
  const clr = $("chat-ctx-clear");
  if (selectedCtx?.word) {
    const short = selectedCtx.word.length > 22 ? `${selectedCtx.word.slice(0, 22)}…` : selectedCtx.word;
    label.textContent = `针对「${short}」提问`;
    clr.hidden = false;
    $("chat-input").placeholder = `针对「${short}」向 AI 老师提问…`;
  } else {
    label.textContent = "结合当前网页";
    clr.hidden = true;
    $("chat-input").placeholder = "输入问题，结合当前网页向 AI 老师提问…";
  }
}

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

function renderState(state) {
  currentState = state;
  const c = state.config;
  $("server").value = c.serverUrl || "";
  $("token").value = c.token || "";
  $("lang").value = c.language || "en";
  $("translate-style").value = c.translateStyle || "default";
  $("translate-display").value = c.translateDisplay || "wavy";
  $("bilingual-switch").classList.toggle("on", c.bilingual !== false);
  $("enabled-switch").classList.toggle("on", Boolean(c.enabled));

  const dot = $("status-dot");
  const txt = $("status-text");
  if (!c.token) {
    dot.classList.add("err");
    txt.textContent = "未填写 Token";
    $("settings-panel").hidden = false;
  } else if (state.syncError) {
    dot.classList.add("err");
    txt.textContent = "同步失败 · 点击重试";
  } else {
    dot.classList.remove("err");
    txt.textContent = `学习态 · 已同步 ${state.count} 词`;
  }
}

function renderWordList() {
  const listEl = $("word-list");
  const matched = currentSummary?.matchedWords || [];
  const session = currentSummary?.sessionWords || [];
  $("matched-count").textContent = String(matched.length);
  $("session-count").textContent = String(session.length);
  $("tab-matched").classList.toggle("active", activeWordTab === "matched");
  $("tab-session").classList.toggle("active", activeWordTab === "session");

  if (!currentSummary?.importable) {
    listEl.className = "empty-tip";
    listEl.textContent = currentSummary?.reason || "打开任意英文网页即可查看本页词汇";
    return;
  }
  if (currentSummary.onOwnSite) {
    listEl.className = "empty-tip";
    listEl.textContent = "当前在 ReadFlow 站内，无需插件高亮";
    return;
  }

  const items = activeWordTab === "matched" ? matched : session;
  if (!items.length) {
    listEl.className = "empty-tip";
    listEl.textContent =
      activeWordTab === "matched"
        ? "本页暂未命中已存旧词（点击网页单词即可查词并收进词库）"
        : "本页还没有新收的词，在左侧网页点任意单词试试";
    return;
  }

  listEl.className = "";
  listEl.innerHTML = items
    .map(
      (w) => `
      <button class="word-item" type="button" data-id="${esc(w.id)}" data-text="${esc(w.text)}">
        <div>
          <div class="word-main">${esc(w.text)}</div>
          ${w.gloss ? `<div class="word-gloss">${esc(w.gloss)}</div>` : ""}
        </div>
        ${w.count ? `<span class="word-cnt">×${w.count}</span>` : `<span class="word-cnt">新收</span>`}
      </button>`,
    )
    .join("");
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
      : `学习态 · 已同步 ${currentState.count} 词`;
  }
}

function renderSummary(summary) {
  currentSummary = summary;
  const tab = summary?.tab;
  $("page-host").textContent = tab?.host || "当前页面";
  $("page-title-mini").textContent = tab?.title || "—";
  $("import-btn").disabled = !summary?.importable || !currentState?.config?.token;
  $("translate-btn").disabled = !summary?.importable || !currentState?.config?.token;
  renderTranslateState();
  renderWordList();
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
    showMsg("action-msg", `保存配置失败：${err.message}`, "err");
  }
}

/* ---------- 事件绑定 ---------- */

$("settings-toggle").addEventListener("click", () => {
  $("settings-panel").hidden = !$("settings-panel").hidden;
});
$("settings-close").addEventListener("click", () => {
  $("settings-panel").hidden = true;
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
      setTimeout(() => {
        $("settings-panel").hidden = true;
      }, 600);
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
    $("status-text").textContent = `同步失败`;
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
$("enabled-switch").addEventListener("click", (e) => {
  const next = !e.currentTarget.classList.contains("on");
  void updateConfigPatch({ enabled: next });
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
        r?.translating ? "已开启按屏双语翻译，向下滚动自动续翻" : "已取消翻译，恢复纯英文学习态",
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

$("tab-matched").addEventListener("click", () => {
  activeWordTab = "matched";
  renderWordList();
});
$("tab-session").addEventListener("click", () => {
  activeWordTab = "session";
  renderWordList();
});
$("open-notebook").addEventListener("click", async () => {
  const base = currentState?.config?.serverUrl || "http://127.0.0.1:3000";
  await send({ type: "rf:openReadflow", url: `${base}/notebook` });
});

$("word-list").addEventListener("click", async (e) => {
  const item = e.target.closest?.(".word-item");
  if (!item) return;
  try {
    const r = await send({
      type: "rf:scrollToWord",
      tabId: currentSummary?.tab?.id,
      wordId: item.dataset.id,
      text: item.dataset.text,
      openCard: true,
    });
    if (r && r.ok === false && r.error) showMsg("action-msg", r.error, "err");
  } catch (err) {
    showMsg("action-msg", err.message, "err");
  }
});

function renderChat() {
  const log = $("chat-log");
  const clearBtn = $("chat-clear");
  if (!chatHistory.length) {
    log.hidden = true;
    log.innerHTML = "";
    clearBtn.hidden = true;
    return;
  }
  log.hidden = false;
  clearBtn.hidden = false;
  log.innerHTML = chatHistory
    .map(
      (m) =>
        `<div class="chat-msg ${m.role === "user" ? "user" : "ai"}">${esc(m.content || (chatStreaming ? "思考中…" : ""))}</div>`,
    )
    .join("");
  log.scrollTop = log.scrollHeight;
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
  chatStreaming = false;
  chatHistory = [];
  $("chat-hint").hidden = true;
  renderChat();
}

async function sendPageChat(questionText) {
  const q = String(questionText || "").trim();
  if (!q || chatStreaming) return;
  if (!currentState?.config?.token) {
    $("chat-hint").hidden = false;
    $("chat-hint").textContent = "请先在右上角「设置」里填好插件 Token";
    return;
  }
  $("chat-hint").hidden = true;
  $("chat-input").value = "";
  const historyForReq = chatHistory.slice(-8);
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
    /* 提取失败仍允许按标题问答 */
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

$("chat-send").addEventListener("click", () => void sendPageChat($("chat-input").value));
$("chat-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    void sendPageChat($("chat-input").value);
  }
});
$("chat-clear").addEventListener("click", resetChat);
$("chat-ctx-clear").addEventListener("click", () => {
  selectedCtx = null;
  renderSelectedCtx();
});
document.querySelectorAll(".chat-chip").forEach((btn) => {
  btn.addEventListener("click", () => void sendPageChat(btn.dataset.q));
});

/* ---------- 实时监听标签页切换与页面词汇更新 ---------- */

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
      matchedWords: msg.summary.matchedWords || [],
      sessionWords: msg.summary.sessionWords || [],
      onOwnSite: Boolean(msg.summary.onOwnSite),
      translating: Boolean(msg.summary.translating),
    };
    renderTranslateState();
    renderWordList();
  } else if (msg?.type === "rf:selectionContext" && msg.selection?.word) {
    selectedCtx = msg.selection;
    renderSelectedCtx();
  } else if (msg?.type === "rf:translateError" && msg.error) {
    if (currentSummary) currentSummary.translating = false;
    renderTranslateState();
    showMsg("action-msg", `翻译失败：${msg.error}`, "err");
  }
});

void loadAll();
