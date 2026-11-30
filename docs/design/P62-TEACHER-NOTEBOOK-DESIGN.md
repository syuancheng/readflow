# 技术设计文档（TD）：P62 一对一老师档案本与归因教学引擎

| 项 | 内容 |
|---|---|
| 编号 | P62（拆分 4 个子任务：`P62a` / `P62b` / `P62c` / `P62d`） |
| 状态 | 设计评审中（确认后按 P62a → P62d 顺序实施） |
| 核心理念 | 五层学生档案本（L1–L5）× 全局《名师教学法手册（Playbook）》× 归因诊断四步法 |
| 关联模块 | `src/db/`、`src/lib/learner/`、`src/lib/learner-store.ts`、`src/lib/note-generator.ts`、`src/lib/prompt/layers.ts`、`src/app/api/learner/`、独立「老师档案本」页面 |

---

## 1. 工程目标与四条不可违反的架构铁律

在现有 P32/P34（行为统计 + 教学规则 + 每晚重写 500 字纯文本笔记）和 P57b（Prompt 分层缓存）基础上，将“单段覆盖式笔记”升级为**结构化、可归因、跨端汇流、师生双向可控的「一对一老师档案本」**，同时严格遵守 4 条架构铁律：

1. **Prompt Cache 铁律（对齐 P57b）**：
   - `L0` 全站总纲**绝对不动动态内容**；
   - `L1` 用户层承载稳定的「L5 学生硬规则 + L2 稳定水位 + L3 已确认活跃病灶卡 + 对应《教学法手册》策略」（同一用户多轮查词高度稳定，命中前缀缓存）；
   - `L5` 尾部只放每次变化的易变信息（本次查词的**跨文章历史原句唤醒**、本轮场景路由标记）。
2. **纯函数与 90%+ 单测覆盖铁律（对齐 `npm run test:coverage`）**：
   - `src/lib/learner/**` 下所有新模块（`taxonomy.ts` / `playbook.ts` / `diagnose.ts` / `cards-state.ts`）必须为**纯函数、不碰 DB、不发网络请求、只用相对路径 import**，确保单测覆盖率 ≥ 90% 行 / 85% 分支 / 90% 函数。
3. **幂等迁移与老数据零丢失铁律**：
   - 新增 `src/db/ensure-teacher-notebook.ts` 幂等建表与加列；
   - 保留 `learner_profiles.note` 与 `learner_note_history`，老用户已有手改笔记平滑兼容（展示为“早期老师笔记”或自动沉淀为一条 `user_locked=1` 的参考卡），绝不丢失。
4. **后台模型调用铁律（对齐 `note-generator.ts`）**：
   - 夜间批量归因与 Patch 走站级模型（`allSettings()`）、`waitForForegroundIdle()` 给前台让路、不扣减用户每日免费 AI 配额、复用 `note-throttle.ts` 失败冷却与每日上限。

---

## 2. 数据库 Schema 与迁移设计

新增幂等迁移文件 `src/db/ensure-teacher-notebook.ts`，并在 `src/db/sqlite.ts` 初始化流程中注册，同时在 `src/db/schema.ts` 中补齐 Drizzle 表定义。

### 2.1 新增表：`teacher_note_cards`（L3 结构化老师观察卡）

```sql
CREATE TABLE IF NOT EXISTS teacher_note_cards (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  -- 卡片大类：diagnosis(病灶卡) | pedagogy(讲解偏好) | interest(兴趣领域) | legacy(旧笔记迁移)
  category        TEXT NOT NULL,
  -- 病灶卡专用：对应封闭字典 ID（如 lex.polysemy）；非病灶卡为 NULL
  diagnosis_id    TEXT,
  -- 通路：reading | listening | general
  channel         TEXT NOT NULL DEFAULT 'reading',
  -- 状态机：observing(1~2次) | confirmed(≥3次且跨2篇) | mastered(已攻克) | dismissed(学生划掉)
  status          TEXT NOT NULL DEFAULT 'observing',
  -- 老师写给自己的简短观察（纯中文，≤160字）
  summary         TEXT NOT NULL,
  -- 证据计数（累计命中次数）与独立来源数（用于校验跨≥2篇）
  evidence_count  INTEGER NOT NULL DEFAULT 1,
  distinct_texts  INTEGER NOT NULL DEFAULT 1,
  -- JSON 数组：最多保留最近 3 条代表性原句证据 [{ contextId, textTitle, quote, sentence, at }]
  evidence_json   TEXT NOT NULL DEFAULT '[]',
  -- 以题代测连续答对次数（达到 2 次可触发毕业进 L4）
  quiz_pass_streak INTEGER NOT NULL DEFAULT 0,
  -- 学生控制位：pinned=置顶优先注入；user_locked=学生手改/锁定，AI 绝不可覆写或删除
  pinned          INTEGER NOT NULL DEFAULT 0,
  user_locked     INTEGER NOT NULL DEFAULT 0,
  last_hit_at     INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_teacher_cards_user_status
  ON teacher_note_cards(user_id, status, pinned DESC, updated_at DESC);

-- 同一用户的同一个标准病灶 ID 最多只有一张未毕业的活跃卡，防止重复建卡
CREATE UNIQUE INDEX IF NOT EXISTS idx_teacher_cards_user_diag_active
  ON teacher_note_cards(user_id, diagnosis_id)
  WHERE diagnosis_id IS NOT NULL AND status IN ('observing', 'confirmed');
```

