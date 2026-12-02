/* ReadFlow 插件 · Content Script（P31）
 * 1) 已存词/短语高亮 + 悬停中文小标签（与阅读页一致）
 * 2) 右上角浮动工具条：语言 / 词数 / 同步 / 菜单
 * 3) 点词或划词 → 右侧滑出侧栏，内容与网站阅读页右栏一一对应：
 *    自动记录（可取消）、词典区、AI 对话串、问 AI 选择题、上下文
 */
(function () {
  "use strict";

  const RF = self.RFMatch;
  if (!RF || !chrome?.runtime?.sendMessage) return;

  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "INPUT", "SELECT", "OPTION",
    "CODE", "PRE", "SVG", "IFRAME", "CANVAS", "VIDEO", "AUDIO",
  ]);

  /** 选区的「块」：与阅读页的段落一一对应 */
  const BLOCK_SELECTOR =
    "p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, dd, dt, figcaption, pre";

  /** 服务端重试前会吐这个标记：丢掉它之前已经收到的半成品 */
  const STREAM_RESET = "\u0000RF_RESET\u0000";

  /** 轻查词专用提示：第一行直接给精准中文义（无「释义：」前缀），第二行用 1-2 句结合原句搭配讲清语境含义 */
  const QUICK_GLOSS_PROMPT =
    "按以下两段输出选中词/短语在这句话里的语境解释（严禁写「释义：」「语境释义：」等前缀，不要举额外例句，也不要拆解语法术语）：\n" +
    "第一行：只给出它在当前语境下最贴切的 1～2 个中文意思（用分号隔开，简洁明了）。\n" +
    "第二行：用 1～2 句自然流畅的中文，结合原句中的具体搭配说明它在这里指什么、为什么取这个意思。";

  let config = null;
  let words = [];
  let entries = [];
  let state = null;
  let host = null;
  let shadow = null;
  let bar = null;
  let panel = null;
  let toastEl = null;
  let toastTimer = null;
  let shownSidepanelHint = false;
  let cardToastEl = null;
  let cardToastTimer = null;
  let observer = null;
  let debounceTimer = null;
  /** P64：本页本次会话新收的词，实时同步给 Side Panel */
  let sessionWords = [];
  /** 本页用户显式点过「取消记录」的词 ID：即使别的文章还存着该词，本页也不再画绿线 */
  const dismissedWordIds = new Set();
  /** P65：沉浸式双语对照翻译状态 */
  let trActive = false;
  let trSeq = 0;
  let trObserver = null;
  let trQueue = [];
  let trRunning = false;
  let trObservedUrl = "";
  const trMeta = new WeakMap(); // el -> { state: 'queued'|'done', text, clones }

  /** 侧栏当前展示的数据；null = 收起 */
  let panelState = null;
  /** AI 对话串：{ ask?, text, status: loading|streaming|done|error, req? } */
  let threadTurns = [];
  /** 当前侧栏对应的词（再点一次同一个词要收起） */
  let currentWord = "";
  let menuOpen = false;
  let streamPort = null;

  /** 同一句里的连续请教次数（只在当前页面有效，刷新即清空） */
  const repeatMap = new Map();

  function send(msg) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (!res?.ok) return reject(new Error(res?.error || "插件后台出错"));
        resolve(res.result);
      });
    });
  }

  const esc = RF.escHtml;

  /* ---------- 浮动 UI（shadow DOM，隔绝网页样式） ---------- */

  const UI_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
    .rf-bar {
      position: fixed; top: 12px; right: 16px; z-index: 2147483646;
      display: flex; align-items: center; gap: 7px;
      padding: 6px 8px; border-radius: 10px;
      background: #e8f9dc; border: 1.5px solid #58a700;
      box-shadow: 0 4px 14px rgba(0,0,0,.14);
      font-size: 12px; color: #2b5c00;
    }
    .rf-logo { width: 22px; height: 22px; border-radius: 6px; background: #58a700; color: #fff;
      display: inline-flex; align-items: center; justify-content: center; font-weight: 800; font-size: 13px; }
    .rf-label { font-weight: 700; opacity: .8; }
    select, .rf-bar button { font: inherit; cursor: pointer; }
    .rf-bar select { border: 1px solid #a8e86a; border-radius: 6px; background: #fff; color: #2b5c00;
      padding: 3px 5px; font-size: 12px; font-weight: 700; max-width: 110px; }
    .rf-bar button.rf-btn { border: 1px solid #a8e86a; background: #fff; color: #2b5c00;
      border-radius: 6px; padding: 3px 8px; font-size: 11.5px; font-weight: 800; }
    .rf-bar button.rf-btn:hover { background: #d7ffb8; }
    .rf-count { min-width: 22px; text-align: center; padding: 2px 6px; border-radius: 999px;
      background: #58a700; color: #fff; font-weight: 800; font-size: 11px; }
    .rf-err { color: #b52d2d; font-size: 11px; font-weight: 700; max-width: 190px;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .rf-menu { position: absolute; top: 38px; right: 0; min-width: 180px; background: #fff;
      border: 1.5px solid #58a700; border-radius: 10px; box-shadow: 0 8px 22px rgba(0,0,0,.16);
      padding: 5px; display: none; }
    .rf-menu.on { display: block; }
    .rf-menu button { width: 100%; text-align: left; border: 0; background: transparent; color: #3c3c3c;
      padding: 8px 10px; border-radius: 7px; font-size: 12px; font-weight: 700; cursor: pointer; }
    .rf-menu button:hover { background: #f1fbe9; }

    /* P65b：腾讯混元风行内浮卡（Popover），精确定位在选词正下方，宽敞易读不遮挡网页 */
    .rf-panel {
      position: fixed; top: 80px; left: 80px; width: 440px; max-width: calc(100vw - 24px);
      max-height: min(520px, calc(100vh - 32px));
      display: none; flex-direction: column;
      background: #fff; border: 1px solid #e3f0d9; border-radius: 14px;
      box-shadow: 0 10px 32px rgba(32, 72, 12, 0.13);
      color: #2b332b; z-index: 2147483647; overflow: hidden;
      font-weight: 400;
    }
    .rf-panel.on { display: flex; }
    .rf-p-top {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 5px 12px; background: #f6fcf2;
      border-bottom: 1px solid #eaf4e2; font-size: 12px; font-weight: 500; color: #3d6b1e;
    }
    .rf-p-top-brand { display: inline-flex; align-items: center; gap: 6px; }
    .rf-p-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
      padding: 10px 14px 4px; }
    .rf-p-title { min-width: 0; }
    .rf-word { font-size: 17px; font-weight: 600; line-height: 1.35; word-break: break-word; color: #222922;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .rf-p-sub { margin-top: 3px; display: flex; align-items: center; gap: 6px; }
    .rf-ipa { border: 0; background: transparent; padding: 0; color: #7a857a; font-size: 12px;
      font-weight: 400; cursor: pointer; font-family: -apple-system, "Segoe UI", sans-serif; }
    .rf-speak { border: 1px solid #e4ece1; background: #f8fbf6; color: #4d6b3c; border-radius: 50%;
      width: 22px; height: 22px; padding: 0; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center; transition: background 0.12s, color 0.12s; }
    .rf-speak:hover { background: #eaf7e1; color: #2f6f00; border-color: #c8e6b0; }
    .rf-p-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
    .rf-cancel { border: 0; background: transparent; color: #7a857a; font-size: 11.5px; font-weight: 400;
      padding: 2px 6px; border-radius: 6px; cursor: pointer; }
    .rf-cancel:hover:not(:disabled) { background: #ffecec; color: #c62828; }
    .rf-cancel:disabled { opacity: .45; cursor: default; }
    .rf-p-x { border: 0; background: transparent; font-size: 17px; line-height: 1; color: #8c9a8c;
      padding: 0 3px; cursor: pointer; }
    .rf-p-body { flex: 1; overflow-y: auto; padding: 4px 14px 12px; }
    .rf-dict { font-size: 13px; line-height: 1.65; color: #3c3c3c; font-weight: 400; }
    .rf-trans { font-size: 13.5px; font-weight: 400; white-space: pre-wrap; margin-top: 6px; color: #2f362f; }
    .rf-lemma { margin-top: 6px; font-size: 11.5px; color: #7a857a; font-weight: 400; }
    .rf-badge { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border-radius: 6px;
      background: #f2faec; color: #3d6b1e; font-size: 11px; font-weight: 400; margin-right: 4px; }
    .rf-collins { margin-top: 6px; color: #d48806; font-size: 11.5px; font-weight: 400; }
    .rf-muted { color: #8a8a8a; font-weight: 400; }
    .rf-error { margin-top: 6px; color: #c62828; font-size: 12.5px; font-weight: 400; }
    /* 下半区：极浅绿高亮语境卡片 */
    .rf-thread { margin-top: 10px; display: flex; flex-direction: column; gap: 8px;
      padding: 9px 11px; border-radius: 10px; background: #f7fcf4; border: 1px solid #e4f3d8; }
    .rf-turn { border-top: 1px solid #eaf4e2; padding-top: 8px; }
    .rf-turn:first-child { border-top: 0; padding-top: 0; }
    .rf-turn-ask { font-size: 11.5px; font-weight: 400; color: #527a34; margin-bottom: 4px; }
    .rf-turn-text { font-size: 13px; line-height: 1.65; color: #2b332b; font-weight: 400; }
    .rf-turn-text p { margin: 0 0 5px; }
    .rf-turn-text ul { margin: 4px 0 6px; padding-left: 18px; }
    .rf-turn-text li { margin: 2px 0; }
    .rf-turn-text code { background: #eef7e7; border-radius: 4px; padding: 0 4px; }
    .rf-p-foot {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 6px 12px; border-top: 1px solid #edf5e8; background: #fafdf8;
    }
    .rf-side-ask-btn {
      border: 1px solid #d9eec9; background: #f2faec; color: #356614;
      border-radius: 999px; padding: 3px 10px; font-size: 11.5px; font-weight: 400; cursor: pointer;
    }
    .rf-side-ask-btn:hover { background: #e5f5d9; }
    .rf-p-foot-btns { display: inline-flex; align-items: center; gap: 6px; }
    .rf-card-btn {
      border: 1px solid #d9eec9; background: #fff; color: #2f5e00;
      border-radius: 999px; padding: 3px 10px; font-size: 11.5px; font-weight: 500; cursor: pointer;
    }
    .rf-card-btn:hover:not(:disabled) { background: #f2faec; border-color: #9dd86c; }
    .rf-card-btn:disabled { opacity: 0.55; cursor: default; }
    .rf-card-toast {
      position: fixed; top: 18px; right: 20px; z-index: 2147483647;
      display: none; align-items: center; gap: 10px; max-width: min(360px, calc(100vw - 32px));
      padding: 10px 14px; border-radius: 14px;
      background: #ffffff; border: 1px solid #cdebb6;
      box-shadow: 0 10px 28px rgba(32, 72, 12, 0.16);
      font-size: 12.5px; color: #222922;
    }
    .rf-card-toast.on { display: flex; }
    .rf-card-toast-msg { flex: 1; min-width: 0; line-height: 1.45; }
    .rf-card-toast-btn {
      border: 0; background: #245c00; color: #fff; border-radius: 999px;
      padding: 4px 11px; font-size: 11.5px; font-weight: 500; cursor: pointer; flex-shrink: 0;
    }
    .rf-card-toast-btn:hover { opacity: 0.9; }
    .rf-card-toast-x {
      border: 0; background: transparent; color: #8c9a8c; font-size: 16px; line-height: 1;
      padding: 0 2px; cursor: pointer; flex-shrink: 0;
    }
    .rf-sp-toast {
      position: fixed; top: 18px; left: 50%; transform: translateX(-50%) translateY(-6px);
      z-index: 2147483647; pointer-events: none; opacity: 0;
      padding: 7px 14px; border-radius: 999px;
      background: rgba(36, 92, 0, 0.92); color: #fff;
      font-size: 12px; font-weight: 500; letter-spacing: 0.01em;
      box-shadow: 0 6px 20px rgba(24, 56, 8, 0.22);
      transition: opacity 0.2s ease, transform 0.2s ease;
    }
    .rf-sp-toast.on { opacity: 1; transform: translateX(-50%) translateY(0); }
    .rf-feedback-row { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; margin-top: 8px; font-size: 12px; color: #6b6b6b; }
    .rf-fb-dot { color: #afafaf; }
    .rf-feedback-btn { border: 0; background: transparent; padding: 0; color: #6b6b6b; font-size: 12px; font-weight: 600; cursor: pointer; }
    .rf-feedback-btn.rf-feedback-on { color: #7a3cc0; font-weight: 700; }
    .rf-gloss-line { color: #245c00; font-size: 14px; font-weight: 500; margin-bottom: 5px; }
    .rf-gap { height: 6px; }
    .rf-retry { margin-top: 6px; border: 1px solid #e5e5e5; background: #fff; border-radius: 8px;
      padding: 4px 10px; font-size: 12px; font-weight: 700; color: #3c3c3c; cursor: pointer; }
    .rf-ask { margin-top: 16px; }
    .rf-ai-primary { width: 100%; padding: 10px 16px; border: 2px solid #ce82ff; border-bottom-width: 4px;
      border-radius: 12px; background: #f5ecff; color: #7a3cc0; font-size: 14px; font-weight: 800;
      cursor: pointer; }
    .rf-ai-primary:disabled { opacity: .55; cursor: default; }
    .rf-ask-menu { display: none; flex-direction: column; gap: 6px; margin-top: 8px; padding: 8px;
      border: 1px solid #e5e5e5; border-radius: 12px; background: #f7f7f7; }
    .rf-ask-menu.on { display: flex; }
    .rf-ask-chip { display: flex; align-items: center; gap: 10px; width: 100%; text-align: left;
      border: 1px solid #e5e5e5; border-radius: 10px; background: #fff; padding: 10px 12px;
      font-size: 13px; font-weight: 600; color: #3c3c3c; cursor: pointer; }
    .rf-ask-chip:hover { border-color: #58a700; background: #f1fbe7; }
    .rf-dot { width: 14px; height: 14px; border-radius: 50%; border: 2px solid #d4d4d4; flex-shrink: 0; }
    .rf-ask-chip:hover .rf-dot { border-color: #58a700; }
    .rf-ask-custom { position: relative; }
    .rf-ask-input { width: 100%; padding: 9px 40px 9px 12px; border: 1px solid #e5e5e5; border-radius: 9px;
      font-size: 13px; font-family: inherit; color: #3c3c3c; background: #fff; outline: none; }
    .rf-ask-input:focus { border-color: #58a700; }
    .rf-ask-send { position: absolute; right: 6px; top: 50%; transform: translateY(-50%);
      width: 26px; height: 26px; border: 0; border-radius: 50%; background: transparent;
      color: #58a700; display: flex; align-items: center; justify-content: center; cursor: pointer; }
    .rf-ask-send:disabled { color: #d4d4d4; cursor: default; }
    .rf-ctx { margin-top: 16px; font-size: 12px; color: #6b6b6b; border-top: 1px solid #f0f0f0;
      padding-top: 12px; }
    .rf-ctx summary { cursor: pointer; font-weight: 700; }
    .rf-ctx p { margin: 6px 0 0; white-space: pre-wrap; }
    .rf-ctx b { color: #3c3c3c; margin-right: 4px; }
  `;

  function mountUI() {
    if (host) return;
    host = document.createElement("div");
    host.id = "rf-ext-host";
    shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = UI_CSS;
    shadow.appendChild(style);

    bar = document.createElement("div");
    bar.className = "rf-bar";
    bar.innerHTML = `
      <span class="rf-logo">R</span>
      <span class="rf-label">Page language</span>
      <select class="rf-lang" title="页面语言">
        <option value="en">English</option><option value="zh">中文</option>
        <option value="ja">日本語</option><option value="fr">Français</option>
        <option value="de">Deutsch</option><option value="es">Español</option>
      </select>
      <button class="rf-btn" data-act="speak" title="朗读选中文本">🔊</button>
      <span class="rf-count" title="已同步词数">0</span>
      <button class="rf-btn" data-act="sync" title="重新同步词表">↻</button>
      <button class="rf-btn" data-act="menu">Menu ▾</button>
      <button class="rf-btn" data-act="close" title="隐藏工具条">×</button>
      <span class="rf-err"></span>
      <div class="rf-menu">
        <button data-menu="readflow">打开 ReadFlow →</button>
        <button data-menu="sync">立即同步词表</button>
        <button data-menu="popup">插件设置（点工具栏图标）</button>
        <button data-menu="disable">在本页停用高亮</button>
      </div>
    `;
    shadow.appendChild(bar);

    panel = document.createElement("aside");
    panel.className = "rf-panel";
    panel.setAttribute("aria-hidden", "true");
    shadow.appendChild(panel);

    toastEl = document.createElement("div");
    toastEl.className = "rf-sp-toast";
    shadow.appendChild(toastEl);

    cardToastEl = document.createElement("div");
    cardToastEl.className = "rf-card-toast";
    shadow.appendChild(cardToastEl);

    cardToastEl.addEventListener("click", (e) => {
      const btn = e.target.closest?.("button");
      if (!btn) return;
      e.stopPropagation();
      if (btn.dataset.act === "open-cards") {
        const url = btn.dataset.url || `${config?.serverUrl || ""}/words?status=pending`;
        void send({ type: "rf:openReadflow", url }).catch(() => {});
        cardToastEl.classList.remove("on");
      } else if (btn.dataset.act === "close-toast") {
        cardToastEl.classList.remove("on");
      }
    });

    document.documentElement.appendChild(host);

    bar.addEventListener("click", (e) => {
      e.stopPropagation();
      const btn = e.target.closest("button");
      if (!btn) return;
      const menu = bar.querySelector(".rf-menu");
      if (btn.dataset.act === "menu") {
        menu.classList.toggle("on");
        return;
      }
      if (btn.dataset.act === "sync" || btn.dataset.menu === "sync") {
        menu.classList.remove("on");
        void resync();
      } else if (btn.dataset.act === "close") {
        bar.style.display = "none";
        closePanel();
      } else if (btn.dataset.act === "speak") {
        const sel = window.getSelection()?.toString().trim();
        if (sel) speak(sel.slice(0, 600));
      } else if (btn.dataset.menu === "readflow") {
        void send({ type: "rf:openReadflow" }).catch(() => {});
      } else if (btn.dataset.menu === "disable") {
        void disableHere();
      }
    });

    const lang = bar.querySelector(".rf-lang");
    lang.addEventListener("change", () => {
      config.language = lang.value;
      void send({ type: "rf:setConfig", patch: { language: lang.value } }).catch(() => {});
    });

    panel.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      e.stopPropagation();
      e.preventDefault();
      const act = btn.dataset.act;
      if (act === "close") return closePanel();
      if (act === "cancel") return void cancelRecord();
      if (act === "speak") return speak(currentWord);
      if (act === "askSidePanel") {
        if (panelState) {
          const s = panelState;
          const aiText = threadTurns
            .map((t) => shownText(t))
            .filter(Boolean)
            .join("\n\n");
          const handoff = {
            word: s.quote,
            sentence: sentenceText(),
            phonetic: s.phonetic || "",
            dictTrans: RF.cleanTranslation(s.dict?.entry?.translation || ""),
            aiText,
            wordId: s.wordId || "",
            contextId: s.contextId || "",
            url: location.href,
            title: document.title,
          };
          closePanel();
          void send({ type: "rf:openSidePanel", handoff }).catch(() => {});
        }
        return;
      }
      if (act === "makeCard") {
        void handleMakeCard();
        return;
      }
      if (act === "ask-toggle") {
        menuOpen = !menuOpen;
        panel.querySelector(".rf-ask-menu")?.classList.toggle("on", menuOpen);
        return;
      }
      if (act === "ask-custom") return askCustom();
      if (act === "rate") {
        void rateTurn(Number(btn.dataset.idx), btn.dataset.rating);
        return;
      }
      if (act === "retry") {
        const i = Number(btn.dataset.idx);
        const turn = threadTurns[i];
        if (!turn) return;
        threadTurns.splice(i, 1);
        triggerAI(turn.req || {});
        return;
      }
      if (btn.dataset.opt !== undefined) {
        const opt = askOptions()[Number(btn.dataset.opt)];
        if (!opt) return;
        menuOpen = false;
        triggerAI(opt.req);
      }
    });

    panel.addEventListener("input", (e) => {
      if (!e.target.classList?.contains("rf-ask-input")) return;
      const sendBtn = panel.querySelector(".rf-ask-send");
      if (sendBtn) sendBtn.disabled = !e.target.value.trim();
    });

    panel.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.classList?.contains("rf-ask-input")) {
        e.preventDefault();
        askCustom();
      }
    });
  }

  function renderBar() {
    // P64/P65：所有语言、词数与设置入口已收敛进 Chrome Side Panel，不再在网页右上角显示遮挡浮条
    if (bar) bar.style.display = "none";
  }

  /* ---------- 高亮 ---------- */

  function blocked(node) {
    let el = node.parentElement;
    while (el && el !== document.documentElement) {
      if (SKIP_TAGS.has(el.tagName) || el.isContentEditable || el.id === "rf-ext-host") return true;
      if (el.classList?.contains("rf-hl")) return true;
      el = el.parentElement;
    }
    return false;
  }

  function clearHighlights() {
    const marks = document.querySelectorAll(".rf-hl[data-rf-text]");
    for (const el of marks) {
      const text = document.createTextNode(el.dataset.rfText || "");
      el.replaceWith(text);
      text.parentNode?.normalize();
    }
  }

  function makeMark(m) {
    const span = document.createElement("span");
    span.className = "rf-hl";
    span.dataset.rfId = m.entry.id;
    span.dataset.rfText = m.text;
    span.textContent = m.text;
    if (m.entry.gloss) {
      const label = document.createElement("span");
      label.className = "rf-gloss";
      label.textContent = m.entry.gloss;
      span.appendChild(label);
    }
    return span;
  }

  function applyHighlights() {
    // 方案 B：外部网页不再全页画绿色下划线，保持网页干净；只保留划词浮卡、双语对照、导入与侧边栏 AI 对话
    notifyPageSummary();
  }

  /** P64：聚合本页已高亮旧词 + 本次新收词，供 Side Panel 展示 */
  function collectPageSummary() {
    const byId = new Map();
    const marks = document.querySelectorAll(".rf-hl[data-rf-id]");
    for (const el of marks) {
      const id = el.dataset.rfId;
      if (!id) continue;
      const existing = byId.get(id);
      if (existing) {
        existing.count += 1;
      } else {
        const glossEl = el.querySelector(".rf-gloss");
        byId.set(id, {
          id,
          text: el.dataset.rfText || el.textContent || "",
          gloss: glossEl ? glossEl.textContent || "" : "",
          count: 1,
        });
      }
    }
    return {
      matchedWords: Array.from(byId.values()),
      sessionWords: sessionWords.slice(),
      onOwnSite: onOwnSite(),
      translating: trActive,
    };
  }

  /* ---------- P65：沉浸式双语对照翻译引擎（按屏懒翻 + 保留行内代码/链接/公式） ---------- */

  const TR_BLOCK_SEL = "p, li, h1, h2, h3, h4, blockquote, figcaption";
  const TR_SKIP_ANCESTOR = "nav, header, footer, aside, pre, code, script, style, noscript, textarea, input, select, button, .infobox, .navbox, .sidebar, .mw-editsection, .reflist, #rf-ext-host, .rf-tr-block";
  const TR_INLINE_KEEP = "code, a, .katex, .MathJax";

  function applyTranslateDisplayAttrs() {
    const display = config?.translateDisplay || "wavy";
    const bilingual = config?.bilingual !== false;
    document.documentElement.setAttribute("data-rf-tr-display", display);
    document.documentElement.setAttribute("data-rf-tr-bilingual", bilingual ? "1" : "0");
  }

  /** 判断文本是否值得翻译（含足够拉丁字母、不是纯中文或极短符号） */
  function shouldTranslateText(text) {
    const s = String(text || "").trim();
    if (s.length < 12) return false;
    const latin = (s.match(/[A-Za-z]/g) || []).length;
    const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
    return latin >= 6 && latin > cjk * 1.2;
  }

  /**
   * 序列化段落文本，把行内 <code> / <a> / 公式替换成 {{RF0}} 占位符并保留克隆节点。
   * 跳过 .rf-gloss（旧词上方中文小标签）和 .rf-tr-block。
   */
  function serializeBlockForTranslate(el) {
    const clones = [];
    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || "";
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const tag = node.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return "";
      if (node.classList?.contains("rf-gloss") || node.classList?.contains("rf-tr-block")) return "";
      if (node.matches?.(TR_INLINE_KEEP)) {
        const idx = clones.length;
        const clone = node.cloneNode(true);
        // 清理克隆节点里可能存在的旧词小标签
        clone.querySelectorAll?.(".rf-gloss").forEach((n) => n.remove());
        clones.push(clone);
        return `{{RF${idx}}}`;
      }
      let buf = "";
      for (const child of node.childNodes) buf += walk(child);
      return buf;
    }
    const text = walk(el).replace(/\s+/g, " ").trim();
    return { text, clones };
  }

  /** 把含 {{RF0}} 占位符的中文译文还原成带真实 <code> / <a> / 公式的 DocumentFragment */
  function buildTranslatedFragment(translated, clones) {
    const frag = document.createDocumentFragment();
    const re = /\{\{RF(\d+)\}\}/g;
    let last = 0;
    let m;
    while ((m = re.exec(translated)) !== null) {
      if (m.index > last) frag.appendChild(document.createTextNode(translated.slice(last, m.index)));
      const idx = Number(m[1]);
      if (clones[idx]) frag.appendChild(clones[idx].cloneNode(true));
      last = m.index + m[0].length;
    }
    if (last < translated.length) frag.appendChild(document.createTextNode(translated.slice(last)));
    return frag;
  }

  function wrapOriginalNodes(el) {
    if (el.querySelector(":scope > .rf-tr-orig-node")) return;
    const wrapper = document.createElement("span");
    wrapper.className = "rf-tr-orig-node";
    while (el.firstChild) wrapper.appendChild(el.firstChild);
    el.appendChild(wrapper);
  }

  function unwrapOriginalNodes(el) {
    const wrapper = el.querySelector(":scope > .rf-tr-orig-node");
    if (!wrapper) return;
    while (wrapper.firstChild) el.insertBefore(wrapper.firstChild, wrapper);
    wrapper.remove();
  }

  async function drainTranslateQueue(mySeq) {
    if (trRunning) return;
    trRunning = true;
    try {
      while (trActive && mySeq === trSeq && trQueue.length > 0) {
        const batch = trQueue.splice(0, 5);
        const segments = [];
        const valid = [];
        for (const el of batch) {
          const info = trMeta.get(el);
          if (!info || !el.isConnected) continue;
          segments.push(info.text);
          valid.push({ el, info });
          let box = el.querySelector(":scope > .rf-tr-block");
          if (!box) {
            wrapOriginalNodes(el);
            box = document.createElement("span");
            const isHeading = /^H[1-3]$/.test(el.tagName);
            box.className = `rf-tr-block rf-tr-loading${isHeading ? " rf-tr-inline" : ""}`;
            box.textContent = "翻译中…";
            el.appendChild(box);
          }
        }
        if (!segments.length) continue;

        try {
          const res = await send({
            type: "rf:translate",
            body: {
              segments,
              style: config?.translateStyle || "default",
              targetLang: "zh",
            },
          });
          if (!trActive || mySeq !== trSeq) break;
          const payload = res?.json ?? res;
          const list = Array.isArray(payload?.translations) ? payload.translations : [];
          for (let i = 0; i < valid.length; i++) {
            const { el, info } = valid[i];
            const box = el.querySelector(":scope > .rf-tr-block");
            if (!box) continue;
            const tr = String(list[i] || "").trim();
            if (!tr) {
              box.remove();
              unwrapOriginalNodes(el);
              continue;
            }
            box.classList.remove("rf-tr-loading");
            box.textContent = "";
            box.appendChild(buildTranslatedFragment(tr, info.clones));
            info.state = "done";
          }
        } catch (err) {
          // 遇到 404/401/503 等全局报错：立刻停止翻译并通知侧边栏，绝不把报错文字塞满网页正文
          const errMsg = err instanceof Error ? err.message : String(err || "请检查 ReadFlow 服务与模型配置");
          stopPageTranslation(false);
          try {
            chrome.runtime.sendMessage({ type: "rf:translateError", error: errMsg }, () => {
              void chrome.runtime.lastError;
            });
          } catch {
            /* 忽略 */
          }
          break;
        }
      }
    } finally {
      trRunning = false;
      if (trActive && mySeq === trSeq && trQueue.length > 0) {
        void drainTranslateQueue(mySeq);
      }
    }
  }

  function startPageTranslation() {
    if (onOwnSite()) return { ok: false, error: "ReadFlow 站内请直接使用阅读器顶部「双语」开关" };
    stopPageTranslation(true);
    trActive = true;
    const mySeq = ++trSeq;
    applyTranslateDisplayAttrs();

    const candidates = Array.from(document.querySelectorAll(TR_BLOCK_SEL)).filter((el) => {
      if (el.closest(TR_SKIP_ANCESTOR)) return false;
      // 跳过嵌套容器（例如 li 里还有 p，只翻内层 p 避免重复翻两遍）
      if (el.querySelector(TR_BLOCK_SEL)) return false;
      return true;
    });

    trObserver = new IntersectionObserver(
      (entriesList) => {
        if (!trActive || mySeq !== trSeq) return;
        let added = false;
        for (const ent of entriesList) {
          if (!ent.isIntersecting) continue;
          const el = ent.target;
          trObserver?.unobserve(el);
          if (trMeta.has(el)) continue;
          const { text, clones } = serializeBlockForTranslate(el);
          if (!shouldTranslateText(text)) continue;
          trMeta.set(el, { state: "queued", text, clones });
          trQueue.push(el);
          added = true;
        }
        if (added) void drainTranslateQueue(mySeq);
      },
      { rootMargin: "320px 0px" },
    );

    for (const el of candidates) trObserver.observe(el);
    // P66b：同页首次开启整页双语翻译时静默上报一次中信号观测（不污染 P20 词汇量）
    if (trObservedUrl !== location.href) {
      trObservedUrl = location.href;
      const sampleText = extractPageText(3500).text;
      send({
        type: "rf:observeTranslate",
        body: { url: location.href, title: document.title, sampleText },
      }).catch(() => {});
    }
    notifyPageSummary();
    return { ok: true, translating: true };
  }

  /** P66a：提取当前网页精简正文（跳过插件 UI、译文块与旧词小标），供侧边栏 AI 网页问答与 CEFR 估算 */
  function extractPageText(maxChars = 8000) {
    const blocks = Array.from(document.querySelectorAll(TR_BLOCK_SEL)).filter((el) => {
      if (el.closest(TR_SKIP_ANCESTOR)) return false;
      if (el.querySelector(TR_BLOCK_SEL)) return false;
      return true;
    });
    const parts = [];
    let len = 0;
    for (const el of blocks) {
      const clone = el.cloneNode(true);
      clone.querySelectorAll?.(".rf-gloss, .rf-tr-block").forEach((n) => n.remove());
      const t = (clone.textContent || "").replace(/\s+/g, " ").trim();
      if (t.length < 4) continue;
      parts.push(t);
      len += t.length + 1;
      if (len >= maxChars) break;
    }
    return {
      url: location.href,
      title: document.title,
      text: parts.join("\n").slice(0, maxChars),
    };
  }

  function stopPageTranslation(silent = false) {
    trActive = false;
    trSeq++;
    trQueue = [];
    trObserver?.disconnect();
    trObserver = null;
    document.querySelectorAll(".rf-tr-block").forEach((n) => n.remove());
    document.querySelectorAll(".rf-tr-orig-node").forEach((wrap) => {
      const parent = wrap.parentNode;
      if (!parent) return;
      while (wrap.firstChild) parent.insertBefore(wrap.firstChild, wrap);
      wrap.remove();
    });
    document.documentElement.removeAttribute("data-rf-tr-display");
    document.documentElement.removeAttribute("data-rf-tr-bilingual");
    if (!silent) notifyPageSummary();
    return { ok: true, translating: false };
  }

  function notifyPageSummary() {
    try {
      chrome.runtime.sendMessage({ type: "rf:pageSummaryUpdated", summary: collectPageSummary() }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      /* 忽略 */
    }
  }

  function scrollToWord(wordId, fallbackText, openCard = true) {
    const marks = Array.from(document.querySelectorAll(".rf-hl[data-rf-id]"));
    const target =
      marks.find((el) => el.dataset.rfId === String(wordId)) ||
      (fallbackText
        ? marks.find((el) => (el.dataset.rfText || "").toLowerCase() === String(fallbackText).toLowerCase())
        : null);
    if (!target) {
      if (openCard && wordId) {
        void openSaved(wordId, fallbackText || "");
        return { ok: true, scrolled: false };
      }
      return { ok: false, error: "当前页面未找到该词的高亮位置" };
    }
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.classList.remove("rf-hl-flash");
    void target.offsetWidth;
    target.classList.add("rf-hl-flash");
    setTimeout(() => target.classList.remove("rf-hl-flash"), 1200);
    if (openCard) {
      void openSaved(target.dataset.rfId, target.dataset.rfText || fallbackText || "");
    }
    return { ok: true, scrolled: true };
  }

  function connectObserver() {
    observer?.disconnect();
    observer = new MutationObserver(() => {
      if (!config?.enabled) return;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        observer?.disconnect();
        try {
          clearHighlights();
          applyHighlights();
        } finally {
          connectObserver();
        }
      }, 700);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  /* ---------- 块文本与坐标（P31 §5.4） ---------- */

  function blockOf(node) {
    const el = node?.parentElement;
    if (!el) return document.body;
    return el.closest(BLOCK_SELECTOR) || el.closest("div") || document.body;
  }

  /** 块里所有文本拼起来，跳过插件自己插的 .rf-gloss 小标签 */
  function textNodesOf(block) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (p && p.closest && p.closest(".rf-gloss")) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    return nodes;
  }

  function blockRawText(block) {
    return textNodesOf(block)
      .map((n) => n.nodeValue)
      .join("");
  }

  /** 选区端点在这个块里的原文下标 */
  function offsetInBlock(block, node, offset) {
    let pos = 0;
    for (const t of textNodesOf(block)) {
      if (t === node) return pos + offset;
      pos += t.nodeValue.length;
    }
    return -1;
  }

  /** ECDICT 词典 / `wordAtPoint` 用：点在链接、按钮、输入框上时不查词 */
  const INTERACTIVE =
    "a[href], button, input, textarea, select, option, label, summary, [contenteditable=''], [contenteditable='true'], [role='button'], [role='link'], [role='tab'], [role='menuitem']";

  function wordAtPoint(x, y) {
    let range = null;
    if (document.caretRangeFromPoint) range = document.caretRangeFromPoint(x, y);
    else if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      if (p) {
        range = document.createRange();
        range.setStart(p.offsetNode, p.offset);
      }
    }
    if (!range || range.startContainer.nodeType !== Node.TEXT_NODE) return null;
    const text = range.startContainer.nodeValue || "";
    let i = range.startOffset;
    const isWord = (c) => /[A-Za-z'’-]/.test(c);
    while (i > 0 && isWord(text[i - 1])) i--;
    let j = i;
    while (j < text.length && isWord(text[j])) j++;
    const raw = text.slice(i, j);
    const lead = raw.length - raw.replace(/^[-'’]+/, "").length;
    const trail = raw.length - raw.replace(/[-'’]+$/, "").length;
    const start = i + lead;
    const end = j - trail;
    const word = text.slice(start, end);
    if (!word || word.length < 2) return null;

    // 只认「真的点在这个词上」：caretRangeFromPoint 在空白处会吸附到最近的文字
    const wordRange = document.createRange();
    wordRange.setStart(range.startContainer, start);
    wordRange.setEnd(range.startContainer, end);
    if (!RF.pointInRects(x, y, wordRange.getClientRects())) return null;
    return { word, node: range.startContainer, range: wordRange };
  }

  /* ---------- 侧栏 ---------- */

  function speak(text) {
    const t = String(text || "").trim();
    if (!t) return;
    try {
      const u = new SpeechSynthesisUtterance(t.slice(0, 600));
      u.lang = config?.language || "en";
      speechSynthesis.speak(u);
    } catch {
      /* 没有语音合成就算了 */
    }
  }

  function sentenceText() {
    const s = panelState;
    if (!s) return "";
    return (
      s.signals?.sentence ||
      s.contextLayers?.sentence ||
      `${s.prefix || ""}${s.quote}${s.suffix || ""}`
    ).trim();
  }

  function dictHtml(s) {
    if (s.error) return `<p class="rf-error">${esc(s.error)}</p>`;
    if (s.dictLoading) return `<p class="rf-muted">查词典中…</p>`;
    const e = s.dict?.entry;
    const isPhrase = /\s/.test(String(s.quote || "").trim());
    if (!e) {
      return `<p class="rf-muted">${isPhrase ? "短语不在词典中" : "词典未收录"} · ${
        s.autoExplain ? "交给 AI 老师解释" : "可用 AI 解释"
      }</p>`;
    }
    const parts = [];
    const lemma = s.dict?.lemmaForm;
    const orig = s.dict?.originalForm;
    if (lemma && orig && lemma.toLowerCase() !== orig.toLowerCase()) {
      parts.push(`<div class="rf-lemma"><span class="rf-badge">${esc(lemma)}</span> ← 原形</div>`);
    }
    const tr = RF.cleanTranslation(e.translation);
    if (tr) parts.push(`<div class="rf-trans">${esc(tr)}</div>`);
    const stars = Math.max(0, Math.min(5, Number(e.collins) || 0));
    if (stars > 0) {
      parts.push(`<div class="rf-collins">柯林斯 ${"★".repeat(stars)}${"☆".repeat(5 - stars)}</div>`);
    }
    return parts.join("") || `<p class="rf-muted">这条没有释义内容</p>`;
  }

  /**
   * 讲解末尾的「制卡建议：」行不属于正文（P33 F1，与网页端 splitCardSuggestion 同一规则）：
   * 只认最后一个非空行；流式输出时这一行可能只到一半，一并先藏起来。
   * 第一阶段插件还没有「做成卡片」按钮，所以这里只负责把它从显示里去掉。
   */
  function shownText(t) {
    const lines = String(t.text || "").split(/\r?\n/);
    let last = lines.length - 1;
    while (last >= 0 && !lines[last].trim()) last--;
    if (last < 0) return "";
    const line = lines[last].trim();
    const partial = t.status === "streaming" && /^制(卡(建(议)?)?)?$/.test(line);
    if (line.startsWith("制卡建议：") || partial) return lines.slice(0, last).join("\n").trimEnd();
    return String(t.text || "");
  }

  function turnHtml(t, i) {
    const ask = t.ask ? `<div class="rf-turn-ask">${esc(t.ask)}</div>` : "";
    const body =
      t.status === "error"
        ? esc(t.text || "（失败）")
        : RF.renderMarkdown(shownText(t) || (t.status === "loading" ? "生成中…" : ""));
    const retry =
      t.status === "error" ? `<button class="rf-retry" data-act="retry" data-idx="${i}">重试</button>` : "";
    return `<div class="rf-turn">${ask}<div class="rf-turn-text" data-turn="${i}">${body}</div>${retry}${feedbackHtml(t, i)}</div>`;
  }

  /** 浮卡内暂不展示反馈行，保持轻巧紧凑 */
  function feedbackHtml() {
    return "";
  }

  /** 乐观更新；失败恢复原状并把原因放进 title，不打断阅读 */
  async function rateTurn(i, rating) {
    const turn = threadTurns[i];
    if (!turn || !turn.answerId) return;
    const prev = turn.feedback;
    turn.feedback = rating;
    turn.feedbackError = "";
    renderPanel();
    try {
      await send({ type: "rf:feedback", body: { answerId: turn.answerId, rating } });
    } catch (err) {
      const cur = threadTurns[i];
      if (cur === turn) {
        cur.feedback = prev;
        cur.feedbackError = err instanceof Error ? err.message : "反馈没保存上";
        renderPanel();
      }
    }
  }

  /** 选项文案与出现条件与 Reader.tsx 的 askOptions 一字不差 */
  function askOptions() {
    const s = panelState;
    if (!s) return [];
    const isPhrase = /\s/.test(String(s.quote || "").trim());
    const hasDefault = threadTurns.some((t) => !t.ask && t.status !== "error");
    const sentence = sentenceText();
    const isWholeSentence = Boolean(sentence) && String(s.quote || "").length >= sentence.length - 2;

    const opts = [];
    if (!hasDefault) {
      opts.push({
        label: isPhrase ? "这个短语在这句里什么意思" : "这个词在这句里什么意思",
        req: { askKind: "default" },
      });
    }
    if (!isWholeSentence) {
      opts.push({
        label: "整句没看懂",
        req: {
          ask: "整句没看懂",
          askKind: "whole_sentence",
          word: sentence,
          wholeSentence: true,
          prompt:
            "这句话里的词我基本都认识，但整句没看懂。第一行按「释义：」格式给出整句的中文翻译；" +
            "然后用一两行点明这句难在哪里（结构、指代、搭配或背景知识），帮我下次自己能拆开；必要时再给句子地图。",
        },
      });
    }
    opts.push({
      label: "讲讲句子结构",
      req: {
        ask: "讲讲句子结构",
        askKind: "structure",
        prompt: `讲讲这句话的结构：主干（主语、谓语、宾语或表语）是什么，「${s.quote}」在其中充当什么、修饰谁。`,
      },
    });
    opts.push({
      label: "再给个例句",
      req: {
        ask: "再给个例句",
        askKind: "example",
        prompt: `用「${s.quote}」在这句里的这个意思，再给一个简单的英文例句，并附中文翻译。`,
      },
    });
    return opts;
  }

  function askHtml() {
    const s = panelState;
    const opts = askOptions();
    return `
      <button class="rf-ai-primary" data-act="ask-toggle" ${s.busy || s.dictLoading ? "disabled" : ""}>✨ 问 AI ▾</button>
      <div class="rf-ask-menu">
        ${opts
          .map(
            (o, i) => `<button class="rf-ask-chip" data-opt="${i}">
              <span class="rf-dot"></span><span>${esc(o.label)}</span>
            </button>`,
          )
          .join("")}
        <div class="rf-ask-custom">
          <input class="rf-ask-input" placeholder="我有别的问题…" />
          <button class="rf-ask-send" data-act="ask-custom" title="发送" aria-label="发送" disabled>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
              stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M22 2 11 13" /><path d="M22 2 15 22l-4-9-9-4 20-7Z" />
            </svg>
          </button>
        </div>
      </div>
    `;
  }

  function ctxHtml(s) {
    let host = "";
    try {
      host = new URL(s.sourceUrl || location.href).host;
    } catch {
      host = "";
    }
    const sentence = s.contextLayers?.sentence || "";
    const near = s.contextLayers?.nearContext || [];
    return `<details class="rf-ctx"><summary>上下文</summary>
      ${sentence ? `<p><b>所在句</b>${esc(sentence)}</p>` : ""}
      ${near.length ? `<p><b>近前文</b>${esc(near.join(" · "))}</p>` : ""}
      ${host ? `<p><b>来源</b>${esc(host)}</p>` : ""}
    </details>`;
  }

  /**
   * 侧栏代次：openShell / closePanel 各加一。
   * 请求是异步的，用户完全可能在响应回来之前点空白关掉、或者点了别的词；
   * 这时旧响应必须丢掉，否则侧栏会「自己弹回来」，甚至盖掉新词的侧栏。
   */
  let panelSeq = 0;
  let lastAnchorRect = null;

  /** 根据选词矩形计算行内浮卡位置（默认在选词正下方 10px，防超出视口） */
  function positionPopover(rect) {
    if (!panel || !rect) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pw = Math.min(440, vw - 24);
    const estH = 380;
    let left = Math.max(12, Math.min(rect.left, vw - pw - 12));
    let top = rect.bottom + 10;
    if (top + estH > vh - 12 && rect.top - estH - 10 > 12) {
      top = rect.top - estH - 10;
    } else if (top + 220 > vh - 12) {
      top = Math.max(12, vh - estH - 12);
    }
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }

  /** 侧边栏开启时首次划词弹一次轻提醒，避免用户疑惑为何左侧不再弹浮卡 */
  function showSidepanelHintOnce() {
    if (shownSidepanelHint || !toastEl) return;
    shownSidepanelHint = true;
    toastEl.textContent = "侧边栏已开启：划词已直接发送至右侧，不再遮挡正文";
    toastEl.classList.add("on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl?.classList.remove("on");
    }, 3200);
  }

  /** 把当前选中的词与所在句同步给右侧 Chrome Side Panel 对话框 */
  function broadcastSelection(word, sentence, extra = {}) {
    try {
      chrome.runtime.sendMessage(
        {
          type: "rf:selectionContext",
          selection: {
            word: String(word || "").trim(),
            sentence: String(sentence || "").trim(),
            url: location.href,
            title: document.title,
            ...extra,
          },
        },
        () => {
          void chrome.runtime.lastError;
        },
      );
    } catch {
      /* 忽略 */
    }
  }

  function cardBtnHtml(s) {
    if (!s?.contextId) return "";
    const st = s.cardStatus || "none";
    if (st === "generating") {
      return `<button class="rf-card-btn" data-act="makeCard" type="button" disabled>制卡中…</button>`;
    }
    if (st === "ready" || st === "pushed") {
      return `<button class="rf-card-btn" data-act="makeCard" type="button">查看卡片 ↗</button>`;
    }
    if (st === "failed") {
      return `<button class="rf-card-btn" data-act="makeCard" type="button">重试制卡</button>`;
    }
    return `<button class="rf-card-btn" data-act="makeCard" type="button">做成卡片</button>`;
  }

  function showCardToast({ word, status, cardCount, error, viewUrl }) {
    if (!cardToastEl) return;
    const isOk = status === "ready" || status === "pushed";
    const title = word ? `「${esc(word)}」` : "";
    const msg = isOk
      ? `✓ ${title}制卡完成${cardCount ? `（共 ${cardCount} 张）` : ""}`
      : `制卡失败${error ? `：${esc(error)}` : ""}`;
    const btn = isOk
      ? `<button class="rf-card-toast-btn" data-act="open-cards" data-url="${esc(viewUrl || "")}" type="button">去查看 →</button>`
      : "";
    cardToastEl.innerHTML = `
      <span class="rf-card-toast-msg">${msg}</span>
      ${btn}
      <button class="rf-card-toast-x" data-act="close-toast" type="button" title="关闭">×</button>
    `;
    cardToastEl.classList.add("on");
    clearTimeout(cardToastTimer);
    cardToastTimer = setTimeout(() => {
      cardToastEl?.classList.remove("on");
    }, 9000);
  }

  async function handleMakeCard() {
    const s = panelState;
    if (!s?.contextId) return;
    const st = s.cardStatus || "none";
    if (st === "generating") return;
    if (st === "ready" || st === "pushed") {
      const url = `${config?.serverUrl || ""}/words?status=pending`;
      void send({ type: "rf:openReadflow", url }).catch(() => {});
      return;
    }
    s.cardStatus = "generating";
    renderPanel();
    try {
      const res = await send({
        type: "rf:cardGenerate",
        contextId: s.contextId,
        word: s.quote,
        force: st === "failed",
      });
      if (res?.ok === false) throw new Error(res.error || "制卡发起失败");
    } catch (err) {
      if (panelState && panelState.contextId === s.contextId) {
        panelState.cardStatus = "failed";
        renderPanel();
      }
      showCardToast({
        word: s.quote,
        status: "failed",
        error: err instanceof Error ? err.message : "制卡失败",
      });
    }
  }

  function renderPanel() {
    if (!panel) return;
    const s = panelState;
    if (!s) {
      panel.classList.remove("on");
      panel.setAttribute("aria-hidden", "true");
      panel.innerHTML = "";
      return;
    }
    panel.innerHTML = `
      <div class="rf-p-top">
        <span class="rf-p-top-brand"><span class="rf-logo" style="width:16px;height:16px;font-size:10px;border-radius:4px;">R</span> ReadFlow</span>
        <div class="rf-p-actions">
          <button class="rf-cancel" data-act="cancel" ${s.contextId ? "" : "disabled"}
            title="${s.contextId ? "删除这条记录：网页高亮与词库记录一起移除" : "正在保存…"}">取消记录</button>
          <button class="rf-p-x" data-act="close" title="关闭">×</button>
        </div>
      </div>
      <div class="rf-p-head">
        <div class="rf-p-title">
          <div class="rf-word" title="${esc(s.quote)}">${esc(s.quote)}</div>
          <div class="rf-p-sub">
            ${
              s.phonetic
                ? `<button class="rf-ipa" data-act="speak" title="点击朗读">/${esc(
                    RF.normalizePhonetic(s.phonetic),
                  )}/</button>`
                : ""
            }
            <button class="rf-speak" data-act="speak" title="发音" aria-label="发音"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6.5 8.5H3v7h3.5L11 19V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 6a8.5 8.5 0 0 1 0 12"/></svg></button>
          </div>
        </div>
      </div>
      <div class="rf-p-body">
        <section class="rf-dict">${dictHtml(s)}</section>
        ${
          s.memoryRecall && s.memoryRecall.length
            ? `<section class="rf-recall" style="margin:8px 0;padding:8px 10px;border-radius:10px;background:#f1fbe7;border:1px solid #cceeb1;font-size:12px;line-height:1.5;color:#2f5e00;">
                <div style="font-weight:700;">你 ${s.memoryRecall[0].daysAgo <= 0 ? "今天" : `${s.memoryRecall[0].daysAgo} 天前`}在《${esc(s.memoryRecall[0].textTitle)}》也查过它</div>
                <div style="margin-top:3px;color:#3c3c3c;">“${esc(s.memoryRecall[0].sentence)}”</div>
              </section>`
            : ""
        }
        ${threadTurns.length ? `<section class="rf-thread">${threadTurns.map(turnHtml).join("")}</section>` : ""}
      </div>
      <div class="rf-p-foot">
        <span style="font-size:11px;color:#7c8a7c;">${s.readOnlyRecall ? "✓ 词库已存 · 只读回看" : s.contextId ? "✓ 已自动记入词库" : "查询中…"}</span>
        <div class="rf-p-foot-btns">
          ${cardBtnHtml(s)}
          <button class="rf-side-ask-btn" data-act="askSidePanel" type="button">在侧边栏深挖 →</button>
        </div>
      </div>
    `;
    if (lastAnchorRect) positionPopover(lastAnchorRect);
    panel.classList.add("on");
    panel.setAttribute("aria-hidden", "false");
  }

  function openShell(quote) {
    // 换词必须先停掉上一个词还在流式输出的回答：否则它的后半段会拼进新词的对话串，
    // 讲完还会被 saveGloss 存进新词的记录（P31 验收时复现过）
    abortStream();
    panelSeq++;
    currentWord = quote;
    threadTurns = [];
    menuOpen = false;
    panelState = {
      quote,
      phonetic: "",
      dict: null,
      dictLoading: true,
      autoExplain: false,
      contextLayers: { sentence: "", nearContext: [] },
      signals: null,
      contextId: "",
      wordId: "",
      sourceUrl: location.href,
      imported: false,
      feedbackEnabled: false,
      error: "",
      busy: false,
    };
    renderPanel();
  }

  function applyPayload(p) {
    currentWord = p.quote || currentWord;
    panelState = {
      quote: p.quote,
      phonetic: p.dict?.entry?.phonetic || "",
      dict: p.dict || { entry: null },
      dictLoading: false,
      autoExplain: p.autoExplain === true,
      contextLayers: p.contextLayers || { sentence: "", nearContext: [] },
      signals: p.signals || null,
      contextId: p.contextId || "",
      wordId: p.wordId || "",
      cardStatus: "none",
      sourceUrl: location.href,
      imported: p.imported === true,
      feedbackEnabled: p.feedbackEnabled === true,
      memoryRecall: Array.isArray(p.memoryRecall) ? p.memoryRecall : [],
      error: "",
      busy: false,
    };
    threadTurns = (p.thread || []).map((t) => ({
      ...(t.ask ? { ask: t.ask } : {}),
      text: t.text,
      status: "done",
    }));
    renderPanel();
    if (panelState.contextId) {
      const ctxId = panelState.contextId;
      void send({ type: "rf:cardState", contextId: ctxId })
        .then((st) => {
          const nextState = st?.state || st?.status;
          if (panelState && panelState.contextId === ctxId && nextState) {
            panelState.cardStatus = nextState;
            renderPanel();
          }
        })
        .catch(() => {});
    }
  }

  function closePanel() {
    panelSeq++;
    abortStream();
    panelState = null;
    threadTurns = [];
    currentWord = "";
    menuOpen = false;
    if (panel) {
      panel.classList.remove("on");
      panel.setAttribute("aria-hidden", "true");
      panel.innerHTML = "";
    }
  }

  function abortStream() {
    if (!streamPort) return;
    try {
      streamPort.disconnect();
    } catch {
      /* 已经断了 */
    }
    streamPort = null;
  }

  function paintTurn(i) {
    const t = threadTurns[i];
    const el = panel?.querySelector(`.rf-turn-text[data-turn="${i}"]`);
    if (t && el) el.innerHTML = RF.renderMarkdown(shownText(t));
  }

  /**
   * 问 AI：流式回答追加到对话串。
   * req 为空 = 默认讲解；forceWord 把「同句加深」清零；wholeSentence 用整句提问。
   */
  function triggerAI(req = {}) {
    // 记录还没回来（dictLoading）时不能问：回来后 applyPayload 会换掉整个对话串，
    // 这时发起的回答既显示不出来、也没有记录 ID 可存
    if (!panelState || panelState.busy || panelState.dictLoading) return;
    if (typeof chrome.runtime.connect !== "function") {
      panelState.error = "当前浏览器不支持流式请求，请升级 Chrome";
      renderPanel();
      return;
    }
    abortStream();

    const s = panelState;
    // 真正的多轮追问：本轮之前已完成的问答全部带上（换记录时 threadTurns 会重置，天然隔离）。
    // 必须在 push 本轮之前提取；进行中 / 报错的轮次不是答案，不带。
    const history = threadTurns
      .filter((t) => t.status === "done" && t.text && t.text.trim())
      .map((t) => ({ ...(t.ask ? { ask: t.ask } : {}), text: t.text }));
    const withHistory = history.length > 0 ? { history } : {};
    const signals =
      s.signals && !req.wholeSentence
        ? {
            ...s.signals,
            dictHit: Boolean(s.dict?.entry),
          }
        : undefined;

    const body = req.wholeSentence
      ? {
          word: req.word || sentenceText(),
          contextLayers: s.contextLayers || { sentence: "", nearContext: [] },
          language: config?.language || "en",
          monolingual: false,
          askKind: req.askKind || "default",
          ...(req.prompt ? { prompt: req.prompt } : {}),
          ...withHistory,
        }
      : {
          word: s.quote,
          contextLayers: s.contextLayers || { sentence: "", nearContext: [] },
          language: config?.language || "en",
          monolingual: false,
          askKind: req.askKind || "default",
          ...(req.prompt ? { prompt: req.prompt } : {}),
          ...(signals ? { signals } : {}),
          ...withHistory,
        };

    const index = threadTurns.length;
    const turnRef = { ask: req.ask, text: "", status: "loading", req };
    threadTurns.push(turnRef);
    s.busy = true;
    renderPanel();

    // 这段回答属于「发起时」的那个词：记下面板序号和记录 ID。
    // 之后面板换了词或关了，迟到的片段一律丢弃，也不能写进别的记录。
    const seq = panelSeq;
    const contextId = s.contextId;

    const port = chrome.runtime.connect({ name: "rf:explainStream" });
    streamPort = port;

    port.onMessage.addListener((msg) => {
      if (seq !== panelSeq) {
        try {
          port.disconnect();
        } catch {
          /* ignore */
        }
        return;
      }
      const turn = threadTurns[index];
      if (!turn || turn !== turnRef) return;
      if (msg && typeof msg.answerId === "string") {
        turn.answerId = msg.answerId;
        return;
      }
      if (msg && typeof msg.chunk === "string") {
        turn.text += msg.chunk;
        if (turn.text.includes(STREAM_RESET)) turn.text = turn.text.split(STREAM_RESET).pop() || "";
        turn.status = "streaming";
        paintTurn(index);
        return;
      }
      if (msg && msg.error) {
        turn.status = "error";
        turn.text = `[Error: ${msg.error}]`;
        if (panelState) panelState.busy = false;
        renderPanel();
        try {
          port.disconnect();
        } catch {
          /* ignore */
        }
        if (streamPort === port) streamPort = null;
        return;
      }
      if (msg && msg.done) {
        turn.status = "done";
        if (panelState) panelState.busy = false;
        renderPanel();
        void saveGloss(contextId);
        try {
          port.disconnect();
        } catch {
          /* ignore */
        }
        if (streamPort === port) streamPort = null;
      }
    });

    port.onDisconnect.addListener(() => {
      if (streamPort === port) streamPort = null;
    });

    port.postMessage({ type: "start", body });
  }

  function askCustom() {
    const input = panel?.querySelector(".rf-ask-input");
    const q = (input?.value || "").trim();
    if (!q || !panelState || panelState.busy) return;
    menuOpen = false;
    triggerAI({ ask: q, prompt: q, askKind: "custom" });
  }

  /** 每段回答结束后把「所有成功且不是错误提示的回答」整串写回这条记录 */
  async function saveGloss(contextId) {
    // 只写回发起这段回答的那条记录；面板已经换成别的记录就不写
    if (!contextId || panelState?.contextId !== contextId) return;
    const turns = threadTurns
      .filter((t) => t.status === "done" && t.text.trim())
      .map((t) => ({ ...(t.ask ? { ask: t.ask } : {}), text: t.text }));
    if (!turns.length) return;
    try {
      await send({ type: "rf:gloss", body: { contextId, turns } });
    } catch {
      // 存不进就算了：下次点这个词还能重新问，别打断阅读
    }
  }

  async function cancelRecord() {
    const s = panelState;
    if (!s?.contextId) return;
    try {
      await send({ type: "rf:unrecord", wordId: s.wordId, contextId: s.contextId });
      if (s.wordId) dismissedWordIds.add(String(s.wordId));
      sessionWords = sessionWords.filter((w) => String(w.id) !== String(s.wordId));
      closePanel();
      await resync();
      notifyPageSummary();
    } catch (err) {
      s.error = `取消记录失败：${err.message}`;
      renderPanel();
    }
  }

  /** 坐标算不准时的降级：只查词典，不记录 */
  async function openDictOnly(word) {
    openShell(word);
    try {
      const r = await send({
        type: "rf:api",
        payload: { path: `/api/extension/dict?word=${encodeURIComponent(word)}` },
      });
      if (!panelState) return;
      panelState.dict = r.json || { entry: null };
      panelState.dictLoading = false;
      renderPanel();
    } catch (err) {
      if (!panelState) return;
      panelState.dictLoading = false;
      panelState.error = `词典查询失败：${err.message}`;
      renderPanel();
    }
  }

  /** 英文拖选防半截词：若开头/结尾刚好切在英文字母中间，自动向外吸附到完整单词边界 */
  function snapWordBoundaries(norm, start, end) {
    let s = start;
    let e = end;
    const isAlpha = (ch) => /[A-Za-z]/.test(ch || "");
    while (s > 0 && isAlpha(norm[s - 1]) && isAlpha(norm[s])) s--;
    while (e < norm.length && isAlpha(norm[e - 1]) && isAlpha(norm[e])) e++;
    return { start: s, end: e, quote: norm.slice(s, e) };
  }

  /** 点词 / 划词：算坐标 → 自动记录 → 渲染 → 需要时自动讲解 */
  async function lookupSelection({ word, range, node, source }) {
    const block = blockOf(node);
    const raw = blockRawText(block);
    const norm = RF.normalizeBlockText(raw);

    let quote = RF.normalizeBlockText(word);
    let start = -1;
    const startRaw = offsetInBlock(block, range.startContainer, range.startOffset);
    const endRaw = offsetInBlock(block, range.endContainer, range.endOffset);

    if (startRaw >= 0 && endRaw >= startRaw && endRaw <= raw.length) {
      const fromRaw = RF.normalizeBlockText(raw.slice(startRaw, endRaw));
      if (fromRaw) quote = fromRaw;
      const ns = RF.normalizedIndex(raw, startRaw);
      start = norm.indexOf(quote, Math.max(0, ns - 1));
      if (start < 0) start = norm.indexOf(quote);
    }
    let end = start >= 0 ? start + quote.length : -1;
    if (start >= 0 && end > start && norm.slice(start, end) === quote) {
      const snapped = snapWordBoundaries(norm, start, end);
      start = snapped.start;
      end = snapped.end;
      quote = snapped.quote;
    }

    // 校验不通过就只查词典：宁可少记一条，也不能把划线画错位置
    if (!quote || start < 0 || norm.slice(start, end) !== quote) {
      void openDictOnly(word);
      return;
    }

    const sentence = RF.sentenceAround(norm, start, end);
    const repeatCount = (repeatMap.get(sentence) || 0) + 1;
    repeatMap.set(sentence, repeatCount);

    try {
      const r = range?.getBoundingClientRect?.();
      if (r && (r.width > 0 || r.height > 0)) lastAnchorRect = r;
    } catch {
      /* 忽略 */
    }
    broadcastSelection(quote, sentence);
    openShell(quote);
    const seq = panelSeq;
    const sel = window.getSelection?.();
    sel?.removeAllRanges?.();

    try {
      const res = await send({
        type: "rf:record",
        body: {
          word: quote,
          block: norm,
          start,
          end,
          url: location.href,
          title: document.title,
          source,
          repeatCount,
        },
      });
      // 用户可能在响应回来前就关掉侧栏、或点了别的词：旧结果直接丢掉
      if (seq !== panelSeq) return;
      // background 的 apiRequest 统一返回 { json } 或 { text }，这里取出响应体
      const payload = res?.json ?? res;
      if (!payload?.quote) throw new Error(payload?.error || "记录失败");
      applyPayload(payload);
      if (payload.wordId) {
        const gloss =
          payload.dict?.entry?.translation?.split(/[\n；;]/)[0]?.trim() ||
          payload.gloss ||
          "";
        sessionWords = [
          { id: String(payload.wordId), text: payload.quote || quote, gloss, recordedAt: Date.now() },
          ...sessionWords.filter((w) => String(w.id) !== String(payload.wordId)),
        ];
        notifyPageSummary();
      }
      // 侧边栏关闭时的轻量浮卡：除词典释义外，默认调一次模型，只给一句话上下文语境释义
      if (threadTurns.length === 0) {
        triggerAI({ askKind: "auto", prompt: QUICK_GLOSS_PROMPT });
      }
      void resync();
    } catch (err) {
      if (!panelState || seq !== panelSeq) return;
      panelState.dictLoading = false;
      panelState.error = `记录失败：${err.message}`;
      renderPanel();
    }
  }

  /** 点已存词的高亮：0ms 先用本地缓存秒开，再静默补全历史 AI 讲解，绝不重调 AI 烧 Token */
  async function openSaved(id, text) {
    abortStream();
    panelSeq++;
    const seq = panelSeq;
    const cached = words.find((w) => String(w.id) === String(id));
    currentWord = text || cached?.displayForm || "";
    threadTurns = [];
    menuOpen = false;
    panelState = {
      quote: currentWord,
      phonetic: cached?.phonetic || "",
      dict: cached
        ? {
            entry: {
              word: cached.displayForm || currentWord,
              phonetic: cached.phonetic || "",
              translation: cached.translation || cached.gloss || "",
              definition: "",
              pos: cached.pos || "",
            },
          }
        : null,
      dictLoading: !cached,
      autoExplain: false,
      readOnlyRecall: true,
      contextLayers: { sentence: "", nearContext: [] },
      signals: null,
      contextId: "",
      wordId: String(id || ""),
      sourceUrl: location.href,
      imported: false,
      feedbackEnabled: false,
      memoryRecall: [],
      error: "",
      busy: false,
    };
    renderPanel();
    broadcastSelection(currentWord, "");
    try {
      const res = await send({ type: "rf:word", id });
      if (seq !== panelSeq) return;
      const payload = res?.json ?? res;
      if (!payload?.quote) throw new Error(payload?.error || "打开失败");
      applyPayload(payload);
      if (panelState) {
        panelState.readOnlyRecall = true;
        renderPanel();
      }
    } catch (err) {
      if (!panelState || seq !== panelSeq) return;
      panelState.dictLoading = false;
      if (!cached) panelState.error = `打开失败：${err.message}`;
      renderPanel();
    }
  }

  /* ---------- 生命周期 ---------- */

  async function resync() {
    try {
      state = await send({ type: "rf:sync" });
    } catch {
      state = await send({ type: "rf:getState" });
    }
    config = state.config;
    words = state.words || [];
    entries = RF.buildEntries(words);
    renderBar();
    clearHighlights();
    if (config.enabled && !onOwnSite()) applyHighlights();
  }

  function onOwnSite() {
    // 优先认官方 DOM 标记（无论 localhost / 127.0.0.1 / IP / 云端域名，100% 识别 ReadFlow 站内并彻底休眠）
    if (document.documentElement?.hasAttribute?.("data-readflow-app")) return true;
    if (document.querySelector(".reading-body, .rf-nav-tabs, .duo-bottom-nav")) return true;
    try {
      return new URL(config.serverUrl).origin === location.origin;
    } catch {
      return false;
    }
  }

  async function disableHere() {
    clearHighlights();
    state = await send({ type: "rf:setConfig", patch: { enabled: false } });
    config = state.config;
    renderBar();
    bar.querySelector(".rf-menu").classList.remove("on");
  }

  async function init() {
    try {
      state = await send({ type: "rf:getState" });
    } catch {
      return;
    }
    config = state.config;
    words = state.words || [];
    entries = RF.buildEntries(words);
    mountUI();
    renderBar();
    if (config.enabled && !onOwnSite()) applyHighlights();
    connectObserver();

    // 页面加载时静默拉一次最新词表（不阻塞首屏高亮）
    if (config.token) void resync();

    // 拖选/双击松手：
    // - 侧边栏【已打开】：左侧完全不弹浮卡（首次弹一次轻提醒），所有选中直接发往右侧侧边栏；
    //   短词/短语（≤4词）由侧边栏顺手查词典+一句话语境释义并记词；长句仅挂载到右侧引用框等用户提问。
    // - 侧边栏【已关闭】：左侧弹出轻量浮卡（词典释义 + AI 一句话语境释义，不展开多余内容）。
    let lastMouseUpLookupAt = 0;
    document.addEventListener(
      "mouseup",
      async (e) => {
        if (onOwnSite() || !config?.token) return;
        const path = typeof e.composedPath === "function" ? e.composedPath() : [];
        if (host && (path.includes(host) || e.target === host)) return;
        if (e.target.closest?.("input, textarea, [contenteditable='true']")) return;
        const sel = window.getSelection();
        const selected = sel && !sel.isCollapsed ? sel.toString().trim() : "";
        if (!selected || !/\p{L}/u.test(selected)) return;
        const range = sel.getRangeAt(0).cloneRange();

        // 同步提取所在段落/句子与锚点坐标（避免 await 之后选区变化）
        let ctxSentence = "";
        let recordBody = null;
        try {
          const blk = blockOf(range.startContainer);
          const raw = blockRawText(blk);
          const norm = RF.normalizeBlockText(raw);
          if (norm && norm.length <= 1200) ctxSentence = norm;

          const startRaw = offsetInBlock(blk, range.startContainer, range.startOffset);
          const endRaw = offsetInBlock(blk, range.endContainer, range.endOffset);
          let quote = RF.normalizeBlockText(selected);
          let start = -1;
          if (startRaw >= 0 && endRaw >= startRaw && endRaw <= raw.length) {
            const fromRaw = RF.normalizeBlockText(raw.slice(startRaw, endRaw));
            if (fromRaw) quote = fromRaw;
            const ns = RF.normalizedIndex(raw, startRaw);
            start = norm.indexOf(quote, Math.max(0, ns - 1));
            if (start < 0) start = norm.indexOf(quote);
          }
          let end = start >= 0 ? start + quote.length : -1;
          if (quote && start >= 0 && norm.slice(start, end) === quote) {
            const snapped = snapWordBoundaries(norm, start, end);
            start = snapped.start;
            end = snapped.end;
            quote = snapped.quote;
            const sent = RF.sentenceAround(norm, start, end);
            if (sent) ctxSentence = sent;
            const repeatCount = (repeatMap.get(sent) || 0) + 1;
            repeatMap.set(sent, repeatCount);
            recordBody = {
              word: quote,
              block: norm,
              start,
              end,
              url: location.href,
              title: document.title,
              source: "select",
              repeatCount,
            };
          }
        } catch {
          /* 忽略 */
        }

        let spOpen = false;
        try {
          const res = await send({ type: "rf:isSidePanelOpen" });
          spOpen = Boolean(res?.open);
        } catch {
          spOpen = false;
        }

        if (spOpen) {
          if (panelState) closePanel();
          showSidepanelHintOnce();
          const finalText = recordBody?.word || selected;
          const wordsInSel = finalText.split(/\s+/).filter(Boolean).length;
          const isShortPhrase = RF.isLookupSelection(finalText) && wordsInSel <= 4 && finalText.length <= 60;
          broadcastSelection(finalText.slice(0, 1000), ctxSentence, {
            autoLookup: isShortPhrase,
            recordBody: isShortPhrase ? recordBody : null,
          });
          return;
        }

        // 侧边栏关闭：短词/短语走左侧轻浮卡，长句不弹遮挡卡片
        if (!RF.isLookupSelection(selected)) return;

        lastMouseUpLookupAt = Date.now();
        void lookupSelection({
          word: selected,
          range,
          node: range.startContainer,
          source: "select",
        });
      },
      false,
    );

    document.addEventListener(
      "click",
      (e) => {
        if (onOwnSite()) return;
        // 刚刚由 mouseup 触发过划词，跳过紧随其后的 click 避免重复关闭或重查
        if (Date.now() - lastMouseUpLookupAt < 250) return;
        // 点在插件自己的 UI 上：交给浮卡 / 工具条处理
        const path = typeof e.composedPath === "function" ? e.composedPath() : [];
        if (host && (path.includes(host) || e.target === host)) return;

        // 已存词的高亮：点中就看回看浮卡
        const mark = e.target.closest?.(".rf-hl");
        if (mark && !mark.closest(INTERACTIVE)) {
          e.preventDefault();
          lastAnchorRect = mark.getBoundingClientRect();
          void openSaved(mark.dataset.rfId, mark.dataset.rfText);
          return;
        }

        // 点在链接 / 按钮 / 输入框上：让网页自己处理
        if (e.target.closest?.(INTERACTIVE)) return;

        // 外部网页不响应普通单击查词（避免误触干扰正常浏览），只用于关闭已打开的浮卡；
        // 查词统一由按住拖选 / 双击选中（mouseup）触发。
        if (panelState) closePanel();
      },
      false,
    );

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && panelState) closePanel();
    });

    // P64：响应 Side Panel 的本页词汇查询与点击定位
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === "rf:pageSummary") {
        sendResponse(collectPageSummary());
        return false;
      }
      if (msg?.type === "rf:scrollToWord") {
        sendResponse(scrollToWord(msg.wordId, msg.text, msg.openCard !== false));
        return false;
      }
      if (msg?.type === "rf:togglePageTranslate") {
        if (msg.style) config = { ...(config || {}), translateStyle: msg.style };
        if (typeof msg.bilingual === "boolean") config = { ...(config || {}), bilingual: msg.bilingual };
        if (msg.display) config = { ...(config || {}), translateDisplay: msg.display };
        const want = typeof msg.active === "boolean" ? msg.active : !trActive;
        sendResponse(want ? startPageTranslation() : stopPageTranslation());
        return false;
      }
      if (msg?.type === "rf:extractPageText") {
        sendResponse(extractPageText(8000));
        return false;
      }
      if (msg?.type === "rf:cardStatusUpdated") {
        if (panelState && panelState.contextId === msg.contextId && msg.status) {
          panelState.cardStatus = msg.status;
          renderPanel();
        }
        // 仅在侧边栏关闭时在网页内弹通知条，避免与侧边栏重复提示
        void send({ type: "rf:isSidePanelOpen" })
          .then((r) => {
            if (!r?.open) showCardToast(msg);
          })
          .catch(() => showCardToast(msg));
        return false;
      }
      return false;
    });

    // P64/P65：侧边栏或弹窗修改设置 / 同步词表后，当前网页即时生效无需刷新
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area === "sync") {
        const patch = {};
        if (changes.serverUrl) patch.serverUrl = changes.serverUrl.newValue;
        if (changes.token) patch.token = changes.token.newValue;
        if (changes.enabled) patch.enabled = changes.enabled.newValue;
        if (changes.language) patch.language = changes.language.newValue;
        if (changes.mode) patch.mode = changes.mode.newValue;
        if (changes.translateStyle) patch.translateStyle = changes.translateStyle.newValue;
        if (changes.bilingual) patch.bilingual = changes.bilingual.newValue;
        if (changes.translateDisplay) patch.translateDisplay = changes.translateDisplay.newValue;
        if (Object.keys(patch).length) {
          config = { ...(config || {}), ...patch };
          if (trActive) applyTranslateDisplayAttrs();
          if (changes.enabled || changes.language || changes.token || changes.serverUrl) {
            renderBar();
            clearHighlights();
            if (config.enabled && !onOwnSite()) applyHighlights();
            else notifyPageSummary();
          }
        }
      } else if (area === "local" && changes.words) {
        words = Array.isArray(changes.words.newValue) ? changes.words.newValue : [];
        entries = RF.buildEntries(words);
        renderBar();
        clearHighlights();
        if (config?.enabled && !onOwnSite()) applyHighlights();
        else notifyPageSummary();
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => void init(), { once: true });
  } else {
    void init();
  }
})();
