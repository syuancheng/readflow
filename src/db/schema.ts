import {
  sqliteTable,
  text,
  integer,
  real,
  index,
  uniqueIndex,
  primaryKey,
} from "drizzle-orm/sqlite-core";

/**
 * 站级哨兵 / 列默认值（P20 后语义已变，不再是「当前用户」）。
 *
 * "local" 如今只用于两处：
 *   1. 各表 user_id 列的 DEFAULT —— 业务代码写入时必须显式给真实账号 UUID，
 *      不要依赖默认值，否则数据又会堆到站级行上；
 *   2. settings 表里站级共享配置（AI 密钥 / 墨墨 Token / 插件 Token）的行标识。
 * 真实账号 id 是 users 表的 UUID，由 lib/auth.ts 的 currentUser() 提供。
 * 老库里 user_id='local' 的文章与词，会在 /api/auth/setup 建号时迁到 owner 名下。
 */
export const LOCAL_USER = "local";

export const texts = sqliteTable(
  "texts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().default(LOCAL_USER),
    title: text("title").notNull(),
    sourceType: text("source_type").notNull(), // paste | file | url
    sourceUrl: text("source_url"),
    language: text("language").notNull().default("en"),
    wordCount: integer("word_count").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    /**
     * 导入时算一次的 CEFR 粗估（见 src/lib/cefr.ts）。
     * 全部可空：词典没装、非英文、文本太短时写 null，前端就不显示徽章。
     * 分数存连续值而不是只存级别 —— 算法以后重新校准时可以不用重读原文就重算。
     */
    cefrLevel: text("cefr_level"),
    cefrScore: real("cefr_score"),
    /** CefrDetail 的 JSON 字符串，供徽章弹层展示各档词汇占比与判定明细 */
    cefrDetail: text("cefr_detail"),
    cefrMethod: text("cefr_method"),
    /** 用户手改过级别后为 1，算法升级时不再覆盖 */
    cefrOverridden: integer("cefr_overridden").notNull().default(0),
    /**
     * 导入源与原始内容。存 source_raw 是因为上一版只存了「压平后的纯文本」，
     * 结果表格换行被 normalize() 吃掉后无法重解析，旧文章只能让用户重新导入。
     * 有原始源，以后换解析器可以直接重跑，不必再麻烦用户。
     */
    sourceFormat: text("source_format").notNull().default("plain"),
    sourceRaw: text("source_raw"),
    /**
     * 用户自定分类（技术文档 / 文学 / 博客 / 新闻 / 论文 / 教程 / 其他，
     * 或自定义字符串）。可空 = 未分类。存自由字符串而不是外键表：
     * 单用户应用不需要归一化，将来换分类体系只改前端映射，不动数据。
     */
    category: text("category"),
    /**
     * 阅读进度（P6b / P18 修订）。
     * read_idx   = 上次离开时读到的段落 idx（续读书签）；
     * read_ratio = 0–1 的滚动位置比例（实时、可下降，滚到底＝1；冗余存一份，
     *   让列表页不 join paragraphs 就能出徽章）。
     * 两列都是「位置估算」，覆盖写、不再单调合并 —— 否则一旦误写 1.0 就
     * 永远降不回来（P18 修的正是这个 bug）。可空 = 还没读过。
     */
    readIdx: integer("read_idx"),
    readRatio: real("read_ratio"),
    /**
     * 是否已读完（P18）：用户显式点「标记已读完」才写入时间戳，可空＝未标记。
     * 与 read_ratio 完全解耦：滚到 100% 不等于读完；按钮再点一次传 null 取消。
     * 不做「重置」按钮 —— 进度可下降 + 完成状态可取消已经覆盖所有修正路径。
     */
    completedAt: integer("completed_at"),
  },
  (t) => [index("idx_texts_user_completed").on(t.userId, t.completedAt)],
);