### 2.2 新增表：`teacher_milestones`（L4 成长里程碑、课后简评与周度计划）

```sql
CREATE TABLE IF NOT EXISTS teacher_milestones (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  -- 类型：mastered(已攻克病灶) | lesson_review(课后简评) | weekly_plan(本周主攻计划)
  kind          TEXT NOT NULL,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  -- 关联来源：如毕业的 card_id、点评的 text_id、或对应的 diagnosis_id
  ref_id        TEXT,
  meta_json     TEXT NOT NULL DEFAULT '{}',
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_teacher_milestones_user_time
  ON teacher_milestones(user_id, kind, created_at DESC);
```

### 2.3 轻量扩展现有表：`explain_events`（L1 原始流水表）

通过 `addColumnIfMissing` 新增 4 个可空列（零破坏，向后兼容）：
- `custom_question TEXT`：记录 `ask_kind = 'custom'` 时学生亲手输入的追问原话（最多截断 200 字），这是极高价值的归因信号。
- `diagnosis_id TEXT`：规则引擎或夜间 AI 贴上的标准病灶 ID（如 `lex.polysemy` / `none` / `NULL` 表示尚未归因）。
- `diagnosis_by TEXT`：归因来源（`'rule'` | `'ai'`），便于后续评估规则命中率与 AI 成本。
- `audio_ts REAL`：预留给 P67/P68 听力精听事件的音频时间戳（秒），以及未来 `via = 'listening'`、`kind = 'page_translate' | 'listening_friction' | 'quiz_result'` 均可直接复用本表，无需重建流水表。

---

## 3. 纯函数核心模块设计（`src/lib/learner/`）

### 3.1 `taxonomy.ts`：10 类封闭病灶字典
定义不可变常量 `DIAGNOSIS_TAXONOMY`，所有归因与手册严格受限于以下 10 个枚举 ID：

| `id` | 中文名 | `channel` | 典型触发特征 |
|---|---|---|---|
| `lex.polysemy` | 熟词僻义 / 隐喻引申 | `reading` | 词频低于阅读 P20，但句中用了引申义/专业义 |
| `lex.phrasal_verb` | 动词短语 / 固定搭配 | `reading` | `isPhrase=true` 的动词+介词/副词搭配 |
| `lex.vocab_gap` | 超纲生僻词（纯词汇缺口） | `reading` | 词频显著高于阅读 P20 且未追问结构 |
| `lex.stubborn` | 顽固遗忘词 | `general` | 同一 lemma 跨时间 `repeatCount >= 3` |
| `syn.post_modifier` | 后置长修饰（分词/定语从句） | `reading` | 追问结构/整句，难点在名词后长修饰隔开主谓 |
| `syn.inversion_ellipsis` | 倒装 / 虚拟 / 省略 | `reading` | 追问结构/整句，难点在语序倒装、省略或虚拟语气 |
| `syn.reference` | 长距离指代 / 逻辑衔接 | `reading` | 词都认识，卡在 `it/which/this/that` 指代关系 |
| `lis.connected_speech` | 眼熟耳生（连读/弱读/吞音） | `listening` | 听力卡壳词的词频低于阅读 P20 |
| `lis.speed_chunking` | 语速跟不上 / 意群切分慢 | `listening` | 听力整句循环但看文稿无明显生词 |
| `prag.domain_idiom` | 文化典故 / 修辞 / 行业黑话 | `general` | 字面懂但合起来是习语、反讽或行业惯用语 |

### 3.2 `playbook.ts`：v1 版《名师教学法手册》
为上述 10 个 `diagnosisId` 各维护一份结构化条目 `PlaybookEntry`：
```ts
export type PlaybookEntry = {
  diagnosisId: DiagnosisId;
  /** 注入 Prompt 的极简课上讲法指令（≤60字，克制不啰嗦） */
  teachRule: string;
  /** 避坑反例（禁止老师怎么讲，≤40字） */
  avoidRule: string;
  /** 后续个性化出题（以题代测）的默认题型说明（供 P63/FSRS 复用） */
  quizHint: string;
};
```
同时提供纯函数 `selectPlaybookHints(activeCards, channel, maxCount = 3)`：按当前场景（`reading` / `listening`）+ `pinned` + `evidence_count` 选出最多 3 条最相关的手册策略，严格控制字数上限（≤ 250 字）。

