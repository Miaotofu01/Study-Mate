/* ─────────────────────────────────────────────────────────────────────────
   StudyMate · 纯函数域 —— 作答完成度

   阅读端要能当场回答两个问题：「这一课的题答完了没有」「每个锚点都答对过没有」。
   这两个读数是**派生**的：题库在课件里、作答在 attempts/ 里，数一遍就有；它不进
   progress.yaml，也不改任何状态（`record-keeping` 第 17 行：进度只有总控写）。

   为什么单开一份、而不是塞进 `rules.ts`：`rules.ts` 装的是**判定规则**（三档怎么走、
   证据够不够）；这里是一位学生此刻的**算术**，入口是题库分组与「上次结果」，出口是几个
   计数。混在一起会让「题答完」看起来像一条置位规则——它不是。

   三条硬性质（与 `rules.ts` 同一套）：
     1. **不依赖文件系统**——没有 `node:*`，入口出口都是值；
     2. **不读钟、不读随机数**——同样输入永远同样输出；
     3. **不认识状态**——只数 answered / right，不产出「已学完」这类词。

   口径（与阅读端 `attemptStateKey` 的题 id 逐字对齐）：
     · 题 id = `${题库键}#${题号}`，题号是**0 起**下标（`lib/client.js` 的
       `attemptQuestionId` 落盘时就是这个形状）；
     · 一道题「答过」看 attempts 的 `上次结果` 在不在，不看历史长度；
     · 一道题「答对」只看**最近一次**的 `对` 且必须严格为 `true`（错一次后又答对，
       算答对；答对过又被改错，算没答对——这就是「当场回顾」的口径）；
     · 题库里已经没有的旧键**不算**（学生改过题库时，旧作答不撑完成度）；
     · 同一个题库键在锚点里出现两次只按第一份数（`anchors` 的键理论上唯一，
       但题目文件是手写 YAML，重复键宁可保守）。
   ───────────────────────────────────────────────────────────────────────── */

/** 一个锚点分到的那组题。`questions` 只用来数长度；题目本身属于题库，不在这里判分。 */
export interface CoverageGroup {
  /** 题库键（`anchor.keys[0]`；只有 `resolution === 'resolved'` 的锚点才有键） */
  readonly key: string;
  /** 这个键下的题（只看 `.length`） */
  readonly questions: readonly unknown[];
}

/**
 * attempts 里的一道题：只取 `上次结果.对`。
 *
 * 结构上兼容 `lib/attempts.ts` 的 `QuestionAttempts`（那边字段更多），但这里不 import
 * 它——`lib/core/**` 不向上依赖，类型就按用到的形状写。
 */
export interface LatestQuestion {
  readonly 上次结果?: { readonly 对?: unknown } | null;
}

/** 题 id → 这道题在 attempts 里的记录；没答过就是没有这个键。 */
export type LatestAnswers = Readonly<Record<string, LatestQuestion | null | undefined>>;

/** 一个锚点的完成度。`total === 0` 表示这个锚点没分到题（界面不该显示进度条）。 */
export interface CoverageAnchor {
  readonly key: string;
  readonly total: number;
  readonly answered: number;
  readonly right: number;
}

/** 一个节点的作答完成度：顶栏 chip 与课件头提示条都只读这一份。 */
export interface Coverage {
  /** 这个节点一共有多少道题（只数 resolved 锚点分到的题） */
  readonly total: number;
  /** 答过多少道（看 attempts 里有没有 `上次结果`） */
  readonly answered: number;
  /** 最近一次答对多少道 */
  readonly right: number;
  /** 题全都答过（`total > 0 && answered === total`） */
  readonly complete: boolean;
  /** 每个锚点都至少答对过一道（`anchors.length > 0` 且每个 `right > 0`） */
  readonly every_anchor_right: boolean;
  /** 逐锚点明细，顺序与传入的 groups 一致 */
  readonly anchors: readonly CoverageAnchor[];
}

/** 题 id 的唯一出处：`<题库键>#<0 起题号>`。 */
export function questionId(key: string, index: number): string {
  return `${key}#${index}`;
}

/**
 * 数一遍作答完成度。
 *
 * 纯函数：同样的 `groups` + `latest` 永远得到同样的结果；不读盘、不读钟。
 * `latest` 缺省（没作答过）时返回全 0，`complete` / `every_anchor_right` 都是 false。
 */
export function computeCoverage(
  groups: readonly CoverageGroup[],
  latest: LatestAnswers | null | undefined,
): Coverage {
  const answers = latest || {};
  const seen = new Set<string>();
  const anchors: CoverageAnchor[] = [];

  for (const group of groups) {
    // 手写 YAML 可能把同一个键放进两个锚点；只按第一份数，免得 total 虚高
    if (seen.has(group.key)) continue;
    seen.add(group.key);

    const total = group.questions.length;
    let answered = 0;
    let right = 0;
    for (let index = 0; index < total; index += 1) {
      const id = questionId(group.key, index);
      // 用 hasOwn：题 id 里可能有 `__proto__` 这类段，别让原型链冒充「答过」
      if (!Object.hasOwn(answers, id)) continue;
      const one = answers[id];
      if (one == null) continue;
      answered += 1;
      if (one.上次结果 && one.上次结果.对 === true) right += 1;
    }
    anchors.push({ key: group.key, total, answered, right });
  }

  const total = anchors.reduce((sum, one) => sum + one.total, 0);
  const answered = anchors.reduce((sum, one) => sum + one.answered, 0);
  const right = anchors.reduce((sum, one) => sum + one.right, 0);

  return {
    total,
    answered,
    right,
    complete: total > 0 && answered === total,
    every_anchor_right: anchors.length > 0 && anchors.every((one) => one.right > 0),
    anchors,
  };
}
