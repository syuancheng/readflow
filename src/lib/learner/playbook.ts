/**
 * P62a：v1 版《名师教学法手册（Playbook）》。
 *
 * 将 TESOL / CELTA 核心教法（MFP、CCQ、Chunking、Connected Speech、Scaffolding）
 * 与中国母语者高频偏误工程化为「10 类标准病灶 → 课上讲法 → 避坑反例 → 验证题型」。
 * 纯函数与常量，供 Prompt 分层注入与后续个性化出题复用。
 */
import type { DiagnosisChannel, DiagnosisId } from "./taxonomy";

export type PlaybookEntry = {
  diagnosisId: DiagnosisId;
  /** 注入 Prompt 的课上讲法指令（克制精炼，≤70 字） */
  teachRule: string;
  /** 明确禁止的低效讲法（≤45 字） */
  avoidRule: string;
  /** 供后续个性化出题（以题代测 / FSRS）复用的默认题型策略 */
  quizHint: string;
};

export const PLAYBOOK_V1: Readonly<Record<DiagnosisId, PlaybookEntry>> = {
  "lex.polysemy": {
    diagnosisId: "lex.polysemy",
    teachRule: "用「核心意象法」一句话点破本义到当前语境引申义的画面联系，帮他打破第一中文义锁定。",
    avoidRule: "不要罗列 5~6 条词典义项清单。",
    quizHint: "给 2 个学生熟悉领域的新语境句，让其推断同一熟词的引申义（CCQ 概念检查）。",
  },
  "lex.phrasal_verb": {
    diagnosisId: "lex.phrasal_verb",
    teachRule: "把动词短语当成整体意群来解释，点出副词/介词带来的方向或完成感，并给一个高频替换词。",
    avoidRule: "不要把动词和介词拆开逐字硬译。",
    quizHint: "在真实语境中做动词短语填空或地道替换小测。",
  },
  "lex.vocab_gap": {
    diagnosisId: "lex.vocab_gap",
    teachRule: "先给该词在当前句里最自然的一句中文义，若有高价值词根/构词法用半句话带过即可。",
    avoidRule: "不要过度展开冷门词源或无关派生词。",
    quizHint: "放回原句语境做看句猜义或语境选词。",
  },
  "lex.stubborn": {
    diagnosisId: "lex.stubborn",
    teachRule: "该词已多次遗忘，换角度破局：用一句强烈画面感或与易混近义词的边界对比帮他钉死记忆。",
    avoidRule: "不要再重复给干巴巴的一行词典中文。",
    quizHint: "给一个贴近学生工作/生活的 1 句话场景，要求必须用该词造句或口语表达。",
  },
  "syn.post_modifier": {
    diagnosisId: "syn.post_modifier",
    teachRule: "用「剥洋葱找主干法」先括号剥离名词后的长修饰，亮出谁做了什么，再按中文语序顺一遍。",
    avoidRule: "不要堆砌「过去分词短语作后置定语」等枯燥语法黑话。",
    quizHint: "给 1~2 个同类后置修饰长句，让学生划出核心主谓或用大白话复述逻辑。",
  },
  "syn.inversion_ellipsis": {
    diagnosisId: "syn.inversion_ellipsis",
    teachRule: "直接把省略掉的词补全、把倒装语序还原成正常语序展示对照，一眼看清逻辑。",
    avoidRule: "不要背诵大段虚拟语气/部分倒装语法条文。",
    quizHint: "给 1 个同类倒装或省略句，让学生补全省略成分或判断真实含义。",
  },
  "syn.reference": {
    diagnosisId: "syn.reference",
    teachRule: "直接点明代词/衔接词具体指代前文的哪一句话或哪一个概念，帮他把上下文逻辑接上。",
    avoidRule: "不要脱离前文只解释当前短语字面意思。",
    quizHint: "给 2~3 句连贯语段，让学生指认代词所指代的具体对象。",
  },
  "lis.connected_speech": {
    diagnosisId: "lis.connected_speech",
    teachRule: "学生其实认识该词拼写，少讲中文词义，直接点破句中连读、弱读、吞音或重音位置。",
    avoidRule: "不要当作阅读生词重新讲一遍基础中文释义。",
    quizHint: "截取 3~5 秒原声片段做弱读/连读处的极短听写挖空 + 跟读。",
  },
  "lis.speed_chunking": {
    diagnosisId: "lis.speed_chunking",
    teachRule: "把长句按自然停顿切成 2~3 个短意群（Chunking），帮他抓核心重读实词，不必听清每个虚词。",
    avoidRule: "不要逐词精细拆解次要语法细节。",
    quizHint: "原速听完 1 句后不看文字，用一句话复述核心大意。",
  },
  "prag.domain_idiom": {
    diagnosisId: "prag.domain_idiom",
    teachRule: "先说清楚字面画面，再一句点破它在当前行业或语境里的弦外之音/真实态度。",
    avoidRule: "不要只给生硬字面直译。",
    quizHint: "给 1 个同类修辞/惯用语新语境，让学生判断作者真实态度或意图。",
  },
};

export function playbookFor(id: DiagnosisId): PlaybookEntry {
  return PLAYBOOK_V1[id];
}

export type PlaybookCardCandidate = {
  diagnosisId: DiagnosisId;
  channel: DiagnosisChannel;
  pinned: boolean;
  evidenceCount: number;
};

/**
 * 按当前场景（reading / listening）从已确认活跃病灶中选出最多 maxCount 条手册策略。
 * 优先级：同通路 > general > 跨通路；同级内置顶优先，其次证据次数多者优先。
 */
export function selectPlaybookHints(
  activeCards: readonly PlaybookCardCandidate[],
  scene: "reading" | "listening",
  maxCount = 3,
): PlaybookEntry[] {
  if (activeCards.length === 0 || maxCount <= 0) return [];
  const channelScore = (c: DiagnosisChannel) => (c === scene ? 2 : c === "general" ? 1 : 0);
  const ranked = [...activeCards]
    .filter((c) => channelScore(c.channel) > 0)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const cs = channelScore(b.channel) - channelScore(a.channel);
      if (cs !== 0) return cs;
      return b.evidenceCount - a.evidenceCount;
    });

  const seen = new Set<DiagnosisId>();
  const out: PlaybookEntry[] = [];
  for (const card of ranked) {
    if (seen.has(card.diagnosisId)) continue;
    seen.add(card.diagnosisId);
    out.push(PLAYBOOK_V1[card.diagnosisId]);
    if (out.length >= maxCount) break;
  }
  return out;
}