### 3.3 `diagnose.ts`：归因诊断四步法（规则预筛 + 受控 JSON 批量归因）
1. **`preClassifyEvent(event, readingP20)`（纯函数，零 LLM，消化 ~65%）**：
   - `event.repeatCount >= 3` → `{ diagnosisId: "lex.stubborn", by: "rule", needsAi: false }`
   - `event.via === "listening" && readingP20 && event.freqRank && event.freqRank <= readingP20 * 0.6` → `{ diagnosisId: "lis.connected_speech", by: "rule", needsAi: true }`（标记候选，供 AI 结合句意复核）
   - `event.kind === "lookup" && !event.hasExplain && readingP20 && event.freqRank && event.freqRank > readingP20 * 1.5` → `{ diagnosisId: "lex.vocab_gap", by: "rule", needsAi: false }`
   - 其余（熟词查义、短语、`whole_sentence`/`structure`/`custom` 追问）→ `{ diagnosisId: null, by: null, needsAi: true }`
2. **`buildBatchDiagnosePrompt(batchItems, existingCards)`**：
   - 将最多 20 条待 AI 归因的分组事件（按 `context_id` 捆绑，含词/短语、原句、追问原话、反馈）打包为一次短请求；
   - 强制要求返回严格 JSON：`{ diagnoses: [...], pedagogyPatches: [...] }`，且 `diagnosisId` 必须在 10 类封闭字典或 `"none"` 内。
3. **`parseBatchDiagnoseResponse(raw)`**：
   - 容错提取 JSON + 严格白名单校验；非法 ID 或超长文本直接丢弃单条，不拖垮整批。

### 3.4 `cards-state.ts`：状态机与安全 Patch 引擎
纯函数 `applyDiagnosesToCards(existingCards, newHits, now)` 实现确定性状态迁移：
- **新建 / 累加**：命中已有活跃病灶卡 → `evidence_count += hits`，去重累加 `distinct_texts`，滚动保留最新 3 条 `evidence_json`，更新 `last_hit_at`。
- **升格规则**：`status === "observing"` 且 `evidence_count >= 3 && distinct_texts >= 2` → 自动升格为 `confirmed`（正式活跃病灶卡）。
- **毕业规则**：`status === "confirmed"` 且满足（`now - last_hit_at >= 30 天` 且期间有 ≥3 篇同等难度阅读/听力）或（`quiz_pass_streak >= 2`）→ 状态置为 `mastered`，同步产出一条 `teacher_milestones(kind='mastered')` 记录！
- **安全闸门**：任何 `user_locked === 1` 或 `status === "dismissed"` 的卡片，AI Patch 无权修改其 `summary` 或强制改状态。

---

## 4. Prompt 分层注入与跨文章记忆唤醒（P62c）

严格对齐 `src/lib/prompt/layers.ts`（P57b）的前缀缓存架构：

1. **L1 用户层（稳定、可缓存）**：
   - 保留 `teachingRules`（L5 硬规则）；
   - 升级 `stableProfile`：由原来的“旧 500 字纯文本”升级为精简的结构化块（总长 ≤ 550 字）：
     - 基础背景与目标（来自 `survey`）+ 双维度水位摘要（L2）；
     - 最多 3 条**活跃病灶卡（L3 `confirmed`，置顶优先）** + 自动挂载的对应《教学法手册》讲法（`playbook.ts`）；
     - 最多 2 条**讲解偏好卡（L3 `pedagogy`）**；
     - 兼容兜底：若用户尚无 L3 卡片但有旧 `learner_profiles.note`，无缝降级回退读取旧 `note`。
2. **L5 尾部（易变、不污染前缀缓存）**：
   - 新增**跨文章记忆唤醒（`memoryRecall`）**：查词/讲解前用 SQL 按 `(user_id, lemma)` 查出 `contexts` 中**非当前文章**的最近 1~2 条历史原句；
   - 前端查词卡片顶部直接渲染轻量唤醒条（*“你 9 天前在《xxx》里也查过它”* + 可展开旧原句）；
   - 同时将简短唤醒句注入 L5 尾部，让 AI 老师可以自然对比用法（*“和上次在《xxx》里那个意思不同，这里指的是……”*）。

---

## 5. API 契约与独立「老师档案本」页面（P62d）