export const paragraphs = sqliteTable(
  "paragraphs",
  {
    id: text("id").primaryKey(),
    textId: text("text_id")
      .notNull()
      .references(() => texts.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    /**
     * 用户可见的纯文本，不含 Markdown / HTML 标记。
     * 它是 contexts.start/end 唯一的坐标基准，也是 tokenize() 的输入。
     */
    content: text("content").notNull(),
    /** Block IR：块类型 + 组装元数据 + inline 样式区间（后两者是 JSON 字符串） */
    blockType: text("block_type").notNull().default("paragraph"),
    blockMeta: text("block_meta"),
    inlineRanges: text("inline_ranges"),
  },
  (t) => [index("idx_paragraphs_text").on(t.textId, t.idx)],
);

export const userWords = sqliteTable(
  "user_words",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().default(LOCAL_USER),
    lemma: text("lemma").notNull(),
    displayForm: text("display_form").notNull(),
    pos: text("pos"),
    phonetic: text("phonetic"),
    translation: text("translation").notNull(),
    note: text("note"),
    createdAt: integer("created_at").notNull(),
    /**
     * 收词状态（对齐 Readlang 的词表状态机）：
     * learning = 学习中（默认） | learned = 已掌握（手动标记）
     * 没有软删除——删除一律物理删（连同 contexts / exports）。
     * 用户删词 = 已掌握，想再学就再查一遍，重新收。
     */
    status: text("status").notNull().default("learning"),
    /** 星标：手动挑出的重点词 */
    starred: integer("starred").notNull().default(0),
    /** 是否短语（含空格）。存列而不是运行时推导，方便词库里按类型筛选 */
    isPhrase: integer("is_phrase").notNull().default(0),
  },
  (t) => [uniqueIndex("uq_user_words_lemma").on(t.userId, t.lemma)],
);

