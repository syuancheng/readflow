/**
 * P62a：封闭病灶分类字典（Taxonomy）。
 *
 * 工程铁律：所有规则预筛、AI 批量归因、教学法手册与个性化出题，
 * 只能使用本文件定义的 10 个标准病灶 ID，严禁自由造词导致无法聚类。
 * 纯函数，只用相对路径 import，供 CommonJS 单测直接运行。
 */

export type DiagnosisChannel = "reading" | "listening" | "general";

export const DIAGNOSIS_IDS = [
  "lex.polysemy",
  "lex.phrasal_verb",
  "lex.vocab_gap",
  "lex.stubborn",
  "syn.post_modifier",
  "syn.inversion_ellipsis",
  "syn.reference",
  "lis.connected_speech",
  "lis.speed_chunking",
  "prag.domain_idiom",
] as const;

export type DiagnosisId = (typeof DIAGNOSIS_IDS)[number];

export type TaxonomyEntry = {
  id: DiagnosisId;
  label: string;
  channel: DiagnosisChannel;
  /** 给 AI 批量归因时的极简判定要点 */
  criteria: string;
  /** 首次建卡时的默认观察文案 */
  defaultSummary: string;
};

export const DIAGNOSIS_TAXONOMY: readonly TaxonomyEntry[] = [
  {
    id: "lex.polysemy",
    label: "熟词僻义 / 隐喻引申",
    channel: "reading",
    criteria: "词频较低（学生大概率认识本义），但在当前句里用的是引申义或专业语境义",
    defaultSummary: "遇到常见熟词在语境中发生引申或专业转义时，容易锁死在第一中文义。",
  },
  {
    id: "lex.phrasal_verb",
    label: "动词短语 / 固定搭配",
    channel: "reading",
    criteria: "查选的是动词+介词/副词短语或固定习惯搭配，整体意思不能逐字拼凑",
    defaultSummary: "对常见动词短语和固定搭配的整体语义敏感度偏弱，容易逐字拆开直译。",
  },
  {
    id: "lex.vocab_gap",
    label: "超纲生僻词（词汇量缺口）",
    channel: "reading",
    criteria: "词频排名显著高于学生当前阅读 P20 水位，属于尚未接触过的生词",
    defaultSummary: "当前阅读材料中存在一定比例高于现有词汇水位的低频词。",
  },
  {
    id: "lex.stubborn",
    label: "顽固遗忘词",
    channel: "general",
    criteria: "同一个词元跨时间被查 3 次及以上仍记不住",
    defaultSummary: "部分生词已多次查过仍容易遗忘，单纯看中文释义记忆效果弱。",
  },
  {
    id: "syn.post_modifier",
    label: "后置长修饰（分词 / 定语从句）",
    channel: "reading",
    criteria: "问整句或句子结构，核心难点在于名词后挂了长串分词、介词短语或定语从句隔开主谓",
    defaultSummary: "遇到名词后置长修饰（分词短语、长定语从句）隔开主谓时容易丢失主干。",
  },
  {
    id: "syn.inversion_ellipsis",
    label: "倒装 / 虚拟 / 省略",
    channel: "reading",
    criteria: "问整句或句子结构，核心难点在语序倒装、成分省略或虚拟语气",
    defaultSummary: "遇到倒装语序、省略结构或虚拟语气时容易误判句子真实逻辑。",
  },
  {
    id: "syn.reference",
    label: "长距离指代 / 逻辑衔接",
    channel: "reading",
    criteria: "单个词基本认识，但搞不清 it / which / this / that 等代词或衔接词指代前文哪一块",
    defaultSummary: "在长句或跨句中容易丢失代词指代对象和前后逻辑衔接关系。",
  },
  {
    id: "lis.connected_speech",
    label: "眼熟耳生（连读 / 弱读 / 吞音）",
    channel: "listening",
    criteria: "听力中反复循环或点查的高频熟词（词频低于阅读 P20），因连读、弱读或失去爆破未听出",
    defaultSummary: "阅读认识的高频词在自然语速的连读、弱读或吞音下容易漏听。",
  },
  {
    id: "lis.speed_chunking",
    label: "语速跟不上 / 意群切分慢",
    channel: "listening",
    criteria: "听力整句反复循环但看文稿基本全认识，卡在实时意群切分与大脑处理速度",
    defaultSummary: "脱离文字时对较快语速的实时意群切分偏慢，容易听后忘前。",
  },
  {
    id: "prag.domain_idiom",
    label: "文化典故 / 修辞 / 行业惯用语",
    channel: "general",
    criteria: "字面意思都懂，但合在一起属于习语、反讽、隐喻修辞或特定行业惯用表达",
    defaultSummary: "对英文隐喻修辞、习语或特定行业惯用表达的弦外之音容易按字面误解。",
  },
] as const;

const BY_ID = new Map<string, TaxonomyEntry>(DIAGNOSIS_TAXONOMY.map((e) => [e.id, e]));

export function isDiagnosisId(value: unknown): value is DiagnosisId {
  return typeof value === "string" && BY_ID.has(value);
}

export function taxonomyEntry(id: DiagnosisId): TaxonomyEntry {
  return BY_ID.get(id)!;
}

/** 拼给 AI 批量归因 Prompt 的封闭字典清单 */
export function formatTaxonomyForPrompt(): string {
  return DIAGNOSIS_TAXONOMY.map((e) => `- ${e.id}（${e.label}）：${e.criteria}`).join("\n");
}