### 5.1 新增 / 扩展接口
- `GET /api/learner/notebook`：一次性返回完整五层档案本数据（L2 双水位 + L3 卡片列表 + L4 里程碑与简评 + L5 硬规则与目标 + 旧笔记兼容状态）。
- `POST /api/learner/cards`：学生手动新增一条偏好/观察卡（默认 `user_locked = 1`）。
- `PATCH /api/learner/cards/[id]`：支持学生对任意 L3 卡片执行：
  - 置顶/取消置顶（`pinned`）
  - 修改文字（自动设 `user_locked = 1`）
  - 划掉（`status = 'dismissed'`）或手动标记已掌握（`status = 'mastered'`，自动生成 L4 里程碑）。
- `POST /api/learner/review-text`：用户在阅读器点「请老师点评本篇」时按需触发，读取本篇查词/追问事件生成 3 句话课后简评并落库 `teacher_milestones(kind='lesson_review')`。
- `POST /api/learner/organize-now`（开发/手动触发入口）：允许用户在档案本里手动点一次「请老师整理近期笔记」（复用限流保护），便于即时体验与测试验收。

### 5.2 独立「老师档案本」页面（`/notebook`）
从设置弹窗中解放出来，成为顶部/底部导航可直达的一等页面（设计沿用 `tokens.css` 多邻国清透风）：
1. **顶部概览区**：我的目标与背景（可编辑）+ 阅读/听力双维度水位卡（含 P20 词汇量解释提示）。
2. **老师的活跃观察卡（L3）**：分标签展示「活跃病灶 / 讲解偏好 / 观察中」，每张卡片显示证据次数、可展开的原句证据，以及 👍 置顶 / ✏️ 编辑锁定 / ✓ 已掌握 / ✕ 划掉按钮。
3. **我的教学红线（L5）**：延续现有「希望老师做 / 不要做」编辑体验。
4. **成长纪念册 & 课后点评（L4）**：时间线展示已攻克病灶与历次文章课后点评。

---

## 6. 四个 Sub-task 详细实施与验收清单

### Sub-task 1：`P62a` — 数据底座 + 教学法手册 v1 + 归因规则引擎
- **改动文件**：
  - 新增 `src/db/ensure-teacher-notebook.ts`、更新 `src/db/sqlite.ts` 与 `src/db/schema.ts`
  - 新增 `src/lib/learner/taxonomy.ts`、`playbook.ts`、`diagnose.ts`、`cards-state.ts`
  - 新增对应单元测试 `tests/unit/learner-diagnose.test.ts`、`tests/unit/learner-cards-state.test.ts`
  - 扩展 `logExplain` 记录 `custom_question`
- **验收标准**：`npm test` 与 `npm run test:coverage` 全部通过（`src/lib/learner/**` 维持 ≥90% 覆盖率）；数据库幂等迁移零报错；现有所有页面与测试零回归。

### Sub-task 2：`P62b` — AI 批量归因 & 夜间增量 Patch 升级
- **改动文件**：
  - `src/lib/learner-store.ts`（新增卡片/里程碑 CRUD、读取未归因事件与写入 Patch 事务）
  - `src/lib/note-generator.ts` & `src/lib/nightly-note.ts`（接入规则预筛 → 受控 JSON 批量归因 → 状态机增量 Patch）
  - 新增 `POST /api/learner/organize-now` 与单测/集成验证脚本
- **验收标准**：跑通完整归因与 Patch 流程；`user_locked=1` 卡片 100% 不被 AI 修改；累计 ≥3 次且跨 ≥2 篇自动升格为 `confirmed`。

### Sub-task 3：`P62c` — 分层 Prompt 注入 + 跨文章记忆唤醒
- **改动文件**：
  - `src/lib/learner-store.ts`（升级 `learnerBlockFor`、新增 `memoryRecallFor(userId, lemma, excludeTextId)`）
  - `src/lib/prompt/layers.ts` & `src/lib/explain-handler.ts`（L1 注入活跃病灶+手册，L5 注入跨文章回忆）
  - 阅读器查词卡片前端组件展示「历史原句唤醒条」
- **验收标准**：同一词在不同文章二次查词 100% 显示历史原句唤醒；`L0` 字节级不变保住 Prompt Cache；无 L3 卡片的老用户优雅降级到旧笔记。

### Sub-task 4：`P62d` — 独立「老师档案本」双向管理页 + 课后轻量点评
- **改动文件**：
  - `src/app/api/learner/notebook/route.ts`、`cards/route.ts`、`cards/[id]/route.ts`、`review-text/route.ts`
  - 新增 `src/app/notebook/page.tsx` 及相关组件，并在导航接入入口
  - 阅读器完读区增加可选「请老师点评本篇」按钮与简评展示
- **验收标准**：页面可完整查看并交互管理 L2–L5；学生置顶/修改/划掉卡片后，下一次 AI 讲解立刻生效；完读可生成 3 句话简评并归档至 L4。