export const contexts = sqliteTable(
  "contexts",
  {
    id: text("id").primaryKey(),
    userWordId: text("user_word_id")
      .notNull()
      .references(() => userWords.id, { onDelete: "cascade" }),
    textId: text("text_id").notNull(),
    paragraphId: text("paragraph_id").notNull(),
    start: integer("start").notNull(),
    end: integer("end").notNull(),
    quote: text("quote").notNull(),
    prefix: text("prefix").notNull(),
    suffix: text("suffix").notNull(),
    aiGloss: text("ai_gloss"),
    /**
     * 查词当时的词典结果快照（P25），JSON：{ entry, originalForm, lemmaForm }。
     * 回看一律用它摊开右栏，不再查词典；entry 为 null 表示当时词典没收录（交给 AI）。
     * 老记录为 NULL，由 /api/annotations 首次读取时补一次。
     */
    dictEntry: text("dict_entry"),
    /**
     * 这条记录是从哪里记的（P31）：reader = 网站阅读页，extension = 浏览器插件。
     * 粒度是「每一条 context」而不是词条——同一个词可以既在阅读页记过、
     * 又在插件里记过，词库的「🧩 插件」标记按条显示。
     * 老记录与阅读页一律 'reader'；插件写入时显式给 'extension'。
     */
    via: text("via").notNull().default("reader"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("idx_contexts_word").on(t.userWordId),
    index("idx_contexts_para").on(t.paragraphId),
  ],
);

/**
 * 导出去重键。
 *
 * 墨墨开放 API 没有删除端点，写进去的卡片只能在 App 端手删 ——
 * 所以「同一个词 + 同一个牌组 + 同一种卡片」必须只能成功推一次，
 * 这个唯一索引就是幂等的物理保证（不是靠代码里的 if 判断）。
 */
export const exports = sqliteTable(
  "exports",
  {
    id: text("id").primaryKey(),
    userWordId: text("user_word_id")
      .notNull()
      .references(() => userWords.id, { onDelete: "cascade" }),
    /**
     * 导出到哪个卡片应用：markji（墨墨）；以后接 Anki / Quizlet 时写 anki / quizlet。
     * 词库的「已导出」标签与筛选按它显示应用名，不用再改词库页。
     */
    target: text("target").notNull().default("markji"),
    deckId: text("deck_id").notNull(),
    chapterId: text("chapter_id"),
    cardId: text("card_id"),
    /** qa=看词猜义 | cloze=挖空填空 | choice=选择题 */
    cardType: text("card_type").notNull().default("qa"),
    status: text("status").notNull().default("pending"), // pending | done | failed
    error: text("error"),
    pushedAt: integer("pushed_at"),
  },
  (t) => [
    uniqueIndex("uq_exports_word_target_deck_type").on(t.userWordId, t.target, t.deckId, t.cardType),
  ],
);

/**
 * 键值配置（P20 改为「站级默认 + 用户覆盖」）。
 * user_id = GLOBAL_USER("local") 是站级密钥（AI / 墨墨 / 插件），不是任何账号；
 * 真实账号用自己的 id 存同名 key 覆盖。读写规则见 lib/settings-store.ts。
 */
export const settings = sqliteTable(
  "settings",
  {
    userId: text("user_id").notNull().default(LOCAL_USER),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

/** 本地账户。密码是 scrypt 哈希串，绝不存明文；is_owner 只有 /setup 的首个账号为 1。 */
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  /** 归一化后的 11 位手机号，可作登录名；未验证（不发短信），老账号可能为空 */
  phone: text("phone").unique(),
  passwordHash: text("password_hash").notNull(),
  displayName: text("display_name"),
  isOwner: integer("is_owner").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

/** 会话。只存 token 的 sha256，DB 泄露也无法冒用；过期由 currentUser() 校验。 */
export const sessions = sqliteTable("sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
});

/**
 * 分段小结（section summary）。
 *
 * 标记按累计词数落在自然段末尾（绝不拆段），一个区间的身份由
 * (text_id, end_idx) 决定：同一篇文章、同一个结束段落 = 同一个区间。
 * 正文入库后不再变动，所以缓存永久有效；「重新生成」就是覆盖写。
 */
export const sectionSummaries = sqliteTable(
  "section_summaries",
  {
    id: text("id").primaryKey(),
    textId: text("text_id")
      .notNull()
      .references(() => texts.id, { onDelete: "cascade" }),
    /** 区间起始段落 idx（含） */
    startIdx: integer("start_idx").notNull(),
    /** 区间结束段落 idx（含）——标记落在这一段之后 */
    endIdx: integer("end_idx").notNull(),
    content: text("content").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [uniqueIndex("uq_section_summaries_text_end").on(t.textId, t.endIdx)],
);

/**
 * P32：学习档案（每人一行）与讲解/查词事件。
 * 建表在 db/ensure-auth.ts，这里只给 drizzle 查询用的形状，两处字段一一对应。
 */
export const learnerProfiles = sqliteTable("learner_profiles", {
  userId: text("user_id").primaryKey(),
  survey: text("survey"),
  surveyCompletedAt: integer("survey_completed_at"),
  surveyDismissedAt: integer("survey_dismissed_at"),
  showFeedback: integer("show_feedback").notNull().default(1),
  stats: text("stats"),
  statsUpdatedAt: integer("stats_updated_at"),
  note: text("note"),
  noteUpdatedAt: integer("note_updated_at"),
  noteUserEdited: integer("note_user_edited").notNull().default(0),
  noteLookupCursor: integer("note_lookup_cursor").notNull().default(0),
  /** P34：最近一次笔记的来源 nightly / user */
  noteUpdateKind: text("note_update_kind"),
  noteLastError: text("note_last_error"),
  memoryResetAt: integer("memory_reset_at").notNull().default(0),
  /** 2026-11-18：教学规则 JSON、用户手填水平 */
  teachingRules: text("teaching_rules"),
  levelOverrideCefr: text("level_override_cefr"),
  levelOverrideVocab: integer("level_override_vocab"),
  updatedAt: integer("updated_at").notNull(),
});

/** 2026-11-18：老师笔记历史（AI 重写 / 用户手改 / 回滚都留版本） */
export const learnerNoteHistory = sqliteTable("learner_note_history", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  note: text("note").notNull(),
  kind: text("kind").notNull(),
  createdAt: integer("created_at").notNull(),
}, (t) => [index("idx_note_history_user_time").on(t.userId, t.createdAt)]);

export const explainEvents = sqliteTable(
  "explain_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(),
    askKind: text("ask_kind"),
    via: text("via").notNull().default("reader"),
    word: text("word"),
    lemma: text("lemma"),
    freqRank: integer("freq_rank"),
    isPhrase: integer("is_phrase").notNull().default(0),
    dictHit: integer("dict_hit"),
    repeatCount: integer("repeat_count"),
    textId: text("text_id"),
    textCefr: text("text_cefr"),
    contextId: text("context_id"),
    feedback: text("feedback"),
    feedbackAt: integer("feedback_at"),
    /** 2026-11-18：反馈原因白名单，见 learner/feedback-reason.ts */
    feedbackReason: text("feedback_reason"),
    cardedBefore: integer("carded_before"),
    /** P57a：本次请求的输入 / 缓存命中 / 输出 token；拿不到记 NULL */
    promptTokens: integer("prompt_tokens"),
    cacheHitTokens: integer("cache_hit_tokens"),
    completionTokens: integer("completion_tokens"),
    /** 提示词结构版本（P57b 起 v1/v2 对比用）与所在段落、同段第几次讲解请求 */
    layout: text("layout"),
    paraId: text("para_id"),
    paraClickN: integer("para_click_n"),
    /** P62a：学生手打追问原话、归因标准病灶 ID 与来源、预留听力音频时间戳 */
    customQuestion: text("custom_question"),
    diagnosisId: text("diagnosis_id"),
    diagnosisBy: text("diagnosis_by"),
    audioTs: real("audio_ts"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("idx_explain_events_user_time").on(t.userId, t.createdAt)],
);

export type Text = typeof texts.$inferSelect;
export type Paragraph = typeof paragraphs.$inferSelect;
export type UserWord = typeof userWords.$inferSelect;
export type Context = typeof contexts.$inferSelect;
export type ExportRow = typeof exports.$inferSelect;
export type LearnerProfile = typeof learnerProfiles.$inferSelect;
export type ExplainEvent = typeof explainEvents.$inferSelect;

/**
 * P33：阅读时做卡。建表在 db/ensure-auth.ts，这里只给 drizzle 查询用的形状，
 * 两处字段一一对应（spec §3）。
 */
export const cardSets = sqliteTable(
  "card_sets",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    userWordId: text("user_word_id").notNull(),
    contextId: text("context_id").notNull(),
    textId: text("text_id").notNull(),
    status: text("status").notNull(),
    error: text("error"),
    mergedFrom: text("merged_from"),
    regenCount: integer("regen_count").notNull().default(0),
    cacheHitTokens: integer("cache_hit_tokens"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("idx_card_sets_user").on(t.userId, t.createdAt)],
);

export const cards = sqliteTable(
  "cards",
  {
    id: text("id").primaryKey(),
    setId: text("set_id")
      .notNull()
      .references(() => cardSets.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    seq: integer("seq").notNull(),
    spec: text("spec").notNull(),
    content: text("content").notNull(),
    status: text("status").notNull().default("draft"),
    needsReview: text("needs_review"),
    edited: integer("edited").notNull().default(0),
    markjiDeckId: text("markji_deck_id"),
    markjiChapterId: text("markji_chapter_id"),
    markjiCardId: text("markji_card_id"),
    pushError: text("push_error"),
    pushedAt: integer("pushed_at"),
    withdrawnAt: integer("withdrawn_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("idx_cards_user_status").on(t.userId, t.status)],
);

/** P34：每段回答原文，event_id = explain_events.id（answerId） */
export const explainAnswers = sqliteTable("explain_answers", {
  eventId: text("event_id").primaryKey(),
  userId: text("user_id").notNull(),
  contextId: text("context_id"),
  askLabel: text("ask_label"),
  answerText: text("answer_text").notNull(),
  createdAt: integer("created_at").notNull(),
});

/** 每日次数：kind = 'ai'（免费讲解）| 'card'（做卡）。由 db/ensure-usage.ts 建表与迁移 */
export const dailyUsage = sqliteTable("daily_usage", {
  userId: text("user_id").notNull(),
  day: text("day").notNull(),
  kind: text("kind").notNull(),
  count: integer("count").notNull().default(0),
});

export const pushJobs = sqliteTable("push_jobs", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  deckId: text("deck_id").notNull(),
  chapterMode: text("chapter_mode").notNull(),
  chapterId: text("chapter_id"),
  cardIds: text("card_ids").notNull(),
  done: integer("done").notNull().default(0),
  failed: integer("failed").notNull().default(0),
  status: text("status").notNull(),
  error: text("error"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * P60：听力有效投入记录（手动录入，同时预留 source / text_id 衔接未来 P59 站内音频自动入账）。
 * minutes 为 REAL 浮点数，支持记录 30 秒（0.5 分钟）等短音频。
 */
export const listeningLogs = sqliteTable(
  "listening_logs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    /** 本地日期 YYYY-MM-DD，方便按天聚合与补录 */
    logDate: text("log_date").notNull(),
    /** 彻底听懂的净时长（分钟，浮点数） */
    minutes: real("minutes").notNull(),
    /** 'intensive'（精听）| 'extensive'（泛听） */
    mode: text("mode").notNull().default("intensive"),
    /** 选填备注（材料名/主题，最长 200 字） */
    note: text("note"),
    /** 'manual'（手动）| 'audio'（预留给 P59 自动入账） */
    source: text("source").notNull().default("manual"),
    /** 预留外键：未来 P59 关联具体文章 ID，可空 */
    textId: text("text_id"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("idx_listening_logs_user_date").on(t.userId, t.logDate)],
);

export const mcpTokens = sqliteTable("mcp_tokens", {
  userId: text("user_id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  tokenHint: text("token_hint").notNull(),
  createdAt: integer("created_at").notNull(),
  lastUsedAt: integer("last_used_at"),
});

/** P62a：L3 结构化老师观察卡（病灶卡 / 讲解偏好 / 兴趣领域 / 旧笔记迁移） */
export const teacherNoteCards = sqliteTable(
  "teacher_note_cards",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    category: text("category").notNull(),
    diagnosisId: text("diagnosis_id"),
    channel: text("channel").notNull().default("reading"),
    status: text("status").notNull().default("observing"),
    summary: text("summary").notNull(),
    evidenceCount: integer("evidence_count").notNull().default(1),
    distinctTexts: integer("distinct_texts").notNull().default(1),
    evidenceJson: text("evidence_json").notNull().default("[]"),
    quizPassStreak: integer("quiz_pass_streak").notNull().default(0),
    pinned: integer("pinned").notNull().default(0),
    userLocked: integer("user_locked").notNull().default(0),
    lastHitAt: integer("last_hit_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("idx_teacher_cards_user_status").on(t.userId, t.status, t.pinned, t.updatedAt)],
);

/** P62a：L4 成长里程碑、课后简评与周度主攻计划 */
export const teacherMilestones = sqliteTable(
  "teacher_milestones",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    refId: text("ref_id"),
    metaJson: text("meta_json").notNull().default("{}"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("idx_teacher_milestones_user_time").on(t.userId, t.kind, t.createdAt)],
);

export type CardSet = typeof cardSets.$inferSelect;
export type CardRow = typeof cards.$inferSelect;
export type PushJob = typeof pushJobs.$inferSelect;
export type ListeningLog = typeof listeningLogs.$inferSelect;
export type TeacherNoteCardRow = typeof teacherNoteCards.$inferSelect;
export type TeacherMilestoneRow = typeof teacherMilestones.$inferSelect;
