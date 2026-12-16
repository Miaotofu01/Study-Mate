// StudyMate 阅读端 —— DSH 客户端插件（Client 半）。
//
// 注册契约（已在本机安装的 0.2.0-rc.2 上核对）：
//   · 本文件保留阅读端源码；正式 ./client 由 scripts/build-client.mjs 组合为 dist/client.js，仍只登记一次；
//   · 本文件只做两件事：window.__ModuleLoader__.load() 登记工厂，工厂返回 { inject, apply }；
//   · 工厂体在**物化时**才执行（不是脚本执行时），所以样式注入这类副作用放在工厂里是安全的；
//   · 模块表只有 9 个键：react / react/jsx-runtime / react-dom / react-dom/client /
//     @deepseek-ai/cordis / dsh-client-store / dsh-client-ui-slots /
//     dsh-client-ui-primitives / dsh-client-ui-dockkit。这里只用 react —— 按插件规范，
//     不 require 任何 Harness 客户端包（它们会随版本变，且插件是手写 JS、没有类型检查）。
//
// 占的座位：
//   · main（keyed/root，整块中央面板）—— 阅读端本体；
//   · sidebar.panellist —— 左栏那一行入口，点它 ctx.layout.selectPanel('studymate')。
//
// 数据来自 Host 半的 GET /api/studymate/library（见 lib/library.ts 与 bin/dsh-plugin.ts）。
// 阅读端**只写两处**（目标态规格 §4.3、ADR-0010）：学生自加的参考资料（POST /reference）与
// 作答数据（POST /attempts，落 attempts/<NNNN>-<节点id>.json）。作答绝不写回 .quiz.json。
// 写回的两件武器：幂等（operationId 重放回原回执）与版本号（expectedVersion 对不上就 409
// 拒绝并重读）；页面这侧的陈旧响应围栏见下面「作答落盘」那一节。
// 问答面板（#79；#105 起是宿主的一条真会话）也调 Host 半：POST /api/studymate/qa/session —— 只是
// 请它按「答疑模式」预设**建**一条会话（请求体只有 subject/node，用来拼标题）。请建完就撒手：
// 问答本身、上下文与落盘全归宿主那条会话，面板不拼 messages、不发模型请求、不写学习工作区
// （#107 退役了那条「面板自己调模型」的旧路由 POST /api/studymate/ask 与它那份上下文组装）。
window.__ModuleLoader__.load({
  id: '@yunmiao/studymate',
  factory(require, { notes = null } = {}) {
    const React = require('react');

    /* 无界笔记由正式组合入口（scripts/client-build-helpers.mjs 的 composeClient）**递进来**，
       不再作为宿主侧栏/独立 main 面板存在：笔记与学习共享同一个 main key，靠顶栏品牌按钮
       在同一个面板里切换。没有 options 的旧用法（离线导出、老宿主）保持原样——不出现切换按钮，
       品牌仍然回主页。形状校验放在这里：组合入口漏传一件时，构建/装载当场报错，而不是把
       一颗点不动的按钮带上线。 */
    const notesBridge = notes && typeof notes.NativeMainPanel === 'function'
      && typeof notes.PanelIcon === 'function' && typeof notes.CHAT_SLOT === 'string'
      ? notes : null;
    if (notes && !notesBridge) {
      throw new Error('StudyMate 笔记子模块的形状不对：需要 NativeMainPanel、PanelIcon 与 CHAT_SLOT');
    }

    /**
     * hyperscript：`h('div.card', props, ...kids)`。
     *
     * 不能直接用 React.createElement —— 它会把 `'div.card'` 整个当成标签名，
     * 造出一个叫 <div.card> 的未知元素：**没有 class，CSS 一条都不生效，但 DOM 里看着还在**，
     * 排查起来极其费劲（踩过：整页 classless，选择器全落空而页面「看起来有内容」）。
     * 这里把 `tag.class1.class2` 拆开：前面的当标签，后面的并进 className。
     * 组件（函数）原样透传。
     */
    function h(sel, props, ...kids) {
      // 只管字符串选择器：函数组件与 React.Fragment（那是个 symbol）原样交给 createElement，
      // 别拿 String() 去套——套了就会造出一个叫 "Symbol(react.fragment)" 的假标签。
      if (typeof sel !== 'string') return React.createElement(sel, props, ...kids);
      const parts = String(sel).split('.');
      const tag = parts[0] || 'div';
      const classes = parts.slice(1);
      if (!classes.length) return React.createElement(tag, props, ...kids);
      const merged = Object.assign({}, props);
      merged.className = [classes.join(' '), props && props.className].filter(Boolean).join(' ');
      return React.createElement(tag, merged, ...kids);
    }
    const { useState, useEffect, useMemo, useRef, useCallback } = React;

    /* ── Host 半的错误信封（唯一一份，见 lib/route-envelope.ts）───────────────
       失败恒为 `{ ok:false, error:{ code, message }, ...extra }`：
         · `routeCode` 取机读的短码（`version-conflict` / `body-invalid` / `network`…），
           页面按它分支；
         · `routeMessage` 取给人看的那句话，**原样**显示——学生照着它能自救。
       两个字段分开之后，「按码比较」与「取那句话」不再抢同一个 `error`。 */
    const routeError = (body) => (body && typeof body.error === 'object' && body.error !== null ? body.error : null);
    const routeCode = (body) => { const error = routeError(body); return error ? String(error.code || '') : ''; };
    const routeMessage = (body) => {
      const error = routeError(body);
      if (error && error.message) return String(error.message);
      // 兜底：不是我们的信封（老宿主 / 中间层塞进来的）时，别把一句话吞掉
      return (body && (body.message || (typeof body.error === 'string' ? body.error : ''))) || '';
    };

    const LIBRARY_ENDPOINT = '/api/studymate/library';
    const ASSET_ENDPOINT = '/api/studymate/asset';
    const REFERENCE_ENDPOINT = '/api/studymate/reference';
    // 作答数据的写入口；读走 payload（node.attempts），不另开一条读路径（见 lib/attempts-route.ts）
    const ATTEMPTS_ENDPOINT = '/api/studymate/attempts';
    // 建答疑会话那条路由（#105）：会话按「答疑模式」预设由插件**宿主半**建——浏览器的
    // `sessions.create` 只序列化 {workspaceId, cwd, sessionId}，会把 `agentPreset` 静默丢掉。
    // 实现在 lib/ask/session.ts；客户端只 retain 它并渲染它。
    const QA_SESSION_ENDPOINT = '/api/studymate/qa/session';
    /** 答疑会话的标题前缀：「答疑 · 科目 · 节点」。识别「上一段会话」只认它（spec #102）。 */
    const ASK_SESSION_PREFIX = '答疑';
    const ASK_SESSION_SEP = ' · ';
    /** retain 用的来源标签。**绝不能是 'mainView'**：宿主的 ui-session / ui-layout / ui-workspace
     *  都拿 `retainedBy.mainView` 判「谁是当前会话」，借了它就能顶掉学生正在看的会话。 */
    const ASK_RETAIN_SOURCE = 'studymateAsk';
    // 答疑会话的记忆表（#241）：「科目/节点标题 → sessionId」。面板挂载即建会话会积累空会话，
    // 识别又只认持久标题（宿主没投影出来时认不出刚建的那条，refresh 没落地还会再建一条）。
    // 面板把建成的会话记在这里：重挂先问记忆，问不到再去标题认，都没有才建——一条课一档。
    const ASK_SESSIONS_KEY = 'studymate.ask.sessions.v1';
    // 引用 chip（#106）：学生划中的那段正文作为**我们自己的引用来源**进会话草稿。唯一性键是
    // `(trigger, name)`——`@` 下宿主的官方来源叫 reference，'/' 下另有 skill 与 command，
    // 我们的名字都不能撞。`showGroupTitle:false`：`@` 那组菜单已经有一行标题，别再叠一行。
    const QUOTE_TRIGGER = '@';
    const QUOTE_SOURCE_NAME = 'studymate';
    /** `ref` 是我们自己编的字符串（宿主**没有**反序列化入口）：带上这个 kind 才认得出是自己编的。 */
    const QUOTE_REF_KIND = 'studymate.quote';
    /** chip 面上那行短文字的上限（按**码位**数）；草稿里的占位与 chip 都用它。 */
    const QUOTE_LABEL_MAX = 48;
    // 实验代跑（#77）：判分三轨的第三轨。学生按「跑一次」→ Host 半在 lab/ 目录里跑题目里
    // **声明过**的那条命令，真实输出落进作答数据（`跑` 那个字段）。实现在 lib/lab/**。
    const LAB_ENDPOINT = '/api/studymate/lab-run';
    // 任务进度（#73）：跑得久时代跑变成一个可查、可取消的任务，这条只读路由是它的板子。
    const TASKS_ENDPOINT = '/api/studymate/tasks';
    // 变更推送（#74、#335）：Host 半监听学习工作区，内容一变就推一条「变了」的通知。
    // 长连接走 /plugins 精确路由，避开宿主更新时等待排空的 /api 在途请求集合；该路由在
    // Host 半显式复用 connection.requestRejection 做会话认证。EventSource 自己会重连。
    const EVENTS_ENDPOINT = '/plugins/studymate/events';
    const COMPAT_EVENTS_ENDPOINT = '/api/studymate/events';
    // 公式排版的离线资源（#91）：随包发的 KaTeX dist，由 Host 半**一条文件一条精确路由**投送
    // （清单在 lib/math.ts，注册在 lib/math-route.ts）。**只在页面确实出现数学式时才取**——
    // 见下面「公式排版」那一节；没有数学式的页面一个请求都不发。
    const MATH_ENDPOINT = '/api/studymate/math';
    // 插件页（插件管理 → StudyMate）：学习工作区的配置与状态。状态只读、配置走原生 config
    // （宿主 `Config.workspace`），目录选择用官方 `uiWorkspace.pickDirectory`——不自绘浏览对话框
    // （那两个 directory-flow 槽是 ui-workspace 的，第三方插件既不能声明也不能渲染）。
    const STATUS_ENDPOINT = '/api/studymate/status';
    const PAGE_NS = '@yunmiao/studymate';
    /** 本包在 profile 里的插件行 id（`cordis.patch.yml` 那份）：config 槽的 key 与状态卡的行判据都从它派生。 */
    const PAGE_ROW_ID = 'studymate';
    const PAGE_ROW_KEY = PAGE_NS + '#' + PAGE_ROW_ID;

    /* ═══════════════════════════════════════════════════════════════════════
       样式：整份作为字符串注入一个 <style>。
       色值一律走 --dsw-alias-* 主题 token（宿主主题插件定义在 body 上，亮暗自动切），
       只在少数几个「没有它就会透明到看不清」的地方留了兜底值——token 改名时外观退化，
       但不会把版面打散。
       ═══════════════════════════════════════════════════════════════════════ */

    const NARROW_CSS = `
  .smb-wrap { padding: 16px 14px 90px; }
  .smb-topbar {
    grid-template-columns: auto minmax(0, 1fr);
    grid-template-areas:
      "brand crumbs"
      "tools tools";
    grid-template-rows: minmax(var(--smb-topbar-row), auto) minmax(30px, auto);
    padding: 8px 12px;
  }
  .smb-topbar__tools { justify-self: stretch; justify-content: flex-end; gap: 6px; }
  .smb-crumb { max-width: 12em; }
  .smb-continue__bar { flex-wrap: wrap; }
  .smb-continue__bar .smb-progressbar { width: 100%; }
  .smb-course { flex-wrap: wrap; }
  .smb-course__side { width: 100%; justify-content: space-between; }
  .smb-course__bar { width: auto; flex: 1; }
`;

    const CSS = `
.smb-rightbar-host { flex: 1; min-width: 0; min-height: 0; position: relative; container: studymate-rightbar / inline-size; }
.smb-rightbar-host .smb-palette { position: absolute; padding: 12px; }
.smb-rightbar-host .smb-palette__box { width: min(680px, 100%); max-height: 100%; }
.smb-rightbar-host .smb-palette__input input { min-width: 0; }
.smb-root {
  --smb-line: var(--dsw-alias-border-l1, #e6e8ee);
  --smb-line-strong: var(--dsw-alias-border-l2, #d5d9e2);
  --smb-text: var(--dsw-alias-label-primary, #1b1f27);
  --smb-text-2: var(--dsw-alias-label-secondary, #4d5666);
  /* 三/四级文字：宿主自己的 label-tertiary / label-caption 是给「大字号或非正文」设计的，
     当 11–12px 正文用，亮色下只有 3.7:1 / 2.1:1——达不到 AA 的 4.5:1。规范不让自调色
     （只引 --dsw-alias-*），所以按 AA 把这两档往主文字色混：色相还是宿主那一族，明度够读。
     比例不是拍脑袋：scripts/tests/test_client_tokens.mjs 逐档算对比度，改坏了就红。
     代价记一笔：四档的深浅差因此收窄（3/4 档更靠近 2 档），层次改由字号与字重承担。 */
  --smb-text-3: color-mix(in srgb, var(--dsw-alias-label-tertiary, #6b7484) 72%, var(--dsw-alias-label-primary, #1b1f27));
  --smb-text-4: color-mix(in srgb, var(--dsw-alias-label-caption, #7e8798) 52%, var(--dsw-alias-label-primary, #1b1f27));
  --smb-bg: var(--dsw-alias-bg-base, #f6f7f9);
  --smb-panel: var(--dsw-alias-bg-layer-1, #fff);
  --smb-raise: var(--dsw-alias-bg-layer-2, #f4f5f8);
  --smb-hover: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.04));
  --smb-brand: var(--dsw-alias-brand-primary, #2f6fdc);
  --smb-done: var(--dsw-alias-state-success-primary, #1a7f43);
  --smb-learning: var(--dsw-alias-state-warn-primary, #9a6700);
  --smb-todo: var(--dsw-alias-state-idle-primary, #79808f);
  --smb-error: var(--dsw-alias-state-error-primary, #c3352b);
  --smb-info: var(--dsw-alias-state-business-primary, #4a58d6);
  /* 语义色的「文字档」：上面那六个是拿来画点、描边、填色的饱和色，直接当文字用，
     亮色下绿 2.3:1 / 琥珀 2.2:1 / 蓝 4.2:1，都不到 AA 的 4.5:1。点与描边继续用饱和档
     （非文字，AA 只要求 3:1），**文字一律改用下面这几档**往主文字色混过的版本。
     --smb-text-brand 不需要：品牌色本身就是主文字色（亮 18.9:1 / 暗 15.0:1）。 */
  --smb-text-done: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f43) 54%, var(--dsw-alias-label-primary, #1b1f27));
  --smb-text-learning: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #9a6700) 52%, var(--dsw-alias-label-primary, #1b1f27));
  --smb-text-info: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a58d6) 80%, var(--dsw-alias-label-primary, #1b1f27));
  --smb-text-link: color-mix(in srgb, var(--dsw-alias-link, #2f6fdc) 80%, var(--dsw-alias-label-primary, #1b1f27));
  /* 代码行三档里「输出」与「注释」两档（#115）。为什么不挑现成档：中性文字阶梯的 2/3/4 档
     在亮色下塌成同一支灰（5.55 / 5.61 / 5.62，压代码块底），再往下 label-tertiary 3.55、
     label-caption 2.04 都够不到 AA——挑档的话注释与输出只能差 1.3%，肉眼同色。
     改成把**主文字色朝页面底连续混**：混得越少越亮，档位是连续的，空档就填上了。
     86% / 72% 是实测挑的（命令档直接用 --smb-text）：相邻两档的对比度差
     亮 +47.9% / +67.6%、暗 +34.0% / +38.9%，三档在**全部**表面上都 ≥ AA 4.5
     （亮 18.08 / 12.23 / 7.30，暗 16.47 / 12.29 / 8.85）。
     两半都由机器守着：scripts/tests/browser/lesson_body_test.mjs 断相邻档差 ≥ 20% 与 AA，
     scripts/tests/test_client_tokens.mjs 断这两支在每张表面上都达 AA。
     混的是上面那两支**本地包装**（--smb-text / --smb-bg），不是裸 alias：兜底值挂在包装上，
     宿主改名时颜色退化成包装里的兜底、版面不散——比塞一个会过期的字面值好；宿主 alias 的
     存在性则由下面那条「引到的 alias 必须存在」兜着。全文件的 token 定义因此没有一支
     引裸 alias 不带兜底。 */
  --smb-code-out: color-mix(in srgb, var(--smb-text) 86%, var(--smb-bg));
  --smb-code-cmt: color-mix(in srgb, var(--smb-text) 72%, var(--smb-bg));
  --smb-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  /* 中性填充（chip 底、表头、引用块、热力空格、进度条槽……）：原来引的
     --dsw-alias-fill-tertiary 与 --dsw-alias-fill-l2 **宿主根本没定义**（整棵宿主树里
     0 个定义点、只有引用），一直是兜底 rgba(0,0,0,.0x) 在顶着——亮色下凑合，暗色下几乎看不见。
     换成宿主真实存在的 markdown-tag（亮 #f1f3f5 / 暗 #2c2c2e），亮暗都成立。
     这条由 scripts/tests/test_client_tokens.mjs 的「引到的 alias 必须存在」兜着。 */
  --smb-fill: var(--dsw-alias-markdown-tag, rgba(0,0,0,.04));
  /* 字号与行高**成对**出现：一档 = 一个 --smb-fs-* 加一个同名的 --smb-lh-*。
     为什么成对（#89）：行高原来散着六种写法，字号也两级并存（12.5px 与 13px）——同一屏里
     两段正文一大一小，字的疏密就成了偶然值。配对之后「换字号必然换行高」是默认动作，
     想漏也漏不掉（scripts/tests/test_client_typography.mjs 断配对齐全）。
     正文**只有一档**（--smb-fs-body）：成句的文字都用它，不许再冒出第二种正文字号。
     页与课件的一级标题 h1 那一档同时供主页大标题用——原来 24/25/26 三个值各写各的，
     差一像素看不出来，却让「一级标题」这个说法在三处各是一个数。
     元信息档（角标、chip、图注、控件文字）**不进这套阶梯**：它们不成句，尺寸跟着控件走，
     所以 CSS 里 ≤12px 的字面值仍然允许——但**不允许再往上**：超过 12px 就得引阶梯里的
     某一档，否则同一屏里又会冒出第二种正文字号（这条由上面那个套件守着）。
     间距与圆角**没有**进 token：它们没有「两套并存」这个问题，摊到全文件只是换个写法。 */
  --smb-fs-body: 13px;   --smb-lh-body: 1.65;   /* 正文：正文列与右栏题面/选项/解析 */
  --smb-fs-lead: 15px;   --smb-lh-lead: 1.45;   /* 块、卡片、行标题与控件里的大字 */
  --smb-fs-h2: 17px;     --smb-lh-h2: 1.35;     /* 小节标题 */
  --smb-fs-hero: 18px;   --smb-lh-hero: 1.35;   /* 主卡标题（比 lead 大一档，不跟 h1 抢） */
  --smb-fs-h1: 25px;     --smb-lh-h1: 1.25;     /* 页与课件的一级标题 */
  --smb-fs-brand: 16px;  --smb-lh-brand: 1.3;   /* 顶栏品牌切换（比正文 13px 明显一档） */
  --smb-fs-code: 12px;   --smb-lh-code: 1.6;    /* 等宽：代码块、文件预览 */
  /* 中文正文的段落缩进：**首行 2 字符、从属每级 2 字符**。
     为什么要这两个 token（学生 2026-11-15）：「把首行缩进两个字符的样式规范做好，还有从属
     关系的 Tab 缩进」——中文正文靠首行那两格认「新的一段从这里开始」，靠每级两格认从属；
     没有这两格，一整屏的字连成一片，读者找不到段界与层级。
     取值**用 em，不用 px**：2em 与字号同倍数，学生把正文从 13px 调到 20px 之后仍然是
     「空两格」；写死 26px 就只在 13px 那一档对。这和上面那条「字号只有一档」是同一件事的
     两面——字号能换档（顶栏四档），缩进就必须跟着换。
     数从哪来：「2 字符」不是估的。Word 的样式表里正文是 w:ind w:firstLineChars="200"
     （200 ÷ 100 = 2 个字符），列表族 List/List2/List3 是 w:left="360"/"720"/"1080"
     （每级 +360 twips = 2 个字符）——两条独立的写法指向同一个数。中文排版的通行做法
     也是「段首空两格」，这一档因此不叫「我们的偏好」，就是规范本身。
     ⚠ 这两个 token 是**缩进的唯一落点**：改这里，正文与列表一起变；
     scripts/tests/test_client_typography.mjs 按这里的取值断，别在别处再写一个数。 */
  --smb-indent-first: 2em;      /* 首行缩进：2 个字符 */
  --smb-indent-step: 2em;       /* 从属层级：每级 2 个字符 */
  --smb-motion: 140ms;
  --smb-topbar-row: max(32px, calc(var(--smb-fs-body) * var(--smb-lh-body) + 8px));
  /* 收起态窄轨的宽。**只在这里写一遍**：脚本侧量渲染出来的窄轨（LessonPage 的 measure），
     把手落点也从量出来的值算——ADR-0011 记过「38px 在样式表与脚本里各写一遍，改一处
     忘一处会让把手错位」，这里就是那唯一的一处。 */
  --smb-rail: 38px;

  /* 三级钻取：顶栏 + 唯一的滚动区。每一级是一屏（规格 §4.1），
     所以这里不并排、不分区，滚动交给里面的 .smb-scroll。 */
  color-scheme: light;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--smb-bg);
  color: var(--smb-text);
  font-size: var(--smb-fs-body);
  line-height: var(--smb-lh-body);
  text-align: left;
}
body[data-ds-dark-theme] .smb-root { color-scheme: dark; }
.smb-root *, .smb-root *::before, .smb-root *::after { box-sizing: border-box; }

/* 同一个 main 里的两个面：学习与无界笔记。
   非活动面用 visibility:hidden 留在文档流里（绝对定位铺满），不 display:none：
   学习页的滚动位置与笔记画布的 ReactFlow 测量/视口都靠「尺寸一直在」才不用重建。
   inert 让隐藏面既不接键盘也不进 tab 序，隐藏的笔记不会在后台抢焦点。 */
.smb-surfaces { position: relative; flex: 1; min-height: 0; min-width: 0; display: flex; flex-direction: column; }
.smb-surface { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; }
/* opacity:0 是兜底：笔记内部有组件显式写 visibility:visible（侧栏 v5 收起态），
   只靠父级的 visibility 会被子级重新打开，露在学习的面上。 */
.smb-surface[data-hidden="1"] { position: absolute; inset: 0; visibility: hidden; opacity: 0; pointer-events: none; }

/* 学习左栏与右检查器里的笔记：组件自带样式（构建时限定在 .studymate-notes 下），
   这里只给它们一个量得到高度的盒子，**不改它们内部的分类与画布**。
   左栏切到笔记时整块取代节点树；右栏的笔记 tab 与无界侧栏共用同一份 store，
   所以两边看到的是同一条选中与同一份正文。 */
.smb-left__body > .studymate-notes { height: 100%; min-height: 240px; }
.smb-right__body > .studymate-notes { height: 100%; min-height: 320px; }
/* 侧栏没有无界的 .app-shell，且每个共享编辑器也有自己的命名空间根。
   在所有侧栏笔记根上接入当前宿主令牌，防止默认浅色重新覆盖继承值。 */
.smb-root .smb-left__body .studymate-notes,
.smb-root .smb-right__body .studymate-notes {
  color: var(--smb-text); background: var(--smb-panel); color-scheme: inherit;
  --surface: var(--smb-panel); --surface-raised: var(--smb-raise); --surface-2: var(--smb-raise);
  --canvas: var(--smb-bg); --input: var(--smb-raise); --code: var(--smb-raise);
  --text: var(--smb-text); --text-strong: var(--smb-text); --muted: var(--smb-text-3);
  --border: var(--smb-line-strong); --border-soft: var(--smb-line);
  --accent: var(--smb-text-link); --accent-strong: var(--smb-text-link);
  --accent-soft: color-mix(in srgb, var(--smb-brand) 10%, var(--smb-panel));
  --ink: var(--smb-text); --line: var(--smb-line-strong);
  --teal: var(--smb-text-link); --teal-dark: var(--smb-text-link); --teal-soft: var(--smb-raise);
  --code-gutter: var(--smb-bg);
}
.smb-root .learning-notes-tree .notes-error,
.smb-root .learning-notes-panel .notes-error,
.smb-root .learning-notes-tree .notes-status [role="alert"],
.smb-root .learning-notes-panel .notes-status [role="alert"] { color: var(--smb-text); }
.smb-left__switch {
  display: flex; gap: 2px; margin: 0 2px 10px; padding: 2px;
  border: 1px solid var(--smb-line); border-radius: 8px; background: var(--smb-fill);
}
.smb-left__switch button {
  flex: 1; padding: 4px 8px; border: 0; border-radius: 6px; background: transparent;
  color: var(--smb-text-3); font: inherit; font-size: 12px; cursor: pointer;
}
.smb-left__switch button:hover { color: var(--smb-text); background: var(--smb-hover); }
.smb-left__switch button[aria-pressed="true"] {
  color: var(--smb-text); background: var(--smb-panel); font-weight: 600;
  box-shadow: inset 0 0 0 1px var(--smb-line-strong);
}

/* 无界笔记里嵌入的课程引用（只读）：复用课件正文的排版类，但把「正文列」的页边距
   收回到卡片内——笔记画布不该出现第二套页面留白。 */
.smb-refcourse { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.smb-refcourse__bar {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 8px 10px; border: 1px solid var(--smb-line); border-radius: 10px;
  background: var(--smb-panel); font-size: 12px; color: var(--smb-text-3);
}
.smb-refcourse__bar b { color: var(--smb-text); font-weight: 600; }
.smb-refcourse__body {
  border: 1px solid var(--smb-line); border-radius: 10px; background: var(--smb-panel);
  overflow: auto; max-height: 72vh;
}
.smb-refcourse__body .smb-doc { max-width: none; padding: 16px 18px 24px; }
.smb-refcourse__body .smb-doc h1 { font-size: var(--smb-fs-hero); }
.smb-refcourse__missing { padding: 14px 16px; }
.smb-refcourse__missing p { margin: 0 0 10px; color: var(--smb-text-2); }
.smb-surface--notes { position: relative; overflow: hidden; }

/* 动效四档（规格 §4.4「动效分 auto/full/reduced/off 四档」，对齐 F7）。
   档位挂在 .smb-root 的 data-motion 上，只改 --smb-motion 一个值——所有过渡与
   动画都吃它，所以没有第二条路径要同步。数值与 lib/client.js 的 motionFor() 一一对应
   （scripts/tests/test_client_pure.mjs 断言两者一致，此处不许单独手改）。
     auto    ：跟随系统。系统没说「减少动效」就是全动效。
     full    ：全动效（140ms）。
     reduced ：缩短（70ms）——状态变化还看得出方向，只是不晃。
     off     ：关掉（0ms）。
   为什么 auto 落到 reduced 而不是 off：off 会让「点题目标记滑出右栏」这类定位变化
   突然出现，反而更难跟；「减少动效」要的是少晃，不是没有反馈。 */
.smb-root[data-motion="full"] { --smb-motion: 140ms; }
.smb-root[data-motion="reduced"] { --smb-motion: 70ms; }
.smb-root[data-motion="off"] { --smb-motion: 0ms; }
@media (prefers-reduced-motion: reduce) {
  .smb-root[data-motion="auto"] { --smb-motion: 70ms; }
}

/* 字号四档（规格 §4.4：字号档与主题、动效档同属浏览器本地偏好，换科目、换层级都不变）。
   档位挂在 .smb-root 的 data-font 上，只改上面那六个字号——行高本来就与字号成对，
   所以换的是**整梯**，不是「正文一格」。
   为什么整梯一起放大：六档是彼此相对的关系（lead 只比正文大一档，hero 夹在 lead 与 h1 之间），
   只放大正文会让 15px 的 lead 反被正文顶上去，同一屏又冒出两种正文大小——正是 #89 要消掉的那种。
   取值由 FONT_BODY 按比例取整得出，与 lib/client.js 的 fontTokens() 一一对应
   （scripts/tests/test_client_pure.mjs 逐档断言，此处不许单独手改）。
     standard：正文 13px（默认；浏览器套件量「一屏只有一种正文字号」用的也是这一档）
     medium  ：15px
     large   ：17px
     xlarge  ：20px
   行高比四档一致：换字号时字距的疏密不该跟着变成第二个变量。
   元信息档（≤12px 的字面值：角标、chip、控件文字）不跟着放大——它们不成句，尺寸跟着控件走。
   正文列上限 900px 没跟着放大：特大档下每行约 45 个汉字，仍在舒适带里，且不再拉宽三栏。 */
.smb-root[data-font="medium"] {
  --smb-fs-body: 15px;   --smb-lh-body: 1.65;
  --smb-fs-lead: 17px;   --smb-lh-lead: 1.45;
  --smb-fs-h2: 20px;     --smb-lh-h2: 1.35;
  --smb-fs-hero: 21px;   --smb-lh-hero: 1.35;
  --smb-fs-h1: 29px;     --smb-lh-h1: 1.25;
  --smb-fs-code: 14px;   --smb-lh-code: 1.6;
}
.smb-root[data-font="large"] {
  --smb-fs-body: 17px;   --smb-lh-body: 1.65;
  --smb-fs-lead: 20px;   --smb-lh-lead: 1.45;
  --smb-fs-h2: 22px;     --smb-lh-h2: 1.35;
  --smb-fs-hero: 24px;   --smb-lh-hero: 1.35;
  --smb-fs-h1: 33px;     --smb-lh-h1: 1.25;
  --smb-fs-code: 16px;   --smb-lh-code: 1.6;
}
.smb-root[data-font="xlarge"] {
  --smb-fs-body: 20px;   --smb-lh-body: 1.65;
  --smb-fs-lead: 23px;   --smb-lh-lead: 1.45;
  --smb-fs-h2: 26px;     --smb-lh-h2: 1.35;
  --smb-fs-hero: 28px;   --smb-lh-hero: 1.35;
  --smb-fs-h1: 38px;     --smb-lh-h1: 1.25;
  --smb-fs-code: 18px;   --smb-lh-code: 1.6;
}
.smb-root ::-webkit-scrollbar { width: 10px; height: 10px; }
.smb-root ::-webkit-scrollbar-thumb {
  background: var(--dsw-alias-scrollbar-bg-l1, rgba(0,0,0,.2));
  border-radius: 99px; border: 2px solid transparent; background-clip: content-box;
}
.smb-root :focus-visible { outline: 2px solid var(--smb-brand); outline-offset: 2px; border-radius: 6px; }

/* ── 左栏 ───────────────────────────────────────────────────────────────── */
.smb-left {
  display: flex; flex-direction: column; min-width: 0; min-height: 0;
  border-right: 1px solid var(--smb-line);
  background: var(--smb-panel);
}
.smb-left__head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--smb-line); }
.smb-brand { display: flex; align-items: center; gap: 8px; font-weight: 600; letter-spacing: -.01em; }
.smb-brand__mark {
  display: grid; place-items: center; width: 22px; height: 22px; border-radius: 7px;
  background: var(--smb-brand); color: var(--dsw-alias-label-primary-inverted, #fff);
  font-size: 12px; font-weight: 700;
}
.smb-spacer { flex: 1; }
.smb-searchbtn {
  display: flex; align-items: center; gap: 6px; flex: none; white-space: nowrap; min-height: 28px; padding: 4px 9px;
  border: 1px solid var(--smb-line-strong); border-radius: 99px;
  background: transparent; color: var(--smb-text-3); font: inherit; font-size: 12px; line-height: 1.4; cursor: pointer;
}
.smb-searchbtn:hover { background: var(--smb-hover); color: var(--smb-text); }
/* 动效档与字号档的选择器：顶栏右端，紧挨搜索。用原生 select（自带键盘与读屏），
   显式设 color-scheme 与实底选项色，暗色宿主（body[data-ds-dark-theme]）与离线浅色页各自保持高对比。 */
.smb-motionpick, .smb-fontpick { display: flex; align-items: center; flex: 0 1 auto; min-width: 0; }
.smb-select {
  min-height: 28px; max-width: 100%; min-width: 0; padding: 3px 6px;
  border: 1px solid var(--smb-line-strong); border-radius: 7px;
  background: var(--smb-panel); color: var(--smb-text); font: inherit; font-size: 12px; line-height: 1.4;
  cursor: pointer; color-scheme: light;
}
.smb-select:hover {
  background: color-mix(in srgb, var(--smb-hover), var(--smb-panel));
  border-color: var(--smb-text-3);
  color: var(--smb-text);
}
.smb-select option { background: var(--smb-panel); color: var(--smb-text); }
body[data-ds-dark-theme] .smb-select { color-scheme: dark; }
.smb-kbd {
  font-family: var(--smb-mono); font-size: 10px; padding: 0 4px; border-radius: 4px;
  border: 1px solid var(--smb-line-strong); border-bottom-width: 2px; color: var(--smb-text-4);
}

.smb-left__body { flex: 1; min-height: 0; overflow-y: auto; padding: 10px 8px 24px; }
.smb-left__title {
  display: flex; align-items: center; gap: 6px;
  padding: 4px 6px; font-size: 11px; letter-spacing: .06em;
  color: var(--smb-text-4); text-transform: uppercase;
}
.smb-left__title b { font-weight: 600; }
/* 标题默认大写（.smb-left__title 的 letter-spacing 配小字号）；文件名不能跟着变大写 */
.smb-left__title--plain { text-transform: none; }

.smb-level { margin: 6px 0 2px; }
.smb-level__label { padding: 2px 6px; font-size: 11px; color: var(--smb-text-4); }
.smb-node {
  display: flex; align-items: center; gap: 7px; width: 100%;
  padding: 5px 8px; margin-bottom: 1px;
  border: 1px solid transparent; border-radius: 7px;
  background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.smb-node:hover { background: var(--smb-hover); }
.smb-node[aria-current="true"] { background: var(--smb-raise); border-color: var(--smb-line-strong); }
.smb-node__no { font-family: var(--smb-mono); font-size: 11px; color: var(--smb-text-4); flex: none; }
.smb-node__title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.smb-node__none { font-size: 11px; color: var(--smb-text-4); flex: none; }
.smb-node[aria-current="true"] .smb-node__title { font-weight: 600; }

.smb-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--smb-todo); }
.smb-dot--学习中 { background: var(--smb-learning); }
.smb-dot--已学完 { background: var(--smb-done); }

.smb-fold { border-top: 1px solid var(--smb-line); margin-top: 10px; padding-top: 6px; }
.smb-fold__head {
  display: flex; align-items: center; gap: 6px; width: 100%;
  padding: 5px 6px; border: 0; border-radius: 6px;
  background: transparent; color: var(--smb-text-2); font: inherit; font-size: 12px; cursor: pointer;
}
.smb-fold__head:hover { background: var(--smb-hover); }
.smb-fold__count { margin-left: auto; color: var(--smb-text-4); font-size: 11px; }
.smb-fold__body { padding: 2px 8px 8px; }
.smb-term { padding: 5px 0; border-bottom: 1px solid var(--smb-line); }
.smb-term:last-child { border-bottom: 0; }
.smb-term b { font-weight: 600; }
.smb-term p { margin: 2px 0 0; color: var(--smb-text-2); font-size: 12px; }
.smb-term i { display: block; margin-top: 2px; color: var(--smb-text-4); font-size: 11px; font-style: normal; }
.smb-rec { display: flex; gap: 8px; padding: 5px 0; border-bottom: 1px solid var(--smb-line); font-size: 12px; }
.smb-rec:last-child { border-bottom: 0; }
.smb-rec time { flex: none; width: 62px; font-family: var(--smb-mono); font-size: 11px; color: var(--smb-text-4); }
.smb-mis { padding: 6px 0; border-bottom: 1px solid var(--smb-line); font-size: 12px; }
.smb-mis:last-child { border-bottom: 0; }
.smb-mis b { display: flex; align-items: center; gap: 6px; font-weight: 550; }
.smb-mis p { margin: 2px 0 0; color: var(--smb-text-2); }
.smb-mis em { color: var(--smb-text-4); font-style: normal; }
.smb-left__foot {
  padding: 8px 12px; border-top: 1px solid var(--smb-line);
  color: var(--smb-text-4); font-size: 11px;
}

/* ── 中栏 ───────────────────────────────────────────────────────────────── */
.smb-center { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.smb-center__head {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 9px 16px; border-bottom: 1px solid var(--smb-line); background: var(--smb-panel);
}
/* 顶部这一条里装的四样：第几课 / 课件标题 / 标签 / 小节跳转，右端是作答进度。
   原来标题与小节目录是**两条**，两条都只占左边一小截、右半条空着（#89）——
   合成一条之后左边是「这是哪一课」、紧跟着「去哪个小节」，窄画布下这条自己换行
   （而不是把某一半空着）。小节跳转不跟正文滚，所以它一直在。
   面包屑（.smb-crumb）的规则只有一处，在下面的「顶栏」一节（.smb-crumbs 那几行）：
   这里原来还有一份旧副本（面包屑住中栏时留下的），同特异度下后写的顶栏那份赢，
   于是它只剩 display/align-items/gap 三个属性在生效——#98 把两份并成了一份，
   别在这里再加回来：要改面包屑就去顶栏那处改。 */
.smb-center__name { font-weight: 600; }
.smb-center__no { font-family: var(--smb-mono); font-size: 11px; color: var(--smb-text-4); }
.smb-secs { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; min-width: 0; }
.smb-sec {
  padding: 2px 8px; border: 0; border-radius: 6px; background: transparent;
  color: var(--smb-text-3); font: inherit; font-size: 12px; cursor: pointer; white-space: nowrap;
}
.smb-sec:hover { background: var(--smb-hover); color: var(--smb-text); }
.smb-sec[aria-current="true"] { background: var(--smb-raise); color: var(--smb-text); font-weight: 550; }
.smb-center__body { flex: 1; min-height: 0; overflow-y: auto; scroll-behavior: smooth; }

/* 正文的测宽。**不是填满窗口**——一行太长眼睛会找不回行首；但也不该是宽画布正中
   一条卡在上限里的细条（父 spec #84 的现状与差距二：真宿主里正文只占可用宽约 28%）。
   所以三段：760px 是下限（窄画布下等于铺满中栏，不比以前更窄），66% 是宽画布上的占宽，
   900px 是上限（13px 正文下一行约 69 个汉字，再宽就该换行了）——#89 把正文钉成
   13px/1.65（token 块里的 --smb-fs-body / --smb-lh-body），这条上限就是按那一档算的。

   正文列：一切「读」的东西都在这棵树里。
   overflow-wrap: anywhere 是给**长标识符、长 URL、连成一串的路径**留的活口：
   没有它，一个不含空格的 token 会把整列撑宽、筛出横向滚动条（#89 的验收条目）。
   注意它不动 <pre>：代码块自己有块内横向滚动，见 .smb-code pre。 */
.smb-doc { max-width: min(100%, clamp(760px, 66%, 900px)); margin: 0 auto; padding: 20px 24px 120px; overflow-wrap: anywhere; }
.smb-doc h1 { margin: 0 0 8px; font-size: var(--smb-fs-h1); letter-spacing: -.02em; line-height: var(--smb-lh-h1); }
.smb-goal {
  margin: 0 0 22px; padding: 10px 14px; border-radius: 8px;
  border-left: 3px solid var(--smb-brand); background: var(--smb-raise);
  color: var(--smb-text-2); font-size: var(--smb-fs-body);
}
/* 点小节跳转时留出的上边距。原来给到 60px 是为了「别被 sticky 的小节目录条盖住」，
   那条已经并进顶部那一条（不在滚动区里了，盖不住正文），所以这里只留一点点呼吸。
   ⚠ 改这个值会挪动阅读位置恢复量到的小节坐标；捕获与恢复两侧量的是同一套几何，
   所以不会失准，但 scripts/tests/browser/reading_position_test.mjs 的读数会跟着动。 */
.smb-sec-block { scroll-margin-top: 16px; }
.smb-doc h2 { margin: 30px 0 10px; font-size: var(--smb-fs-h2); letter-spacing: -.01em; line-height: var(--smb-lh-h2); }
.smb-doc h3 { margin: 22px 0 8px; font-size: var(--smb-fs-lead); line-height: var(--smb-lh-lead); }
.smb-doc p {
  margin: 12px 0;
  /* 成段的正文：首行空两格 + 两端对齐（取值与来历见 token 块里那两个 --smb-indent-*）。
     为什么是这两条：中文正文靠首行那两格认「新的一段从这里开始」；右边缘齐平（justify）
     让行尾不参差，一屏的字读下来是一条直线，不是一串长短不一的尾巴。 */
  text-indent: var(--smb-indent-first);
  text-align: justify;
}
/* 上面那条只管**成句的正文**。这几类段落不算：它们自己有边距、边框或小字号，
   再叠一层首行缩进就看不出谁是谁，两端对齐在短句上还会拉出难看的字间距。
     · 课头的元信息行（科目 · 第 N 课）与本节目标：框内的一行标签；
     · 提示卡、练习块里的段落：容器自己已经缩进过；
     · 代码块框内的解释槽（「::: code」的 caption）：贴着自己的框，不能再空两格；
     · 标注弹层里的段落：它是浮在正文上的卡片、不是正文，.smb-annot-popover 还挂在
       article.smb-doc 里面（见「标注」那一节）。漏掉它的话，带注释时那句
       white-space: pre-wrap 的手写换行会第一行缩两格、第二行顶格；没有注释时，
       「这条标注没有注释。」与只读提示也会跟着首行缩进、两端对齐。
   选择器必须比「.smb-doc p」更特异（都是两段类名），且**写在它后面**——同特异度下后写的赢。 */
.smb-doc .smb-hero__eyebrow, .smb-doc .smb-goal,
.smb-doc .smb-note p, .smb-doc .smb-practice p, .smb-doc .smb-code__caption,
.smb-doc .smb-annot-popover p {
  text-indent: 0; text-align: left;
}
/* 列表：从属层级每级缩进 2 字符（与「--smb-indent-first」同一个数，所以共用一档「2 个字符」）。
   padding-left 只在这里给一次——原来那处写死 1.4em，与「一级两个字」对不上。 */
.smb-doc ul, .smb-doc ol { margin: 12px 0; padding-left: var(--smb-indent-step); }
.smb-doc li { margin: 3px 0; }
/* 子列表贴着自己那一项，别把上一级的 12px 外边距再叠一遍 */
.smb-doc li > ul, .smb-doc li > ol { margin: 3px 0; }
.smb-doc a { color: var(--smb-text-link); text-underline-offset: 3px; }
.smb-doc strong { font-weight: 650; }
.smb-doc code {
  font-family: var(--smb-mono); font-size: .88em; padding: .12em .38em; border-radius: 5px;
  background: var(--dsw-alias-markdown-inline-code, rgba(0,0,0,.06));
}
/* 公式：元素里**先放 TeX 原文**，KaTeX 到位之后才换成排版结果（降级可读，不会白屏）。
   所以「带 .smb-math / .smb-math-block 的那一层」是**容器**，KaTeX 的输出在它里面（.katex）。
   容器自己那两行字体样式只在降级态生效：KaTeX 的 .katex 自带 font 简写，会盖掉外面的斜体。 */
.smb-math { font-family: "Latin Modern Math", "Cambria Math", var(--smb-mono); font-style: italic; }
.smb-math-block {
  margin: 14px 0; padding: 12px; border-radius: 8px; text-align: center;
  background: var(--smb-fill);
  font-family: "Latin Modern Math", "Cambria Math", var(--smb-mono); overflow-x: auto;
}
/* 排版失败时那一句人话（TeX 原文还留在上面，学生至少读得到内容）。挂在同一个容器里，
   所以行内与块级都不会被撑破：行内那句跟在公式后面，块级那句独立成行。 */
.smb-math__bad {
  display: block; margin: 6px 0 0; font-family: var(--smb-mono); font-style: normal;
  font-size: 11.5px; line-height: 1.5; text-align: left; color: var(--smb-text-4);
}
.smb-math > .smb-math__bad { display: inline; margin: 0 0 0 .5em; }
/* 代码块与终端块共用一副「文档站」骨架（#115）：底与顶栏换用宿主自己的 markdown 代码块 token，
   顶栏左边三颗中性点、右边写这段的语言标记，左边一列行号，行按行首前缀分三档。
   终端块不再另换一种底——两副骨架并成一副，学生只有一套读法。
   两条边界：颜色只引 token（顶栏亮色下与块体同色是宿主自己的做法，不补自造色）；行号与点
   是纯装饰，渲染时带 aria-hidden，不进无障碍树。 */
.smb-code { margin: 14px 0; border: 1px solid var(--smb-line); border-radius: 8px; overflow: hidden; background: var(--dsw-alias-markdown-code-block, var(--smb-raise)); }
.smb-code__bar {
  display: flex; align-items: center; gap: 8px; padding: 5px 12px; border-bottom: 1px solid var(--smb-line);
  background: var(--dsw-alias-markdown-code-block-banner, var(--smb-raise));
  font-family: var(--smb-mono); font-size: 11px;
}
/* 三颗等径单色点：终端味。只用既有中性 token（--smb-text-4）靠不透明度做层次——
   不引语义色（红黄绿会叫人以为出了错）、不自造色值。 */
.smb-code__dots { display: inline-flex; align-items: center; gap: 5px; }
.smb-code__dot { width: 9px; height: 9px; border-radius: 50%; background: var(--smb-text-4); opacity: .8; }
.smb-code__dot:nth-child(2) { opacity: .5; }
.smb-code__dot:nth-child(3) { opacity: .28; }
.smb-code__lang { margin-left: auto; color: var(--smb-text-3); font-weight: 550; letter-spacing: .02em; }
/* 行号槽是**独立于代码文本的一列**：代码在自己那一层横滚，行号不跟着跑（右对齐、选不中）。
   宽度按最宽的那个号自适应（下限仍是 2.5ch）：写死 2.5ch 时，行数一多、号变成三位数，
   一个号放不下就被折成两行——整列既对不上代码行，又把块撑得比代码还高。所以这里不写死宽度，
   而让槽贴着内容走，再加 white-space: nowrap 保证「一个号只占一行」（行数越多越宽，不会有断点）。
   两边同字号同行高、同 padding-top、都不折行，行号才逐行对得上代码行。 */
.smb-code__body { --smb-code-marker-space: 9px; display: flex; align-items: stretch; }
.smb-code__gutter {
  flex: 0 0 auto; min-width: calc(2.5ch + var(--smb-code-marker-space));
  padding: 10px var(--smb-code-marker-space) 10px 14px; text-align: right; user-select: none;
  white-space: nowrap;
  font-family: var(--smb-mono); font-size: var(--smb-fs-code); line-height: var(--smb-lh-code);
  color: var(--smb-text-4);
}
.smb-code__ln { display: block; }
/* 块里的 <code> 不再是「行内代码」（.smb-doc code 那一层）：它得整层变成普通块，字号回到代码档
   （--smb-fs-code）。不这么收，行内那套 .88em 字号 + 内边距会让代码行的行高与行号槽对不上，
   块底也会被行内代码的底色盖住。 */
.smb-code pre code { display: block; padding: 0; background: none; font-size: var(--smb-fs-code); }
.smb-code pre {
  flex: 1 1 auto; min-width: 0; margin: 0; padding: 10px 14px; overflow-x: auto;
  padding-inline-start: calc(14px - var(--smb-code-marker-space));
  font-family: var(--smb-mono); font-size: var(--smb-fs-code); line-height: var(--smb-lh-code);
}
/* 三档行：命令比输出亮一档、垫一条极淡的命令带；注释比输出暗一档；其余是输出（默认档）。
   档位由渲染层按行首前缀判（> 命令 / # 注释 / 其余输出），**文本一字不动**，只加呈现。
   三档的颜色在 token 块里按「主文字色往页面底混」取（--smb-code-out / --smb-code-cmt），
   相邻两档的对比度差 ≥ 20%——挑现成档在亮色下会塌成同一支灰，见 token 块那段注释。
   整宽对齐正文列：块是普通块级 div，行不写 fit-content 之类贴合内容的宽度。 */
/* 空行也得占一行的高度：每一行是**独立的块级 span**，空行的 span 里没有字，块级空元素的高度
   就是 0——代码里的空行被压掉、不占位，而行号槽那边照常编号（号是纯文本，行行都有字），
   于是整列比代码长出一截，多出来的号挂在代码下方（实测 9 行的块里 3 个空行：屏幕上只看得到
   6 行代码，行号却排到 9）。给它一行的高度——字号 × 行高，与 pre 里那一行同一套 token——
   空行才与行号逐行对得上。 */
.smb-code__line { display: block; width: max-content; min-width: 100%; min-height: calc(var(--smb-fs-code) * var(--smb-lh-code)); }
.smb-code__line--cmd { color: var(--smb-text); background: var(--dsw-alias-markdown-code-segment-selected, transparent); }
.smb-code__line--cmt { color: var(--smb-code-cmt); }
.smb-code__line--out { color: var(--smb-code-out); }
/* 框内解释槽（#116）：::: code 的 caption。贴在代码那一层下方、**在块的框里**——这一条
   要解决的正是「解释只能写在框外」。底色与顶栏同一支 banner token（上下呼应），只靠一条
   border-top 与代码分开；文字用正文那一档（--smb-fs-body / --smb-lh-body）而不是图注那档小字：
   它是一句成句的解释，与正文同字号才读得下去（「一屏里成句的文字只有一种字号」那条读数也管它）。
   颜色取次级文字档（--smb-text-2）而不是主文字档：它是解释、不是正文主体，与图注同属「次级」
   那一端；实测亮 5.55:1 / 暗 9.25:1，两套主题都过 AA（reading_routes 的取样点守着）。
   选择器带一层 .smb-code：.smb-doc p 给了 12px 的上下外边距，直接写 .smb-code__caption
   压不过它（同 .smb-code pre code 那一处的理由），框底会多出一条缝。 */
.smb-code > .smb-code__caption {
  margin: 0; padding: 8px 14px; border-top: 1px solid var(--smb-line);
  background: var(--dsw-alias-markdown-code-block-banner, var(--smb-raise));
  color: var(--smb-text-2); font-size: var(--smb-fs-body); line-height: var(--smb-lh-body);
}
/* 宽表格：横向滚动留在这一层（.smb-table-wrap），不往外撑（#89 条目 15）。
   表头是 white-space: nowrap，所以「表比列宽」是常态；overflow-x: auto 让它在自己
   这一层里滚，正文列与整页都不动。单元格内部的长 token 由 .smb-doc 的 overflow-wrap 接住。 */
.smb-table-wrap { margin: 14px 0; overflow-x: auto; border: 1px solid var(--smb-line); border-radius: 10px; }
.smb-table { width: 100%; border-collapse: collapse; font-size: var(--smb-fs-body); }
.smb-table th, .smb-table td { padding: 7px 11px; text-align: left; border-bottom: 1px solid var(--smb-line); vertical-align: top; }
.smb-table th { background: var(--smb-fill); color: var(--smb-text-2); font-weight: 550; white-space: nowrap; }
.smb-table tr:last-child td { border-bottom: 0; }
.smb-figure { margin: 18px 0; }
.smb-figure__frame { padding: 14px; border: 1px solid var(--smb-line); border-radius: 10px; background: var(--smb-panel); color: var(--smb-text-2); }
/* 配图两条路（#89 条目 5、6）：矢量图随列宽流动；位图受列宽约束——
   max-width: 100% 是「大图缩到列宽」，height: auto 保住比例，所以既不溢出也不裁掉。
   原来只有矢量图那条规则，位图一点约束都没有：实测窄档下横着溢出 99px（#86 的读数）。 */
.smb-figure svg { display: block; width: 100%; height: auto; }
.smb-figure__frame img { display: block; max-width: 100%; height: auto; }
/* 暗色主题下的白底配图：一张纯白底的示意图在深色正文里就是一块强光。
   压到 85% 亮度（#fff → #d9d9d9）够把光收住，又不至于把线描图的细线压糊；
   只压亮度不动对比与色相，图上的颜色关系还是原来的。
   判据是宿主的 body[data-ds-dark-theme]（宿主切亮暗就是挂这个属性，不是 prefers-color-scheme，
   所以这里不能写成媒体查询——系统偏好与宿主主题是两件事）。
   矢量图一起压：内容里的 SVG 同样是白底画出来的。 */
body[data-ds-dark-theme] .smb-figure__frame img,
body[data-ds-dark-theme] .smb-figure__frame > svg { filter: brightness(.85); }
.smb-figure figcaption { margin-top: 6px; text-align: center; font-size: 11.5px; color: var(--smb-text-4); }
.smb-note {
  display: flex; gap: 10px; margin: 14px 0; padding: 10px 14px; border-radius: 10px;
  border: 1px solid var(--smb-line); background: var(--smb-fill); font-size: var(--smb-fs-body);
}
.smb-note--warn { border-color: color-mix(in srgb, var(--smb-learning) 40%, transparent); background: color-mix(in srgb, var(--smb-learning) 10%, transparent); }
.smb-note--brand { border-color: color-mix(in srgb, var(--smb-brand) 35%, transparent); }
/* 作答完成度提示：题都答完了，但进度要学生自己跟总控说一声。
   用 --smb-info（与「档位」的绿/黄分开），虚线边框表示这是**派生读数**、不是状态。 */
.smb-note--info { border-style: dashed; border-color: color-mix(in srgb, var(--smb-info) 45%, transparent); background: color-mix(in srgb, var(--smb-info) 8%, transparent); }
.smb-note b { display: block; }
/* 渲染边界的兜底卡片（#174 ②）：一颗「重试」。不用 smb-opt 那个类——它是选项的钩子，
   套件按它数选项，混进来会把「这题几个选项」数错。 */
.smb-boundary { flex-direction: column; align-items: flex-start; }
.smb-boundary__why { font: 500 11.5px/1.5 var(--smb-font-mono, ui-monospace, monospace); color: var(--smb-text-4); word-break: break-word; }
.smb-boundary__retry {
  margin-top: 8px; padding: 4px 12px; border-radius: 7px; cursor: pointer;
  border: 1px solid var(--smb-line-strong); background: var(--smb-panel); color: var(--smb-text-2); font-size: 12px;
}
.smb-boundary__retry:hover { border-color: var(--smb-brand); color: var(--smb-brand); }
/* 「相关课件」指向本科目另一课的那一条（#202）：看着像链接，点的是站内那一课。
   它是个 <button>（没有可打开的地址，也就没有 href），所以链接的观感要自己补。 */
.smb-related__link {
  border: 0; background: transparent; color: var(--smb-brand); font: inherit;
  padding: 0; cursor: pointer; text-align: left;
  text-decoration: underline; text-underline-offset: 3px;
}
.smb-related__link:hover { text-decoration-thickness: 2px; }
.smb-practice { margin: 18px 0; border: 1px solid var(--smb-line-strong); border-left: 3px solid var(--smb-info); border-radius: 10px; background: var(--smb-panel); overflow: hidden; }
.smb-practice__head { display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-bottom: 1px solid var(--smb-line); font-size: var(--smb-fs-body); font-weight: 600; }
.smb-practice__head span { color: var(--smb-text-4); font-weight: 400; }
.smb-practice__body { padding: 12px 14px; font-size: var(--smb-fs-body); }
.smb-practice__body > *:first-child { margin-top: 0; }

/* 正文里的锚点标记：题目本体在右栏，这里只留一个能点的记号 */
.smb-anchor {
  display: inline-flex; align-items: center; gap: 6px;
  margin: 14px 0; padding: 5px 11px;
  border: 1px dashed var(--smb-line-strong); border-radius: 99px;
  background: transparent; color: var(--smb-text-2); font: inherit; font-size: 12px; cursor: pointer;
}
.smb-anchor:hover { border-style: solid; background: var(--smb-hover); color: var(--smb-text); }
.smb-anchor[aria-current="true"] { border-style: solid; border-color: var(--smb-brand); color: var(--smb-text); }
.smb-anchor__n {
  display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%;
  background: var(--smb-brand); color: var(--dsw-alias-label-primary-inverted, #fff);
  font-size: 10px; font-weight: 700;
}
.smb-anchor--bad { border-color: color-mix(in srgb, var(--smb-learning) 55%, transparent); color: var(--smb-text-learning); }

.smb-navfoot { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 36px; padding-top: 14px; border-top: 1px solid var(--smb-line); }

/* ── 路线图 ─────────────────────────────────────────────────────────────── */
.smb-map { position: relative; padding: 18px 22px; }
.smb-map__legend { display: flex; align-items: center; gap: 14px; margin-bottom: 14px; font-size: 12px; color: var(--smb-text-3); }
.smb-map__legend span { display: flex; align-items: center; gap: 5px; }
.smb-map__cols { position: relative; display: flex; flex-direction: column; gap: 26px; }
.smb-map__level { display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: 12px; }
.smb-map__levelname { padding-top: 12px; font-size: 11px; color: var(--smb-text-4); }
.smb-map__cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 12px; }
.smb-card {
  display: flex; flex-direction: column; gap: 6px;
  padding: 12px 14px; border: 1px solid var(--smb-line); border-radius: 12px;
  background: var(--smb-panel); color: inherit; font: inherit; text-align: left; cursor: pointer;
  transition: border-color var(--smb-motion), transform var(--smb-motion), box-shadow var(--smb-motion);
}
.smb-card:hover { border-color: var(--smb-line-strong); box-shadow: 0 6px 18px -10px rgba(0,0,0,.35); }
.smb-card--实验 { border-left: 3px solid var(--smb-info); }
.smb-card--实操 { border-left: 3px solid color-mix(in srgb, var(--smb-brand) 60%, transparent); }
.smb-card__top { display: flex; align-items: center; gap: 7px; }
.smb-card__top .smb-spacer { flex: 1; }
.smb-card__title { font-size: var(--smb-fs-lead); font-weight: 600; line-height: var(--smb-lh-lead); }
.smb-card__goal { color: var(--smb-text-2); font-size: 12px; }
.smb-card__foot { display: flex; align-items: center; gap: 8px; margin-top: auto; padding-top: 6px; font-size: 11px; color: var(--smb-text-4); }

.smb-chip {
  display: inline-flex; align-items: center; gap: 4px; padding: 1px 7px;
  border: 1px solid var(--smb-line-strong); border-radius: 99px;
  background: var(--smb-fill);
  color: var(--smb-text-2); font-size: 11px; white-space: nowrap;
}
.smb-chip--已学完 { color: var(--smb-text-done); border-color: color-mix(in srgb, var(--smb-done) 40%, transparent); }
.smb-chip--学习中 { color: var(--smb-text-learning); border-color: color-mix(in srgb, var(--smb-learning) 40%, transparent); }
.smb-chip--未开始 { color: var(--smb-text-4); }
.smb-chip--kind { border-style: dashed; }
.smb-chip--warn { color: var(--smb-text-learning); border-color: color-mix(in srgb, var(--smb-learning) 45%, transparent); }
.smb-chip--info { color: var(--smb-text-info); border-color: color-mix(in srgb, var(--smb-info) 45%, transparent); }
/* 「题已答完」：题都答过一遍而已，不是进度；虚线边框与 --info 色把它和档位 chip 分开 */
.smb-chip--done { color: var(--smb-text-info); border-style: dashed; border-color: color-mix(in srgb, var(--smb-info) 45%, transparent); }

/* ── 右栏检查器 ─────────────────────────────────────────────────────────── */
.smb-right { display: flex; flex-direction: column; min-width: 0; min-height: 0; border-left: 1px solid var(--smb-line); background: var(--smb-panel); }
/* 检查器的根（#93）：右栏有两种形态——并排的一栏（.smb-right）与盖在正文上的抽屉
   （.smb-drawer__body 是一条**弹性行**）。检查器交出一个根节点，两种形态才不会把它拆开：
   抽屉那条弹性行会把两个兄弟节点并排放，于是 tab 条被摊成左边一竖列、内容挤到右半幅
   （选中态再对，学生也看不到设计的样子——紧档截图里量到 tab 条 184×795、内容从右半幅开始）。
   根自己是一条纵向弹性列：tab 条在上、内容在下，两种形态下长得一样。 */
.smb-inspector { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
.smb-right__tabs { display: flex; gap: 2px; padding: 8px 10px 0; border-bottom: 1px solid var(--smb-line); }
/* 右栏 tab 只有这一套画法：未选中是灰字、选中是品牌色下划线（这是设计上「检查器」与
   「左侧导航」的区别所在）。原来这里还有一套胶囊画法（.smb-tabs / .smb-tab，
   padding + border-radius: 99px + 选中换底色）——它是左栏那套，右栏 tab 曾经借来用，
   于是下面这条下划线规则零引用（#86 的「现状与差距」点名过）。#93 条目 19 把标记改成
   这一套之后，胶囊那两条规则在全仓零引用，一并删掉：写了样式没接线正是这张票在治的病。 */
.smb-rtab {
  padding: 5px 11px; border: 0; border-bottom: 2px solid transparent; border-radius: 6px 6px 0 0;
  background: transparent; color: var(--smb-text-3); font: inherit; font-size: var(--smb-fs-body); cursor: pointer;
}
.smb-rtab:hover { background: var(--smb-hover); color: var(--smb-text); }
.smb-rtab[aria-selected="true"] { color: var(--smb-text); border-bottom-color: var(--smb-brand); font-weight: 600; }
/* 右栏正文区（#93 条目 22）：**只出纵向滚动条**。
   overflow-y 一旦不是 visible，横向按规范会自己算成 auto——于是题干或选项里一个不含空格的
   长 token 就能筛出一根横向滚动条（原来就是这个坏法）。所以横向显式写 hidden，
   并且让长 token 在栏内折行：overflow-wrap 用 anywhere 而不是 break-word——
   anywhere 参与 min-content 计算，弹性行与网格轨道才肯跟着收缩（break-word 不参与，
   文字照样把行顶宽、再被组卡片的 overflow: hidden 裁掉，那比滚动条更糟：字直接没了）。
   两条要一起：只 hidden 会把文字裁掉，只折行则挡不住别的宽内容（长代码键、外部贴进来的宽表）。 */
.smb-right__body { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; overflow-wrap: anywhere; padding: 12px; }
/* 问答 tab 下右栏正文只有提问面板这一块，整列撑满：把受限高度继续交下去，
   宿主内嵌会话的滚动容器才能拿到可滚距离、输入框贴底，下方也不再留白。
   :has 限定只在提问面板挂载时生效，「题目」与「笔记」tab 不受影响（#324）。 */
.smb-right__body:has(> .smb-askbody) { display: flex; flex-direction: column; overflow: hidden; }

.smb-qhead { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; font-size: 11px; color: var(--smb-text-4); }
.smb-anchoritem { border: 1px solid var(--smb-line); border-radius: 10px; margin-bottom: 8px; overflow: hidden; }
/* 这一族（.smb-anchoritem*）是右栏那张锚点卡改名之前的类名，整块都没有引用；
   .smb-anchoritem__text 还被 scripts/tests/test_client_typography.mjs 的正文取样表
   点名，所以整块留着（删它要连着改那份表）。原来挂在它上面的两条「当前」态规则
   已经挪到实际渲染的 .smb-agroup 上，见下面「右栏『题目』tab」那一段（#93 条目 18）。 */
.smb-anchoritem__head {
  display: flex; align-items: center; gap: 7px; width: 100%;
  padding: 8px 11px; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.smb-anchoritem__head:hover { background: var(--smb-hover); }
.smb-anchoritem__n {
  display: grid; place-items: center; width: 17px; height: 17px; border-radius: 50%; flex: none;
  background: var(--smb-raise); border: 1px solid var(--smb-line-strong);
  font-size: 10px; color: var(--smb-text-2);
}
.smb-anchoritem__text { flex: 1; min-width: 0; font-size: var(--smb-fs-body); }
.smb-anchoritem__body { padding: 0 11px 11px; }

.smb-q { padding: 10px 0; border-top: 1px solid var(--smb-line); }
.smb-q:first-child { border-top: 0; }
/* 题干那一行是弹性行。默认的 align-items: stretch 会把题型徽标拉成与整段题干一样高的
   一根竖条（#86 实测约 150px；#93 的右栏夹具上量到 45–88px，题面越长越夸张）——
   徽标是**贴字**的标签，所以这一行按 flex-start 对齐（"Q1" 那个角标自己有 padding-top，
   与题干首行照样对得齐）。#93 条目 17。 */
.smb-q__ask { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 8px; }
.smb-q__no { flex: none; font-family: var(--smb-mono); font-size: 11px; color: var(--smb-text-4); padding-top: 2px; }
.smb-q__text p { margin: 0 0 2px; white-space: pre-line; }
.smb-q__opts { display: grid; gap: 5px; }
.smb-opt {
  display: flex; gap: 8px; width: 100%; padding: 7px 10px;
  border: 1px solid var(--smb-line); border-radius: 8px; background: var(--smb-raise);
  color: inherit; font: inherit; font-size: var(--smb-fs-body); text-align: left; cursor: pointer;
  transition: border-color var(--smb-motion), background var(--smb-motion);
}
.smb-opt:hover { border-color: var(--smb-line-strong); }
.smb-opt__l { flex: none; font-family: var(--smb-mono); font-size: 11px; color: var(--smb-text-4); padding-top: 2px; }
.smb-opt[data-state="right"] { border-color: var(--smb-done); background: color-mix(in srgb, var(--smb-done) 12%, transparent); }
.smb-opt[data-state="wrong"] { border-color: var(--smb-error); background: color-mix(in srgb, var(--smb-error) 12%, transparent); }
.smb-opt[data-state="answer"] { border-color: color-mix(in srgb, var(--smb-done) 55%, transparent); }
.smb-why { margin-top: 8px; padding: 8px 11px; border-radius: 8px; font-size: var(--smb-fs-body); background: var(--smb-fill); border: 1px solid var(--smb-line); }
.smb-why[data-right="false"] { border-color: color-mix(in srgb, var(--smb-error) 45%, transparent); }
.smb-why b { display: block; }
.smb-why p { margin: 3px 0 0; white-space: pre-line; color: var(--smb-text-2); }
.smb-why .smb-meta { margin-top: 4px; color: var(--smb-text-4); font-size: 11px; }
.smb-review { margin-left: 6px; color: var(--smb-text-learning); font-size: 11px; }
/* 一道题自己的落盘提示（写不进去 / 别处刚改过）：贴在题面下面，不抢整页的注意力。
   底色引 --smb-fill 而不是 --dsw-alias-fill-tertiary：后者宿主根本没定义（见 token 块注释） */
.smb-q__note { margin: 6px 0 0; padding: 6px 9px; border-radius: 8px; font-size: 11.5px; color: var(--smb-text-2); background: color-mix(in srgb, var(--smb-learning) 10%, transparent); border: 1px solid color-mix(in srgb, var(--smb-learning) 40%, transparent); }
.smb-q__note[data-tone="info"] { color: var(--smb-text-4); background: var(--smb-fill); border-color: var(--smb-line); }
.smb-ta {
  width: 100%; padding: 8px 10px; border: 1px solid var(--smb-line-strong); border-radius: 8px;
  background: var(--smb-raise); color: var(--smb-text); font: inherit; font-size: var(--smb-fs-body); resize: vertical;
}
.smb-btn {
  display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px;
  border: 1px solid var(--smb-line-strong); border-radius: 7px; background: var(--smb-fill);
  color: var(--smb-text); font: inherit; font-size: 12px; cursor: pointer;
}
.smb-btn:hover { background: var(--smb-hover); }
.smb-btn[disabled] { opacity: .5; cursor: not-allowed; }
.smb-btn--primary { background: var(--smb-brand); border-color: transparent; color: var(--dsw-alias-label-primary-inverted, #fff); font-weight: 550; }
.smb-btnrow { display: flex; align-items: center; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
.smb-ref { margin-top: 8px; padding: 9px 11px; border-radius: 8px; background: var(--smb-fill); font-size: 12px; }
.smb-ref h4 { margin: 0 0 4px; font-size: 11px; color: var(--smb-text-4); letter-spacing: .04em; }
.smb-ref p { margin: 0 0 4px; white-space: pre-line; color: var(--smb-text-2); }
/* 代跑事实块（#77）：命令、结局、退出码、两条流。**只陈述事实**，没有一点判决措辞——
   判定不在这一层（规格 §7.3），所以这里也就没有「通过/不通过」的样式位。 */
.smb-lab { margin-top: 8px; padding: 9px 11px; border-radius: 8px; background: var(--smb-fill); border: 1px solid var(--smb-line); font-size: 12px; }
.smb-lab__cmd { display: block; margin: 0 0 4px; font-family: var(--smb-mono); font-size: 11.5px; color: var(--smb-text); word-break: break-all; }
.smb-lab__fact { margin: 0 0 6px; color: var(--smb-text-2); font-size: 11.5px; }
.smb-lab__stream { margin: 0 0 6px; }
.smb-lab__stream h5 { margin: 0 0 3px; font-size: 11px; color: var(--smb-text-4); letter-spacing: .04em; font-weight: 550; }
.smb-lab__stream pre {
  margin: 0; padding: 6px 8px; max-height: 220px; overflow: auto; border-radius: 6px;
  background: var(--dsw-alias-markdown-inline-code, rgba(0,0,0,.06)); color: var(--smb-text-2);
  font-family: var(--smb-mono); font-size: 11.5px; white-space: pre-wrap; word-break: break-word;
}
.smb-lab__hint { margin: 6px 0 0; color: var(--smb-text-4); font-size: 11px; }
.smb-meta { color: var(--smb-text-4); font-size: 11px; }
.smb-empty { padding: 26px 12px; text-align: center; color: var(--smb-text-4); font-size: var(--smb-fs-body); }
.smb-notes h4 { margin: 12px 0 4px; font-size: 11px; color: var(--smb-text-4); letter-spacing: .04em; }
.smb-notes h4:first-child { margin-top: 0; }
.smb-notes ul { margin: 0; padding-left: 1.2em; color: var(--smb-text-2); }
.smb-notes p { margin: 0 0 6px; color: var(--smb-text-2); }
/* 引用块：**正文里的 blockquote** 用它（正文那一支的 blockquote 走 .smb-quote）。
   面板那颗引用 chip 有自己的 .smb-askquote（#106，挂在宿主输入框上方），不复用这里。 */
.smb-quote { margin: 0 0 8px; padding: 7px 10px; border-left: 2px solid var(--smb-brand); background: var(--smb-fill); color: var(--smb-text-2); font-size: var(--smb-fs-body); max-height: 90px; overflow-y: auto; }
.smb-quote > div:first-child { white-space: pre-wrap; }
.smb-input {
  width: 100%; padding: 7px 10px; border: 1px solid var(--smb-line-strong); border-radius: 8px;
  background: var(--smb-raise); color: var(--smb-text); font: inherit; font-size: var(--smb-fs-body);
}

/* ── 搜索面板 ───────────────────────────────────────────────────────────── */
.smb-palette { position: fixed; inset: 0; z-index: 60; display: flex; justify-content: center; padding-top: 12vh; background: color-mix(in srgb, var(--smb-bg) 55%, transparent); backdrop-filter: blur(3px); }
.smb-palette__box {
  width: min(680px, 92vw); max-height: 70vh; display: flex; flex-direction: column;
  border: 1px solid var(--smb-line-strong); border-radius: 14px; overflow: hidden;
  background: var(--smb-panel); box-shadow: 0 24px 60px -20px rgba(0,0,0,.5);
}
.smb-palette__input { display: flex; align-items: center; gap: 9px; padding: 12px 14px; border-bottom: 1px solid var(--smb-line); }
.smb-palette__input input { flex: 1; border: 0; background: transparent; color: var(--smb-text); font: inherit; font-size: var(--smb-fs-lead); line-height: var(--smb-lh-lead); outline: none; }
.smb-palette__list { flex: 1; min-height: 0; overflow-y: auto; padding: 6px; }
/* 搜索的一条结果：**类别 + 正文 + 出处**三段。出处那段（.smb-hit__where）是
   「这条属于哪门科目、哪个节点、哪一块」，所以它排在第二行、科目与节点在前——
   被省略号吃掉时先丢的应该是「目标 / 选项 / 别名」这类补充，而不是「它在哪」。
   正文长什么样都得兜住：overflow-wrap: anywhere 让无断点的长 URL / 长标识符在
   自己那一格里折断，而不是把结果行顶出横向滚动条（.smb-palette__list 的
   overflow-y: auto 会把横向算成 auto，行一溢出面板里就真出滚动条）。
   注意：这一段在模板字符串里，注释里别出现反引号与美元花括号。 */
.smb-hit { display: flex; align-items: baseline; gap: 10px; width: 100%; padding: 7px 10px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.smb-hit:hover { background: var(--smb-hover); }
.smb-hit__kind { flex: none; width: 66px; color: var(--smb-text-4); font-size: 11px; }
.smb-hit__body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.smb-hit__text { font-size: var(--smb-fs-body); overflow-wrap: anywhere; }
.smb-hit__where { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--smb-text-4); font-size: 11px; }

/* 窄档（<900px）的响应式规则**放在文件的最后**（见文件末尾那一块）。
   原来这一块写在各条基础规则**之前**，同特异度下后写的基础规则赢，于是
   .smb-wrap 的内边距、.smb-crumb 的宽度上限、.smb-continue__bar 的换行
   全是**死声明**——实测两档一模一样（#86 的读数、#89 条目 13 顺手理顺序）。
   一条规则写在它要覆盖的东西之前，就是不生效；位置本身就是语义，别再挪回来。 */

/* ═══ 壳：主页与科目主页单栏，课件阅读页三栏 ═══════════════════════════════
   目标态规格 §4.1。前两级是「一条竖列 + 唯一的滚动区」；第三级才并排，且左右
   两栏**默认收起**——收起时各留一条窄轨（宽就是 token 块里的 --smb-rail），点一下滑出来，
   读正文时不多占一个像素。收起用「不渲染」而不是「宽度 0」：省得隐藏内容还在 DOM 里被读屏念。 */

.smb-scroll { flex: 1; min-height: 0; overflow-y: auto; }
.smb-wrap { max-width: 960px; margin: 0 auto; padding: 22px 26px 90px; }
.smb-wrap--doc { max-width: 820px; }

.smb-lesson { display: flex; flex: 1; min-height: 0; min-width: 0; position: relative; }

.smb-railbar {
  flex: none; width: var(--smb-rail); display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 10px 0; border-right: 1px solid var(--smb-line); background: var(--smb-panel);
}
.smb-railbar--right { border-right: 0; border-left: 1px solid var(--smb-line); }
.smb-rail {
  display: flex; flex-direction: column; align-items: center; gap: 6px;
  width: 26px; padding: 8px 0; border: 1px solid transparent; border-radius: 8px;
  background: transparent; color: var(--smb-text-3); font: inherit; font-size: 11.5px; cursor: pointer;
}
.smb-rail:hover { background: var(--smb-hover); color: var(--smb-text); }
.smb-rail[aria-expanded="true"] { background: var(--smb-raise); border-color: var(--smb-line-strong); color: var(--smb-text); }
.smb-rail__ico { font-size: var(--smb-fs-body); line-height: 1; }
.smb-rail__label { writing-mode: vertical-rl; letter-spacing: .18em; }
.smb-rail__count {
  display: grid; place-items: center; min-width: 16px; height: 16px; padding: 0 3px;
  border-radius: 99px; background: var(--smb-fill);
  font-size: 10px; color: var(--smb-text-3);
}

/* 栏宽拖拽把手：一条 7px 的透明热区，里面一根 1px 的线（规格 §4.4）。
   落点由组件算好写进内联样式（窄轨 + 这一栏的宽），正好压在栏的内侧边缘上；
   「热区比那根线宽出来的半格」在这里回退，别让脚本再算一遍 38 + width − 3。 */
.smb-panehandle { position: absolute; top: 0; bottom: 0; width: 7px; z-index: 9; cursor: col-resize; }
.smb-panehandle[data-side="left"] { transform: translateX(-3px); }
.smb-panehandle[data-side="right"] { transform: translateX(3px); }
.smb-panehandle > i {
  position: absolute; top: 0; bottom: 0; left: 3px; width: 1px;
  background: var(--smb-line); transition: background var(--smb-motion);
}
.smb-panehandle:hover > i, .smb-panehandle:focus-visible > i, .smb-panehandle[data-dragging="1"] > i {
  left: 2px; width: 3px; background: var(--smb-brand); border-radius: 2px;
}
.smb-panehandle:focus-visible { outline: none; }

/* ── 画布装不下并排时的降级：栏盖在正文上（#88） ─────────────────────────
   为什么不是归零：选项只在右栏渲染，静默归零 = 学生按了「题目」没反应、题也做不了
   （父 spec #84 的现状与差距三、用户故事 20）。抽屉本身就是那条出路——点得到、做得成题；
   顶上那条说明回答「它为什么盖在正文上」。窄轨留出来，收起与切换还在老地方。 */
.smb-drawer {
  position: absolute; top: 0; bottom: 0; z-index: 8; display: flex; flex-direction: column;
  min-width: 0; background: var(--smb-panel);
  box-shadow: 0 0 0 1px var(--smb-line), 0 10px 30px rgba(0, 0, 0, .18);
  animation: smb-fade var(--smb-motion) ease-out;
}
.smb-drawer--left { left: var(--smb-rail); }
.smb-drawer--right { right: var(--smb-rail); }
.smb-drawer__note {
  display: flex; align-items: center; gap: 8px; padding: 8px 12px; flex: none;
  border-bottom: 1px solid var(--smb-line); background: var(--smb-raise);
  font-size: 12px; color: var(--smb-text-2);
}
.smb-drawer__note b { flex: none; color: var(--smb-text); font-weight: 600; }
.smb-drawer__note .smb-btn { margin-left: auto; flex: none; }
.smb-drawer__body { display: flex; flex: 1; min-width: 0; min-height: 0; }
.smb-drawer__body > * { flex: 1; min-width: 0; min-height: 0; }

@keyframes smb-slide-left { from { transform: translateX(-14px); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes smb-slide-right { from { transform: translateX(14px); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes smb-fade { from { opacity: 0; } to { opacity: 1; } }

/* 宽度由组件按画布算好写进内联样式；这里只管弹性与入场动效 */
.smb-lesson > .smb-left { flex: none; min-width: 0; animation: smb-slide-left var(--smb-motion) ease-out; }
.smb-lesson > .smb-right { flex: none; min-width: 0; animation: smb-slide-right var(--smb-motion) ease-out; }
.smb-lesson > .smb-center { position: relative; flex: 1; min-width: 0; animation: smb-fade var(--smb-motion) ease-out; }

/* ── 中间栏：正文 ───────────────────────────────────────────────────────── */

/* 滚动区的 scroll-behavior 归这一个类管（.smb-center__body 那条基础规则在上面的
   「中栏」一节里）。小节目录条原来在这里 sticky 着，现在并进顶部那一条，见 .smb-center__head。 */

.smb-topbar {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-areas: "brand crumbs tools";
  grid-auto-rows: minmax(var(--smb-topbar-row), auto);
  align-items: center;
  column-gap: 10px;
  row-gap: 6px;
  flex: none;
  padding: 9px 16px; border-bottom: 1px solid var(--smb-line);
  background: var(--smb-panel);
}
.smb-topbar > .smb-brand { grid-area: brand; justify-self: start; min-width: 0; max-width: 100%; }
.smb-topbar > .smb-crumbs { grid-area: crumbs; min-width: 0; overflow: hidden; }
.smb-topbar__tools {
  grid-area: tools; justify-self: end;
  display: flex; align-items: center; gap: 8px; flex-wrap: nowrap; min-width: 0; max-width: 100%;
}
.smb-brand { display: flex; align-items: center; gap: 8px; border: 0; background: transparent; color: inherit; font: inherit; font-size: var(--smb-fs-brand); line-height: var(--smb-lh-brand); cursor: pointer; padding: 2px 4px; border-radius: 8px; }
.smb-brand:hover { background: var(--smb-hover); }
.smb-brand__name { font-weight: 650; letter-spacing: -.01em; white-space: nowrap; min-width: 0; }
/* 非当前那一面的名字往后退一档：两个名字并排时，先读到的永远是现在这一面。 */
.smb-brand__name--other { color: var(--smb-text-2); font-weight: 500; overflow: hidden; text-overflow: ellipsis; }
/* 两枚箭头对着指：表示「点一下，两边互换」。 */
.smb-brand__swap { flex: none; color: var(--smb-text-3); }
/* 笔记标自带绿色圆角底（PanelIcon 里画），这里把「学」字那枚蓝底让掉。 */
.smb-brand__mark--notes { background: transparent; color: inherit; }
.smb-brand__mark--notes svg { display: block; }
.smb-crumbs { display: flex; align-items: center; gap: 4px; min-width: 0; overflow: hidden; }
.smb-crumbs__sep { flex: none; color: var(--smb-text-4); }
/* 面包屑的宽度上限按**全角字**算（#89 条目 13）：1em 就是一个中文字宽，
   18em 就是「最多留 18 个字」。原来写的是 22ch——ch 是数字 0 的宽度，
   在中文标题上只有约一半（22ch ≈ 11 个字），于是长标题被砍到看不出是哪一课。
   窄档在文件末尾的媒体块里收窄到 12em。
   display/align-items/gap 是从中栏那份旧副本并过来的（同特异度下这份赢，
   那三个属性原先只有旧副本提供）——#98 收成这一处，行为不变。 */
.smb-crumb {
  display: flex; align-items: center; gap: 6px; flex: 0 1 auto; min-width: 0;
  border: 0; background: transparent; color: var(--smb-text-3); font: inherit; font-size: var(--smb-fs-body);
  padding: 3px 7px; border-radius: 7px; cursor: pointer; max-width: 18em;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.smb-crumb:hover { background: var(--smb-hover); color: var(--smb-text); }
.smb-crumb[aria-current="page"] { color: var(--smb-text); font-weight: 600; }
.smb-crumb--current { color: var(--smb-text-2); cursor: default; }

/* ── 通用块与卡片 ───────────────────────────────────────────────────────── */

.smb-block { margin: 0 0 30px; }
.smb-block__title { display: flex; align-items: center; gap: 8px; margin: 0 0 10px; font-size: var(--smb-fs-lead); letter-spacing: -.01em; line-height: var(--smb-lh-lead); }
.smb-block__hint { margin: -4px 0 10px; color: var(--smb-text-4); font-size: var(--smb-fs-body); line-height: var(--smb-lh-body); }

.smb-hero { margin: 4px 0 26px; }
.smb-hero__eyebrow { margin: 0 0 4px; font-size: 11.5px; letter-spacing: .05em; color: var(--smb-text-4); }
.smb-hero__title { margin: 0; font-size: var(--smb-fs-h1); letter-spacing: -.02em; line-height: var(--smb-lh-h1); }
.smb-hero__sub { margin: 6px 0 0; max-width: 62ch; color: var(--smb-text-3); font-size: var(--smb-fs-body); }

.smb-progressbar { height: 5px; border-radius: 99px; background: var(--smb-fill); overflow: hidden; }
.smb-progressbar > i { display: block; height: 100%; border-radius: inherit; background: var(--smb-brand); transition: width var(--smb-motion); }
.smb-prose { font-size: var(--smb-fs-body); }
.smb-vh {
  position: absolute; width: 1px; height: 1px; overflow: hidden;
  clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap;
}
.smb-btn--ghost { background: transparent; border-color: transparent; color: var(--smb-text-3); }
.smb-btn--ghost:hover { background: var(--smb-hover); color: var(--smb-text); }

/* ── 第一级：主页工作台 ─────────────────────────────────────────────────── */

.smb-continue {
  display: flex; flex-direction: column; gap: 6px;
  padding: 14px 16px; border: 1px solid var(--smb-line); border-radius: 12px;
  background: var(--smb-panel); color: inherit; font: inherit; text-align: left; cursor: pointer;
  transition: border-color var(--smb-motion), box-shadow var(--smb-motion);
}
.smb-continue:hover { border-color: var(--smb-line-strong); box-shadow: 0 6px 18px -12px rgba(0,0,0,.4); }
.smb-continue__top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.smb-continue__subject { font-size: 11.5px; color: var(--smb-text-4); letter-spacing: .04em; }
.smb-continue__title { display: flex; align-items: baseline; gap: 8px; font-size: var(--smb-fs-lead); line-height: var(--smb-lh-lead); font-weight: 600; }
.smb-continue__goal { color: var(--smb-text-2); font-size: var(--smb-fs-body); }
.smb-continue__note { color: var(--smb-text-4); font-size: 11.5px; padding-left: 8px; border-left: 2px solid var(--smb-line-strong); }
.smb-continue__go { margin-top: auto; padding-top: 6px; font-size: 11.5px; color: var(--smb-brand); }
/* 主卡：只有一张，占满一行，比科目行更厚一点 */
.smb-continue--hero { width: 100%; gap: 8px; padding: 16px 18px; }
.smb-continue--hero .smb-continue__title { font-size: var(--smb-fs-hero); line-height: var(--smb-lh-hero); }
.smb-continue__bar { display: flex; align-items: center; gap: 10px; margin-top: 6px; padding-top: 10px; border-top: 1px solid var(--smb-line); }
.smb-continue__bar .smb-progressbar { width: 180px; flex: none; }

.smb-courses { display: flex; flex-direction: column; gap: 8px; }
.smb-courses--folded { margin-top: 8px; }
.smb-course {
  display: flex; align-items: center; gap: 14px; width: 100%;
  padding: 12px 16px; border: 1px solid var(--smb-line); border-radius: 12px;
  background: var(--smb-panel); color: inherit; font: inherit; text-align: left; cursor: pointer;
  transition: border-color var(--smb-motion);
}
.smb-course:hover { border-color: var(--smb-line-strong); }
.smb-course__main { flex: 1; min-width: 0; }
.smb-course__name { display: flex; align-items: center; gap: 8px; font-size: var(--smb-fs-lead); line-height: var(--smb-lh-lead); font-weight: 600; }
.smb-course__goal { color: var(--smb-text-4); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.smb-course__side { display: flex; align-items: center; gap: 14px; flex: none; }
.smb-course__bar { display: flex; align-items: center; gap: 8px; width: 190px; }
.smb-course__bar .smb-progressbar { flex: 1; }
.smb-course__stats { display: flex; gap: 10px; font-size: 11.5px; color: var(--smb-text-3); }
.smb-course__stats span { display: flex; align-items: center; gap: 5px; white-space: nowrap; }
.smb-course__go { color: var(--smb-text-4); }
.smb-donefold { margin-top: 12px; border-top: 1px solid var(--smb-line); padding-top: 4px; }
.smb-donefold .smb-fold__head { color: var(--smb-text-3); }

/* ── 第二级：科目主页 ───────────────────────────────────────────────────── */

.smb-subhead { margin: 4px 0 22px; }
.smb-subhead__title { display: inline-block; margin: 8px 8px 6px 0; font-size: var(--smb-fs-h1); letter-spacing: -.02em; line-height: var(--smb-lh-h1); }
.smb-subhead__goal { margin: 4px 0 14px; max-width: 68ch; color: var(--smb-text-2); font-size: var(--smb-fs-body); line-height: var(--smb-lh-body); }
.smb-subhead__stats { display: flex; flex-direction: column; gap: 8px; max-width: 520px; }
.smb-subhead__counts { display: flex; flex-wrap: wrap; gap: 8px; }

.smb-reflist { margin: 10px 0 0; padding: 0; list-style: none; }
.smb-refitem {
  display: flex; align-items: center; gap: 10px;
  padding: 8px 2px; border-bottom: 1px solid var(--smb-line); font-size: var(--smb-fs-body);
}
.smb-refitem:last-child { border-bottom: 0; }
.smb-refitem__open { border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; padding: 2px 0; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.smb-refitem__open:not([disabled]):hover { color: var(--smb-brand); text-decoration: underline; text-underline-offset: 3px; }
.smb-refitem__open[disabled] { cursor: default; color: var(--smb-text-2); }

.smb-addform { display: flex; flex-direction: column; gap: 8px; margin: 12px 0; padding: 14px; border: 1px solid var(--smb-line-strong); border-radius: 12px; background: var(--smb-raise); }
.smb-reader { margin-top: 12px; border: 1px solid var(--smb-line); border-radius: 12px; overflow: hidden; }
.smb-reader__head { display: flex; align-items: center; gap: 8px; padding: 9px 14px; border-bottom: 1px solid var(--smb-line); background: var(--smb-fill); font-size: var(--smb-fs-body); }
.smb-reader__body { margin: 0; padding: 14px; max-height: 46vh; overflow: auto; font-family: var(--smb-mono); font-size: var(--smb-fs-code); line-height: var(--smb-lh-code); white-space: pre-wrap; }

/* ── 第三级：课件阅读页 ─────────────────────────────────────────────────── */

.smb-doc__head { margin: 10px 0 16px; }
.smb-doc__head h1 { margin: 2px 0 8px; font-size: var(--smb-fs-h1); letter-spacing: -.02em; line-height: var(--smb-lh-h1); }
.smb-doc__chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }

.smb-quiz__pair { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 6px; }
.smb-quiz__pair code { font-family: var(--smb-mono); font-size: 11.5px; background: var(--dsw-alias-markdown-inline-code, rgba(0,0,0,.06)); padding: 2px 6px; border-radius: 4px; }
.smb-quiz__keys { margin: 6px 0 0; padding-left: 1.2em; font-size: 11.5px; }
.smb-quiz__keys code { font-family: var(--smb-mono); background: var(--dsw-alias-markdown-inline-code, rgba(0,0,0,.06)); padding: 1px 5px; border-radius: 4px; }
.smb-labfiles { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.smb-labfiles code { font-family: var(--smb-mono); font-size: 11.5px; background: var(--dsw-alias-markdown-inline-code, rgba(0,0,0,.06)); padding: 2px 7px; border-radius: 4px; }

/* ── 正文里的题目标记（题面与判分都在右栏，规格 §7.2）───────────────────── */

.smb-qmark {
  display: flex; align-items: center; gap: 10px; width: 100%;
  margin: 18px 0; padding: 10px 14px;
  border: 1px solid var(--smb-line-strong); border-left: 3px solid var(--smb-brand);
  border-radius: 10px; background: var(--smb-panel); color: inherit; font: inherit;
  text-align: left; cursor: pointer; transition: border-color var(--smb-motion), background var(--smb-motion);
}
.smb-qmark:hover { border-color: var(--smb-brand); background: var(--smb-fill); }
.smb-qmark[data-state="missing"], .smb-qmark[data-state="ambiguous"], .smb-qmark[data-state="stale"] {
  border-left-color: var(--smb-learning);
}
.smb-qmark__badge {
  flex: none; padding: 1px 8px; border-radius: 99px; font-size: 11px;
  border: 1px solid color-mix(in srgb, var(--smb-brand) 40%, transparent); color: var(--smb-brand);
}
/* 组号（#89 条目 16）：正文里的标记与右栏那一组卡片的编号**是同一个数**——
   一眼看得出「这一颗标记属于右栏的第几组」。画法与 .smb-agroup__no 一致（同尺寸的圆圈），
   两处放一起才看得出是一回事。
   类名刻意不叫 smb-qmark__n：那个名字已经是「题数 / 四态」那一段的（套件也在读它）。 */
.smb-qmark__no {
  flex: none; display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%;
  background: var(--smb-raise); border: 1px solid var(--smb-line-strong);
  font-size: 11px; color: var(--smb-text-2);
}
.smb-qmark:hover .smb-qmark__no { border-color: var(--smb-brand); color: var(--smb-brand); }
.smb-qmark__text {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-weight: 550; font-size: var(--smb-fs-body);
}
.smb-qmark__n { flex: none; font-size: 11.5px; color: var(--smb-text-4); }
.smb-qmark__n--warn { color: var(--smb-text-learning); }
.smb-qmark__go { flex: none; color: var(--smb-brand); }

/* ── 右栏「题目」tab ────────────────────────────────────────────────────── */

.smb-qsum { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.smb-qsum .smb-progressbar { flex: 1; }
.smb-qjump { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 8px; }
.smb-qjump__btn {
  width: 24px; height: 24px; border-radius: 7px; border: 1px solid var(--smb-line-strong);
  background: var(--smb-panel); color: var(--smb-text-3); font: inherit; font-size: 11.5px; cursor: pointer;
}
.smb-qjump__btn:hover { border-color: var(--smb-brand); color: var(--smb-brand); }
.smb-agroup {
  margin-bottom: 10px; border: 1px solid var(--smb-line); border-radius: 12px;
  background: var(--smb-panel); overflow: hidden; scroll-margin-top: 8px;
}
.smb-agroup__head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: var(--smb-fill); }
.smb-agroup__title {
  display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1;
  border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.smb-agroup__no {
  flex: none; display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%;
  border: 1px solid var(--smb-line-strong); color: var(--smb-text-3); font-size: 11px;
}
.smb-agroup__text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 550; font-size: var(--smb-fs-body); }
.smb-agroup__fold { flex: none; width: 22px; height: 22px; border: 0; border-radius: 6px; background: transparent; color: var(--smb-text-4); font: inherit; cursor: pointer; }
.smb-agroup__fold:hover { background: var(--smb-hover); color: var(--smb-text); }
.smb-agroup__body { padding: 10px 12px 4px; }
/* 「点正文里的题目标记 → 右栏这一组是当前」（#93 条目 18）。这两条画法本来就写了，
   但挂在 .smb-anchoritem[data-active] 上——那是这张卡改名之前的类名，零引用，
   所以「当前」态从来没有出现过。现在挂在真正渲染的 .smb-agroup 上，属性用 aria-current
   （与本文件里节点、小节、面包屑的「当前」同一套）：语义与样式同一个源，屏幕阅读器也读得到。 */
.smb-agroup[aria-current="true"] { border-color: var(--smb-brand); }
.smb-agroup[aria-current="true"] .smb-agroup__no {
  background: var(--smb-brand); border-color: var(--smb-brand);
  color: var(--dsw-alias-label-primary-inverted, #fff);
}
.smb-right__n {
  margin-left: 5px; padding: 0 5px; border-radius: 99px; font-size: 10.5px;
  background: var(--smb-fill); color: var(--smb-text-3);
}

/* ── 右栏「问答」tab ────────────────────────────────────────────────────── */

.smb-askchip {
  position: absolute; bottom: 16px; left: 50%; transform: translateX(-50%); z-index: 6;
  max-width: calc(100% - 32px);
  padding: 7px 16px; border: 1px solid var(--smb-line-strong); border-radius: 99px;
  background: var(--smb-panel); color: var(--smb-text); font: inherit; font-size: var(--smb-fs-body);
  box-shadow: 0 12px 30px -14px rgba(0,0,0,.5); cursor: pointer;
}
.smb-askchip:hover { background: var(--smb-raise); }

/* 解释中的代码名称有可见的点击线索，字号沿用原来的行内代码。 */
.smb-code-ref { appearance: none; border: 0; padding: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
.smb-code-ref code { text-decoration: underline solid var(--smb-brand); text-decoration-thickness: 1px; text-underline-offset: .2em; }
.smb-code-ref[aria-expanded="true"] code { outline: 1px solid var(--smb-brand); }
.smb-code-match { background: color-mix(in srgb, var(--smb-brand) 22%, var(--smb-panel)); color: var(--smb-text); }
/* 把标记放在行号后的留白，代码横滚时也跟着行号。 */
.smb-code__ln--match { position: relative; }
.smb-code__ln--match::after {
  content: ''; position: absolute; inset-block: 1px; inset-inline-start: calc(100% + 5px);
  inline-size: 3px; border-radius: 2px; background: var(--smb-brand);
}
.smb-code-peek {
  position: fixed; inset: auto; top: 0; left: 0; z-index: 50; margin: 0; padding: 0;
  width: min(36rem, calc(100vw - 16px)); max-height: calc(100vh - 16px); box-sizing: border-box;
  visibility: hidden; overflow: auto; border: 1px solid var(--smb-brand); border-radius: 8px;
  background: var(--smb-panel); color: var(--smb-text); box-shadow: 0 10px 30px rgba(0, 0, 0, .18);
}
.smb-code-peek__head { overflow-wrap: anywhere; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 12px; }
.smb-code-peek pre { margin: 0; padding: 10px 12px; max-height: 18rem; overflow: auto; font: var(--smb-fs-code)/var(--smb-lh-code) var(--smb-mono); }
.smb-code-peek pre code { padding: 0; background: none; font: inherit; }
.smb-code-peek__line { display: block; width: max-content; min-width: 100%; white-space: pre; }
.smb-code-peek__no { display: inline-block; min-width: 3ch; margin-right: 2ch; text-align: right; user-select: none; color: var(--smb-text-4); }
.smb-code-peek__no::before { content: attr(data-no); }
.smb-askbody { font-size: var(--smb-fs-body); flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; }
.smb-ask__head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; flex: 0 0 auto; }
/* 顶部那两个入口与「上一段会话」那张单子（#105）。单子贴在头部下面、正文之上；
   右栏整列撑满后单子设自己的滚动上限且不参与收缩，避免被下方会话区压扁（#324）。 */
.smb-askmenu {
  margin: 0 0 10px; border: 1px solid var(--smb-line); border-radius: 8px; background: var(--smb-raise);
  max-height: min(30vh, 240px); overflow-y: auto; flex: 0 0 auto;
}
.smb-askmenu__item {
  display: flex; align-items: baseline; gap: 8px; width: 100%; padding: 7px 10px;
  border: 0; border-bottom: 1px solid var(--smb-line); background: none;
  color: var(--smb-text); font: inherit; font-size: var(--smb-fs-body); text-align: left; cursor: pointer;
}
.smb-askmenu__item:last-child { border-bottom: 0; }
.smb-askmenu__item:hover { background: var(--smb-fill); }
/* 宿主会话正文那一格：conversation.content 自带 --dsh-* 那一套排版与滚动，这里只给它一块
   可伸缩且受限高度的地方——**别再设正文字号**（两套体系会打架，见 #89 与阅读端呈现 §二）。
   flex-basis 取 0 且 min-height: 0：避免长对话把基准高度撑成内容高，也避免矮视口展开历史
   单子时把会话底部的输入框顶出 overflow:hidden 的右栏边界（#324）。 */
.smb-asksession { flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; }
/* SessionProvider 在部分宿主版本里会再包一层 div，把受限高度继续往下传，否则宿主 .body 仍退化为 auto（#324）。 */
.smb-asksession > * { flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; }
.smb-askbody > .smb-block__hint, .smb-askbody > .smb-note { flex: 0 0 auto; }

/* 输入框上方的引用 chip（#106）：学生划中的那段正文。一行是「原文 + 来源小节」，点开看全文，
   右边一颗「删掉」；删掉之后什么都不划也照常提问。它必须**看得见**：这段文字进消息的唯一
   凭据就是它（宿主没有提交钩子，草稿里没有它，消息就不带它）。 */
.smb-askquotes { flex: 0 1 auto; min-height: 0; max-height: min(32vh, 16rem); overflow: auto; }
.smb-askquote { flex: 0 0 auto; margin: 0 0 10px; padding: 7px 8px 7px 10px; border: 1px solid var(--smb-line-strong); border-left: 2px solid var(--smb-brand); border-radius: 8px; background: var(--smb-fill); color: var(--smb-text-2); font-size: var(--smb-fs-body); }
.smb-askquote__row { display: flex; align-items: center; gap: 8px; }
.smb-askquote__head {
  display: flex; align-items: baseline; gap: 8px; flex: 1 1 auto; min-width: 0;
  padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.smb-askquote__mark { flex: none; padding: 0 6px; border-radius: 99px; background: var(--smb-raise); color: var(--smb-text-4); font-size: 11px; }
.smb-askquote__text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.smb-askquote__drop {
  flex: none; padding: 1px 8px; border: 1px solid var(--smb-line-strong); border-radius: 6px;
  background: var(--smb-panel); color: var(--smb-text-3); font: inherit; font-size: 11px; cursor: pointer;
}
.smb-askquote__drop:hover { background: var(--smb-raise); color: var(--smb-text); }
.smb-askquote__where { margin-top: 3px; }
.smb-askquote__full { margin-top: 6px; max-height: 120px; overflow-y: auto; white-space: pre-wrap; color: var(--smb-text); }

.smb-dot--未开始 { background: var(--smb-todo); }

/* ── 标注（③）：高亮覆盖层 + 行内小标记 + 浮动编辑 + 本页列表 ─────────────
   正文的 DOM 一个字都不动：高亮是 .smb-doc 里的绝对定位覆盖层，矩形来自
   Range.getClientRects()（见 measureAnnotationLayout）。.smb-doc 因此必须是
   覆盖层的坐标锚——滚动、栏宽变化都由矩形跟着正文一起平移。 */
.smb-doc { position: relative; }
.smb-annot { position: absolute; pointer-events: none; z-index: 3; }
.smb-annot-layer { position: absolute; inset: 0; pointer-events: none; }
.smb-annot__hl {
  position: absolute; border-radius: 3px;
  background: color-mix(in srgb, var(--smb-brand) 20%, transparent);
  border-bottom: 2px solid color-mix(in srgb, var(--smb-brand) 55%, transparent);
}
.smb-annot__marker {
  position: absolute; pointer-events: auto; transform: translate(-50%, -60%);
  min-width: 15px; height: 15px; padding: 0 3px; border-radius: 99px; border: 0;
  background: var(--smb-brand); color: var(--dsw-alias-label-primary-inverted);
  font-family: var(--smb-mono); font-size: 10px; line-height: 15px;
  cursor: pointer; box-shadow: 0 1px 3px rgba(0, 0, 0, .18);
}
.smb-annot__pick {
  pointer-events: auto; transform: translate(-50%, 0);
  padding: 4px 10px; border-radius: 99px; border: 0;
  background: var(--smb-brand); color: var(--dsw-alias-label-primary-inverted);
  font: inherit; font-size: 11px; cursor: pointer; white-space: nowrap;
  box-shadow: 0 2px 8px rgba(0, 0, 0, .2);
}
.smb-annot-editor, .smb-annot-popover {
  pointer-events: auto; width: 280px; max-width: 100%; padding: 10px; border-radius: 10px;
  background: var(--smb-panel); border: 1px solid var(--smb-line-strong);
  box-shadow: 0 10px 30px rgba(0, 0, 0, .18);
  color: var(--smb-text); font-size: var(--smb-fs-body); line-height: var(--smb-lh-body);
}
.smb-annot-editor__title { margin-bottom: 6px; font-weight: 600; }
.smb-annot-editor__text { width: 100%; box-sizing: border-box; min-height: 64px; margin-bottom: 6px; }
.smb-annot-popover__head { display: flex; align-items: center; gap: 6px; }
.smb-annot-popover__note { margin: 6px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.smb-annot__error { margin: 6px 10px 0; color: var(--smb-text-learning); font-size: 11.5px; }
.smb-annotpanel {
  flex: none; margin: 0 16px 8px; border: 1px solid var(--smb-line);
  border-radius: 10px; background: var(--smb-raise);
  color: var(--smb-text); font-size: var(--smb-fs-body); line-height: var(--smb-lh-body);
}
.smb-annotpanel__head {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 7px 12px; border: 0; background: transparent; color: var(--smb-text);
  font: inherit; font-size: 12px; cursor: pointer; text-align: left;
}
.smb-annotpanel__body { padding: 0 12px 10px; }
.smb-annotpanel__ask { display: flex; align-items: center; gap: 8px; padding-top: 8px; border-top: 1px solid var(--smb-line); flex-wrap: wrap; }
.smb-annotlist { margin: 0; padding: 0; list-style: none; }
.smb-annotitem { display: flex; align-items: flex-start; gap: 6px; padding: 6px 0; border-top: 1px solid var(--smb-line); flex-wrap: wrap; }
.smb-annotitem__pick { flex: none; padding-top: 3px; }
.smb-annotitem__main {
  flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px;
  border: 0; background: transparent; color: var(--smb-text); font: inherit;
  font-size: var(--smb-fs-body); text-align: left; cursor: pointer;
}
.smb-annotitem__note { font-weight: 550; overflow-wrap: anywhere; }
.smb-annotitem__excerpt { color: var(--smb-text-2); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }


/* ═══ 窄档（< 900px）：全文件的最后一块 ═══════════════════════════════════
   主面板照旧按视口，右栏按自己的容器宽度。覆盖必须写在基础样式之后（#86、#89、#90）。 */
@media (max-width: 900px) { ${NARROW_CSS} }
@container studymate-rightbar (max-width: 900px) { ${NARROW_CSS} }
@media (max-width: 400px) { .smb-searchbtn .smb-kbd { display: none; } }
@container studymate-rightbar (max-width: 400px) { .smb-searchbtn .smb-kbd { display: none; } }

`;

    /** 样式注入：物化时执行一次。宿主会用 data-plugin 认领并在这份 bundle 卸载时清掉。 */
    function injectStyles(css, key) {
      if (typeof document === 'undefined') return;
      const id = key || '@yunmiao/studymate/reading-client.css';
      if (document.querySelector('style[data-plugin-css="' + id + '"]')) return;
      const tag = document.createElement('style');
      tag.dataset.plugin = '@yunmiao/studymate';
      tag.dataset.pluginCss = id;
      tag.textContent = css;
      document.head.appendChild(tag);
    }

    /* ═══════════════════════════════════════════════════════════════════════
       课件内容文件解析
       目标态规格 §5.1 把渲染从 Python 搬到了阅读端：`::: quiz` / `::: svg` 这些块
       从此由阅读端解释。解析与 Python 渲染器退役前的口径一致（docs/规范/课件内容格式.md §4）。
       ═══════════════════════════════════════════════════════════════════════ */

    /* ── 链接 / SVG 安全口径（CR-T4-001 / CR-T4-002）─────────────────────────────
       课件里的链接与 SVG 来自仓库课件（前置条件：被投毒课件进入库快照），阅读端不能把
       不可信串直接落进 href / innerHTML。链接走 **scheme 白名单**；SVG 解析后按
       元素 / 属性白名单重建。判据纯函数挂进内部件钩子，供 Node 套件直接断言。 */

    /** 解 HTML 实体：数字实体（`&#106;` / `&#x6a;`）与五个常用命名字体；解不出的原样留着。 */
    function decodeHtmlEntities(text) {
      return String(text == null ? '' : text)
        .replace(/&#(\d+);/g, (_, digits) => {
          const code = Number(digits);
          return Number.isSafeInteger(code) && code >= 0 ? String.fromCodePoint(code) : _;
        })
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
          const code = parseInt(hex, 16);
          return Number.isSafeInteger(code) && code >= 0 ? String.fromCodePoint(code) : _;
        })
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&colon;/g, ':');
    }

    /**
     * 链接规范化：先解实体、再去掉空白与控制字符（前导/尾随、内嵌 tab/换行、零宽字符），
     * scheme 部分转小写。返回规范化后的串；原始串留给 `safeHref` 原样回传。
     */
    function normalizeHref(raw) {
      return decodeHtmlEntities(raw)
        .replace(/[\x00-\x1f\x7f\u200b\u200c\u200d\ufeff]/g, '')
        .trim()
        .toLowerCase();
    }

    /** 白名单 scheme：`http` / `https` / `mailto`；无 scheme（相对路径、`#` 锚点）与协议相对 `//` 照旧放行。 */
    const SAFE_LINK_SCHEMES = new Set(['http', 'https', 'mailto']);

    /**
     * 链接是否可落地：可落地返回原始 href（保持原大小写与编码），不可落地返回 `null`。
     * 拒绝 `javascript:` / `data:` / `vbscript:` / `file:` 及其大小写混写、前导空白/控制字符、
     * 实体编码等绕过变体。拒绝后调用方退化成纯文本，不把可疑串回显到 DOM 属性里。
     */
    function safeHref(raw) {
      const original = String(raw == null ? '' : raw);
      const normalized = normalizeHref(original);
      if (!normalized) return null;
      if (normalized.startsWith('#') || normalized.startsWith('//')) return original;
      const colon = normalized.indexOf(':');
      if (colon === -1) return original;
      const scheme = normalized.slice(0, colon);
      return SAFE_LINK_SCHEMES.has(scheme) ? original : null;
    }

    /** SVG 白名单元素：只保留静态图形与文本相关标签。 */
    const SVG_ALLOWED_TAGS = new Set([
      'svg', 'g', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse',
      'text', 'tspan', 'defs', 'title', 'desc', 'clippath', 'lineargradient',
      'radialgradient', 'stop', 'marker', 'mask', 'pattern', 'symbol', 'use',
    ]);

    /** 白名单标签判据（纯）。 */
    function svgTagAllowed(name) {
      return SVG_ALLOWED_TAGS.has(String(name || '').toLowerCase());
    }

    /** 属性白名单判据（纯）：`on*` 事件属性一律摘；可载协议的属性只留页内片段，外部 URL 与危险协议一律摘。 */
    function svgAttrAllowed(name, value) {
      const key = String(name || '').toLowerCase();
      if (key.startsWith('on')) return false;
      if (['href', 'xlink:href', 'src', 'action', 'poster', 'cite', 'background', 'data'].includes(key)) {
        const v = decodeHtmlEntities(value).trim();
        return v.startsWith('#');
      }
      return true;
    }

    /** 递归清洗一棵 SVG 子树（浏览器 DOM；Node 套件只断言上面两条纯判据）。 */
    function sanitizeSvgNode(node) {
      const children = Array.from(node.children || []);
      for (const child of children) {
        if (!svgTagAllowed(child.localName)) { child.remove(); continue; }
        for (const attr of Array.from(child.attributes || [])) {
          if (!svgAttrAllowed(attr.name, attr.value)) child.removeAttribute(attr.name);
        }
        sanitizeSvgNode(child);
      }
    }

    /**
     * 清洗 SVG 字符串：DOMParser 解析 → 白名单重建 → 序列化回字符串。
     * 拿不到浏览器 DOM（Node 测试环境）或解析不出 `<svg>` 根时返回空串，调用方不贴任何内容。
     */
    function sanitizeSvgMarkup(source) {
      if (typeof document === 'undefined' || typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') return '';
      let doc;
      try {
        doc = new DOMParser().parseFromString(String(source || ''), 'image/svg+xml');
      } catch {
        return '';
      }
      const root = doc && doc.documentElement;
      if (!root || root.localName.toLowerCase() !== 'svg') return '';
      sanitizeSvgNode(root);
      return new XMLSerializer().serializeToString(root);
    }

    /**
     * 把内容文件里的图片相对路径换成 Host 的取图地址。
     * 路径相对 **lessons/ 目录**写（格式规范 §4），`../assets/...` 于是落在 <科目>/assets/。
     */
    function assetUrl(subjectSlug, lessonPath, src) {
      if (!src) return src;
      if (safeHref(src) === null) return '';   // 危险 scheme 不落地，别把它写进 img src
      if (/^(?:[a-z]+:|\/\/)/i.test(src)) return src;   // 外链不动它（格式规范里也不允许，但别炸）
      // 课件文件在 <科目>/lessons/<文件>.md，而内容里的相对路径是相对 lessons/ 写的
      const base = '/' + String(lessonPath || '').replace(/[^/]+$/, '') + 'lessons/';
      let rel;
      try {
        // pathname 带百分号编码，先解回来，否则下面再编一次就成了双重编码
        rel = decodeURIComponent(new URL(src, 'http://x' + base).pathname).replace(/^\//, '');
      } catch {
        return src;
      }
      // 取图路由已经按 subject 定位了，这里把 <科目>/ 前缀去掉，只留科目内的相对路径
      if (subjectSlug && rel.startsWith(subjectSlug + '/')) rel = rel.slice(subjectSlug.length + 1);
      return ASSET_ENDPOINT + '?subject=' + encodeURIComponent(subjectSlug) + '&path=' + encodeURIComponent(rel);
    }

    function splitFrontmatter(markdown) {
      const m = /^---\n([\s\S]*?)\n---\n?/.exec(markdown || '');
      if (!m) return { meta: {}, body: markdown || '' };
      const meta = {};
      for (const line of m[1].split('\n')) {
        const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
        if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
      }
      return { meta, body: markdown.slice(m[0].length) };
    }

    const isBlank = (line) => /^\s*$/.test(line);
    let figureSeq = 0;

    function parseBlocks(lines, baseLine = 0) {
      const blocks = [];
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        if (isBlank(line)) { i++; continue; }
        // 这一块的起始行（0-based，相对传进来的 lines）。行号必须在 **push 那个位置**用
        // 它算：循环走到 push 时 i 已经推进到块尾之后了，拿那时的 i 会让每块的行号串位。
        const start = i;

        const open = /^:::\s*([a-z]+)\s*(.*)$/.exec(line);
        if (open) {
          const body = [];
          // body[0] 在原文件里的 0-based 行号：嵌套指令（practice / tip / warn / note）的
          // body 是切片，递归时把 baseLine 推到这一行，内层块才拿得到绝对行号。
          const bodyStart = i + 1;
          i++;
          // 围栏里的 `:::` 是代码文本，不算指令边界——与服务端 `parseDirective` 的扫描同一条。
          // 这一条对 `::: code` 是必须的：它贴的正文常常**本身就是一段围栏**（比如 Markdown
          // 例子），里面出现单独的 `:::` 时两套解析器得切出同一块原文，否则校验器放行的内容
          // 会在阅读端被切短（静默丢内容）。
          let inFence = false;
          while (i < lines.length) {
            const text = lines[i].trim();
            if (/^```/.test(text)) inFence = !inFence;
            else if (!inFence && /^:::\s*$/.test(text)) break;
            body.push(lines[i++]);
          }
          i++;
          blocks.push(Object.assign(
            makeDirective(open[1], open[2].trim(), body, baseLine + bodyStart),
            { line: baseLine + start + 1 },
          ));
          continue;
        }

        const fence = /^```(\w*)\s*$/.exec(line);
        if (fence) {
          const code = [];
          i++;
          while (i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i++]);
          i++;
          blocks.push({ type: 'code', lang: fence[1] || 'text', code: code.join('\n'), line: baseLine + start + 1 });
          continue;
        }

        const head = /^(#{1,6})\s+(.*)$/.exec(line);
        if (head) { blocks.push({ type: 'heading', level: head[1].length, text: head[2].trim(), line: baseLine + start + 1 }); i++; continue; }

        if (/^\$\$\s*$/.test(line)) {
          const tex = [];
          i++;
          while (i < lines.length && !/^\$\$\s*$/.test(lines[i])) tex.push(lines[i++]);
          i++;
          blocks.push({ type: 'math', tex: tex.join('\n').trim(), line: baseLine + start + 1 });
          continue;
        }

        if (/^\|/.test(line)) {
          const rows = [];
          while (i < lines.length && /^\|/.test(lines[i])) rows.push(lines[i++]);
          const cells = (row) => row.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
          blocks.push({
            type: 'table',
            head: cells(rows[0]),
            rows: rows.slice(1).filter((r) => !/^\|[\s:|-]+\|$/.test(r)).map(cells),
            line: baseLine + start + 1,
          });
          continue;
        }

        if (/^>\s?/.test(line)) {
          const quote = [];
          while (i < lines.length && /^>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^>\s?/, ''));
          blocks.push({ type: 'quote', text: quote.join(' ').trim(), line: baseLine + start + 1 });
          continue;
        }

        // 列表：**缩进 2 格 = 下一层**（与服务端 `parseList` 同一条口径，见
        // lib/core/format.ts 的 `list-indent` 判据）。这里过去只认顶格的那几行，
        // 缩进的子项会被下面那轮的段落分支收走，渲染成一串「- 二级条目     - 三级条目」
        // ——正文里写着从属关系，页面上却是一段散文。从属层级因此一直是坏的。
        //
        // 条目从「字符串」变成 `{ text, children }`（与服务端 `ListItem` 同构），
        // 缩进由 CSS 的 2 字符一层给出，渲染层不写内联 padding。
        //
        // 同一层的标记类型由**这一层的第一项**锁定（有序 / 无序）——服务端 `parseList`
        // 取的就是 `marker = ordered ? ORDERED_RE : UL_RE`，层内换了标记就收手。
        // 不锁的话，`- 甲` 紧跟 `1. 乙`（中间没有空行）会并成一个无序列表，而服务端把
        // 它们切成两个块：同一份课件，阅读端与导出端的块边界就不一样了。
        const listStart = /^([-*]|\d+\.)\s+/;
        const UL_START = /^[-*]\s+/;
        const OL_START = /^\d+\.\s+/;
        const levelMarker = (text) => (OL_START.test(text) ? OL_START : (UL_START.test(text) ? UL_START : null));
        if (listStart.test(line)) {
          /** 从 `from` 起读**同一层**（缩进都是 `indent`）的条目，遇到更深的就递归挂上去。 */
          const parseListAt = (from, indent) => {
            const items = [];
            let at = from;
            let marker = null;
            while (at < lines.length) {
              const raw = lines[at];
              if (isBlank(raw)) break;
              const lead = raw.length - raw.replace(/^ +/, '').length;
              if (lead !== indent) break;
              if (marker === null) marker = levelMarker(raw.slice(lead));
              const match = marker && marker.exec(raw.slice(lead));
              if (!match) break;
              // 行号按 `raw` 的绝对位置算：`baseLine` 是这一片 lines 在原文件里的起点
              // （嵌套指令的 body 是切片），少加它就把子项的行号报回片段的第一行。
              const item = { text: raw.slice(lead + match[0].length).trim(), children: null, line: baseLine + at + 1 };
              at += 1;
              if (at < lines.length && !isBlank(lines[at])) {
                const childLead = lines[at].length - lines[at].replace(/^ +/, '').length;
                if (childLead === indent + 2 && listStart.test(lines[at].slice(childLead))) {
                  const child = parseListAt(at, indent + 2);
                  if (child.items.length) {
                    item.children = {
                      type: 'list',
                      ordered: OL_START.test(lines[at].slice(childLead)),
                      items: child.items,
                    };
                    at = child.next;
                  }
                }
              }
              items.push(item);
            }
            return { items, next: at };
          };
          const parsed = parseListAt(i, 0);
          i = parsed.next;
          blocks.push({
            type: 'list',
            ordered: OL_START.test(line),
            items: parsed.items,
            line: baseLine + start + 1,
          });
          continue;
        }

        const para = [line];
        i++;
        while (i < lines.length && !isBlank(lines[i])
          && !/^:::|^```|^#{1,6}\s|^\||^>|^\$\$\s*$|^[-*]\s|^\d+\.\s/.test(lines[i])) para.push(lines[i++]);
        const text = para.join(' ').trim();
        const blockMath = /^\$\$([\s\S]+)\$\$$/.exec(text);
        if (blockMath) blocks.push({ type: 'math', tex: blockMath[1].trim(), line: baseLine + start + 1 });
        else blocks.push({ type: 'para', text, line: baseLine + start + 1 });
      }
      return blocks;
    }

    /** 列表条目：`- [标题](链接) | 说明` 或 `- 标题 | 说明`（没有链接的，例如一本书）。 */
    function parseItems(lines) {
      const items = [];
      for (const raw of lines) {
        const text = raw.trim();
        if (!text.startsWith('- ')) continue;
        const body = text.slice(2).trim();
        const linked = /^\[([^\]]+)\]\(([^)\s]+)\)\s*(?:\|\s*(.*))?$/.exec(body);
        if (linked) items.push({ text: linked[1], href: linked[2], note: (linked[3] || '').trim() });
        else {
          const parts = body.split('|');
          items.push({ text: parts[0].trim(), href: '', note: parts.slice(1).join('|').trim() });
        }
      }
      return items;
    }

    /* ── `::: related` 的链接归到哪（#202）─────────────────────────────────
       条目写成 `- [标题](链接)`，而链接常常指的是**本科目的另一课**（格式规范 §4：允许省略
       `.md`，也允许写 `lessons/` 前缀）。正文里那种 `[文字](目标)` 一律按外链开新窗口——那是
       正文的本分，别动；但 `related` 这一种跳转的语义就是「去看那一课」，所以这里就地认三种
       去向（渲染那一侧在 `Block` 的 `related` 分支）：

         · 外链与页内锚点：原样交给 `<a target="_blank">`，与正文链接同一个口径、一个字不改；
         · 本科目里**真有的那一课**：渲染成站内跳转，点了走既有的 `ctx.openLesson`
           （最外层那个 `goLesson`：换科目 slug / 节点 id / 视图），**不开新窗口**；
         · 其余（写错序号或节点 id、或者那一课还没有课件文件）：**不渲染成链接**，留纯文字
           ——死链比不能点更坏（#202）。跨科目也落在这一档：本科目的大纲里没有它。

       纯函数：只吃 href 与当前科目的节点清单（`subject.nodes`）。套件在
       `scripts/tests/test_client_related.mjs`（判据表 + 渲染出来的元素形状）。 */

    /**
     * 外链与页内锚点：白名单 scheme、协议相对 `//` 或 `#` 锚点才算外链；
     * 裸相对路径不是外链（继续走本课匹配）；危险 scheme 不算外链，落到 missing 纯文字。
     */
    function relatedIsExternal(href) {
      const normalized = normalizeHref(href);
      if (!normalized) return false;
      if (normalized.startsWith('#') || normalized.startsWith('//')) return true;
      const colon = normalized.indexOf(':');
      return colon !== -1 && SAFE_LINK_SCHEMES.has(normalized.slice(0, colon));
    }

    /**
     * 一个 `related` 条目的 href → 去向：
     *
     *   `{ kind: 'external' }`    外链 / 页内锚点，照旧开新窗口
     *   `{ kind: 'lesson', id }`  本科目里真有的那一课（`id` 就是大纲里的节点 id）
     *   `{ kind: 'missing' }`     剩下的，按纯文字显示
     *
     * 「认这些写法」= `<序号>-<节点id>`，可带 `lessons/` 前缀、可带 `.md` 后缀；序号按数值比
     * （`0004` 与 `4` 是同一课——文件名补不补零不影响它是哪一课），节点 id 逐字比。
     * 「真有的那一课」= 大纲里有这个节点、且它带着课件正文（`lesson_md` 非空）：没有正文的
     * 节点点进去只有一句「还没有课件内容文件」，那不叫能点。
     */
    function relatedTarget(href, nodes) {
      const raw = String(href == null ? '' : href).trim();
      if (relatedIsExternal(raw)) return { kind: 'external' };
      // 认 `./`、`lessons/` 前缀与 `.md` 后缀，都可有可无；再深的路径不是「一课的写法」
      const path = raw.replace(/^\.\//, '').replace(/^lessons\//, '').replace(/\.md$/i, '');
      if (path.includes('/')) return { kind: 'missing' };
      const hit = /^(\d+)-(.+)$/.exec(path);
      if (!hit) return { kind: 'missing' };
      const wanted = Number(hit[1]);
      for (const node of nodes || []) {
        if (!node || node.id !== hit[2] || !node.lesson_md) continue;
        if (node.number === '' || node.number == null) continue;
        if (Number(node.number) === wanted) return { kind: 'lesson', id: node.id };
      }
      return { kind: 'missing' };
    }

    function makeDirective(name, header, body, bodyBaseLine = 0) {
      if (name === 'quiz') {
        const anchor = /锚点：(.*)$/.exec(header);
        const reason = (/^empty_reason:\s*(.*)$/m.exec(body.join('\n')) || [])[1] || '';
        return {
          type: 'quiz',
          level: header.replace(/锚点：.*$/, '').trim(),
          anchor: anchor ? anchor[1].trim() : '',
          emptyReason: reason.trim(),
        };
      }
      if (name === 'svg' || name === 'figure') {
        const text = body.join('\n');
        const alt = (/^alt:\s*(.*)$/m.exec(text) || [])[1] || '';
        const caption = ((/^caption:\s*(.*)$/m.exec(text) || [])[1] || '').replace(/^图\s*\d+\s*·\s*/, '');
        const block = { type: 'figure', kind: name, alt, caption, figureNo: caption ? ++figureSeq : 0 };
        if (name === 'svg') block.svg = (/<svg[\s\S]*<\/svg>/.exec(text) || [])[0] || '';
        else block.src = header.trim();
        return block;
      }
      if (name === 'practice') {
        const parts = header.split('|');
        return { type: 'practice', kind: (parts[0] || '动手做').trim(), title: parts.slice(1).join('|').trim(), blocks: parseBlocks(body, bodyBaseLine) };
      }
      // `::: code <语言>`（#116）：与围栏同一个代码块，外加两个**框内**字段位。
      // 为什么这里不复用上面 svg / figure 那条按 `/^alt:/m` 现抠的路子：那两个块的原文是 SVG
      // 标签与图片路径，代码块的原文**本身就可能写着 `alt:` / `caption:`**（YAML、Python 关键字
      // 参数都长这样）。所以字段只在**原文之前**认，原文一开始就逐行照收（与规范 §4 同一条）。
      if (name === 'code') {
        const lang = header.trim();
        let alt = '';
        let caption = '';
        const code = [];
        let inCode = false;
        for (const raw of body) {
          if (!inCode) {
            const text = raw.trim();
            if (!text) continue;
            const field = /^([a-z_]+):\s*(.*)$/.exec(text);
            if (field && (field[1] === 'alt' || field[1] === 'caption')) {
              const value = field[2].trim();
              if (field[1] === 'alt') alt = value;
              else caption = value;   // 代码块的 caption **不编号**：不剥「图 N ·」（那是图序列的写法）
              continue;
            }
            inCode = true;
          }
          code.push(raw);
        }
        return {
          type: 'code', lang: lang || 'text', code: code.join('\n'), alt, caption,
        };
      }
      if (name === 'resources' || name === 'related') return { type: name, items: parseItems(body) };
      if (name === 'tip' || name === 'warn' || name === 'note') {
        return { type: 'callout', tone: name, title: header.trim(), blocks: parseBlocks(body, bodyBaseLine) };
      }
      return { type: 'unknown', name, header, text: body.join('\n').trim() };
    }

    function parseLesson(markdown) {
      figureSeq = 0;
      const { meta, body } = splitFrontmatter(markdown);
      // 行号相对**正文**（不含 frontmatter）：解析结果与 `body.split('\n')` 的下标一一对应，
      // 标注的 `line` 因此可以只凭课件正文复算（导出页与阅读端同一口径）。
      const blocks = parseBlocks(body.split('\n'), 0);
      const sections = [];
      let current = { index: 0, title: meta.title || '正文', id: 'sec-0', blocks: [] };
      for (const block of blocks) {
        if (block.type === 'heading' && block.level === 2) {
          if (current.blocks.length || sections.length === 0) sections.push(current);
          current = { index: sections.length, title: block.text, id: 'sec-' + sections.length, blocks: [] };
          continue;
        }
        current.blocks.push(block);
      }
      sections.push(current);
      let n = 0;
      for (const block of blocks) if (block.type === 'quiz') block.quizIndex = n++;
      return { meta, blocks, sections: sections.filter((s, i) => s.blocks.length > 0 || i === 0) };
    }

    /* ═══════════════════════════════════════════════════════════════════════
       标注锚点 · 纯函数内核
       一条标注存的是「哪一块原文的哪一段」：`{line, kind, hash, start, end}`。
       `line` 是块起始行的绝对行号（`parseBlocks` 给），`kind` 是块类型（para / code / table…），
       `hash` 是这一块**渲染后可读纯文本**的短哈希，`start`/`end` 是块内字符偏移。

       为什么不用纯行号：模型重写课件时会把段落挪上挪下，行号会漂；为什么不用纯文本匹配：
       同一段话可能在正文里出现两次。两边都存一点，才能分辨「这块还在、只是挪了位置」
       与「这块的原文被改了」：`resolved / stale / ambiguous / missing` 四态按后者判
       （目标态规格 §4.4 对锚点四态的同一条口径：多匹配绝不静默取第一个）。

       ⚠️ 这一段里**只有纯函数**：不碰 DOM、不碰存储、不读时钟。浏览器侧只负责把
       「DOM 里的文本节点」按同一口径量成字符串喂进来（见 `blockDomText`），
       内核不量 DOM；所以它能脱离浏览器单测（`scripts/tests/test_client_annotations.mjs`）。
       两个标记之间就是内核，测试按这两个标记切出来——**别为了省事把 DOM 调用写进来**。
       ═══════════════════════════════════════════════════════════════════════ */

    /* -- STUDY_ANNOTATE_KERNEL_START -- */

    /* 行内标记的切分口径：**这一份是唯一出处**。`inlineNodes`（渲染成 DOM）与
       `inlinePlainText`（块的纯文本）共用它——两边各写一套，标注偏移就会和 DOM 里的
       文字错位，而错位的高亮比没有高亮更坏。 */
    const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\$[^$\n]+\$|\[[^\]]+\]\([^)\s]+\))/g;

    /**
     * 一段行内标记 → **渲染后可读的纯文本**，口径与 `inlineNodes` 逐字一致：
     * `**粗**` → 粗、`` `码` `` → 码、`$tex$` → tex（数学元素在 DOM 侧的原子文本是
     * `data-tex`，所以这里取内层 TeX 而不是排版出来的字形）、`[文字](链接)` → 文字。
     *
     * DOM 侧的量法在 `blockDomText`：它跳过代码行号槽、代码顶栏与公式的错误提示，
     * 数学元素按 `data-tex` 算。两边量出来对不上时**拒绝建标注**，不贴错位置。
     */
    function inlinePlainText(text) {
      return String(text == null ? '' : text).split(INLINE).filter((part) => part !== '' && part != null).map((part) => {
        if (/^\*\*[^*]+\*\*$/.test(part)) return part.slice(2, -2);
        if (/^`[^`]+`$/.test(part)) return part.slice(1, -1);
        if (/^\$[^$\n]+\$$/.test(part)) return part.slice(1, -1);
        const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
        if (link) return link[1];
        return part;
      }).join('');
    }

    /** 一个表格块的全部单元格（行优先，表头在前）按 DOM 里的顺序首尾相接。 */
    function tablePlainText(block) {
      const cells = [];
      for (const cell of block.head || []) cells.push(cell);
      for (const row of block.rows || []) for (const cell of row || []) cells.push(cell);
      return cells.map(inlinePlainText).join('');
    }

    /**
     * 一个块**渲染出来之后**的纯文本（学生能选中的那串字）。
     *
     * 口径与 DOM 提取（`blockDomText`）逐字一致，这是标注偏移能成立的全部前提：
     *   · para / heading / quote：行内标记去标记后的文本（与 `inlineNodes` 同口径）；
     *   · list：各条纯文本首尾相接（`<li>` 之间没有分隔字符）；
     *   · table：所有单元格行优先、表头在前，首尾相接；
     *   · code：代码原文去掉换行 + 框内 caption（代码顶栏的语言名与行号槽不算正文，DOM 侧跳过）；
     *   · math：TeX 原文（数学元素在 DOM 侧按 `data-tex` 算原子文本）；
     *   · figure：`图 N · ` + 题注（没有题注就是空串——图本身没有可选中的文字）；
     *   · resources / related：条目标题（resources 连上它的说明）；
     *   · unknown：兜底卡上的那串字；
     *   · quiz / callout / practice：**不是叶子块**（不单独挂标），返回空串。
     */
    function blockPlainText(block) {
      if (!block || typeof block !== 'object') return '';
      switch (block.type) {
        case 'heading':
        case 'para':
        case 'quote':
          return inlinePlainText(block.text);
        case 'math':
          return String(block.tex == null ? '' : block.tex);
        case 'code': {
          const code = String(block.code == null ? '' : block.code).split('\n').join('');
          return code + (block.caption ? inlinePlainText(block.caption) : '');
        }
        case 'list': {
          // 条目可能是 `{ text, children }`，也可能还是裸字符串（老的 `::: resources` 路径）。
          // 顺序必须与 DOM 一致：`<li>` 里先文字、后子列表，所以先序摊平——子项跟在它那一项
          // 后面，`<li>` 之间不加分隔符。这条口径错了，标注偏移就会整段串位。
          const flat = [];
          const walk = (items) => {
            for (const item of items || []) {
              if (typeof item === 'string' || !item) { flat.push(inlinePlainText(item)); continue; }
              flat.push(inlinePlainText(item.text));
              if (item.children) walk(item.children.items);
            }
          };
          walk(block.items);
          return flat.join('');
        }
        case 'table':
          return tablePlainText(block);
        case 'figure':
          return block.caption
            ? (block.figureNo ? '图 ' + block.figureNo + ' · ' : '') + inlinePlainText(block.caption)
            : '';
        case 'resources':
          // 渲染出来是 `<b>参考资源</b>` + 条目清单（见 Block 的 resources 分支）：标题也要算进
          // 块纯文本，否则 DOM 里多出这四个字，标注偏移与块内文本对不上。
          return '参考资源' + (block.items || []).map((item) => inlinePlainText(item.text)
            + (item.note ? ' · ' + inlinePlainText(item.note) : '')).join('');
        case 'related':
          return (block.items || []).map((item) => inlinePlainText(item.text)).join('');
        case 'unknown':
          return '这个块阅读端还不认识：' + String(block.name == null ? '' : block.name)
            + String(block.text == null ? '' : block.text);
        default:
          // quiz / callout / practice：容器块不是叶子，行号与哈希挂在它内部的块上
          return '';
      }
    }

    /**
     * 稳定短哈希（FNV-1a 32 位，8 位小写十六进制）。纯函数、无依赖：同一串文本永远同一结果，
     * 换一版 Node / 浏览器也一样——它只是「原文变没变」的判据，不做安全用途。
     */
    function blockHash(text) {
      const source = String(text == null ? '' : text);
      let hash = 0x811c9dc5;
      for (let i = 0; i < source.length; i++) {
        hash ^= source.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return ('0000000' + hash.toString(16)).slice(-8);
    }

    /** 一个块 → 一条标段的锚点（不含 start/end：那是学生选的那一段）。 */
    function annotationRangeOf(block) {
      const text = blockPlainText(block);
      return {
        line: block && typeof block.line === 'number' ? block.line : 0,
        kind: block && block.type ? String(block.type) : '',
        hash: blockHash(text),
        text,
      };
    }

    /**
     * 可标注的叶子块摊平成一维表（按正文顺序）。callout / practice 是容器：递归取它们里面的块；
     * quiz 不渲染正文、不是可标注的块。`resolveAnnotation` 与 `reassignRange` 都只认这张表——
     * 嵌套块的行号在递归解析时已经换成绝对行号，摊平之后照样找得到。
     */
    function flattenBlocks(blocks) {
      const out = [];
      const walk = (list) => {
        for (const block of list || []) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'callout' || block.type === 'practice') { walk(block.blocks); continue; }
          if (block.type === 'quiz') continue;
          out.push(block);
        }
      };
      walk(blocks);
      return out;
    }

    /** 四态的坏法排序：一条标注取它各段里**最坏**的那一态。 */
    const ANNOTATION_STATE_RANK = { resolved: 0, stale: 1, ambiguous: 2, missing: 3 };

    /** 把存下来的 start/end 夹到这一段文本的长度里（夹坏值不抛）。 */
    function clampSpan(start, end, length) {
      const size = Math.max(0, Number(length) || 0);
      const from = Math.max(0, Math.min(size, Number(start) || 0));
      const to = Math.max(from, Math.min(size, Number(end) || 0));
      return { start: from, end: to };
    }

    /**
     * 一条标段（`{line, kind, hash, start, end}`）在**当前**块表里的四态。
     *
     * 判定次序（别改）：先按 `line` 找块——
     *   · 行号在、kind 对、hash 也对 → `resolved`（原文没变，偏移照用）；
     *   · 行号在、kind 对、hash 不同 → `stale`（这一段原文被改过，不能贴、只能请人来重指）；
     * 行号对不上了再按 hash 在块表里搜（**只搜同 kind**：para 的哈希不该贴到 code 上）：
     *   · 唯一 → `resolved`（重定位：模型挪了段落，原文还在）；
     *   · 多个 → `ambiguous`（原文在正文里出现了不止一处，绝不静默取第一个）；
     *   · 零个 → `missing`（原文已经不在这一课里了）。
     * 不做相似度自动重定位——「差不多」不是「同一段」，贴错位置比不贴更坏。
     */
    function resolveRange(range, table) {
      const source = range && typeof range === 'object' ? range : {};
      const line = Number(source.line);
      const kind = String(source.kind == null ? '' : source.kind);
      const hash = String(source.hash == null ? '' : source.hash);
      const findAtLine = (list) => list.findIndex((block) => block.line === line && block.type === kind);
      const at = findAtLine(table);
      if (at >= 0) {
        const block = table[at];
        const text = blockPlainText(block);
        if (blockHash(text) === hash) {
          const span = clampSpan(source.start, source.end, text.length);
          return { range: source, state: 'resolved', blockIndex: at, start: span.start, end: span.end };
        }
        return { range: source, state: 'stale', blockIndex: at, start: Number(source.start) || 0, end: Number(source.end) || 0 };
      }
      const found = [];
      for (let i = 0; i < table.length; i++) {
        if (table[i].type !== kind) continue;
        if (blockHash(blockPlainText(table[i])) === hash) found.push(i);
      }
      if (found.length === 1) {
        const text = blockPlainText(table[found[0]]);
        const span = clampSpan(source.start, source.end, text.length);
        return { range: source, state: 'resolved', blockIndex: found[0], start: span.start, end: span.end };
      }
      return {
        range: source,
        state: found.length > 1 ? 'ambiguous' : 'missing',
        blockIndex: -1,
        start: Number(source.start) || 0,
        end: Number(source.end) || 0,
      };
    }

    /**
     * 一条标注（`{ranges:[…]}`，也接受直接给一个 ranges 数组）→
     * `{state, ranges:[{range, state, blockIndex, start, end}]}`。
     * 整体状态取各段最坏：missing > ambiguous > stale > resolved；没有 ranges 按 missing 算。
     */
    function resolveAnnotation(annotation, blocks) {
      const list = Array.isArray(annotation)
        ? annotation
        : (annotation && Array.isArray(annotation.ranges) ? annotation.ranges : []);
      const table = flattenBlocks(blocks);
      const ranges = list.map((range) => resolveRange(range, table));
      let worst = 'resolved';
      for (const one of ranges) {
        if (ANNOTATION_STATE_RANK[one.state] > ANNOTATION_STATE_RANK[worst]) worst = one.state;
      }
      if (!ranges.length) worst = 'missing';
      return { state: worst, ranges };
    }

    /**
     * 失效标注「重新指定到当前段落」：优先拿**当前 line** 的那个块，行号对不上就取同 kind 里
     * 离它最近的那一块；start/end 夹到新块文本长度。没有可指定的块（这一课里同 kind 的块
     * 一个都不剩）返回 null——调用处据此禁用按钮并说明，不假装成功。
     */
    function reassignRange(range, blocks) {
      const source = range && typeof range === 'object' ? range : {};
      const table = flattenBlocks(blocks);
      const line = Number(source.line);
      const kind = String(source.kind == null ? '' : source.kind);
      let target = table.find((block) => block.line === line) || null;
      if (!target) {
        let best = null;
        for (const block of table) {
          if (block.type !== kind) continue;
          if (!best) { best = block; continue; }
          const distance = Math.abs(Number(block.line) - line);
          const bestDistance = Math.abs(Number(best.line) - line);
          if (distance < bestDistance || (distance === bestDistance && Number(block.line) < Number(best.line))) best = block;
        }
        target = best;
      }
      if (!target) return null;
      const text = blockPlainText(target);
      const span = clampSpan(source.start, source.end, text.length);
      return {
        line: typeof target.line === 'number' ? target.line : 0,
        kind: target.type,
        hash: blockHash(text),
        start: span.start,
        end: span.end,
      };
    }

    /* ── 标段的原文摘录（列表里显示「当时圈的是哪句话」）──────────────────── */

    /** 一条标段对应的原文摘录：块还在、hash 还对得上才切；否则给空串（原文已变）。 */
    function excerptOfRange(range, table) {
      const source = range && typeof range === 'object' ? range : {};
      const line = Number(source.line);
      const kind = String(source.kind == null ? '' : source.kind);
      const hash = String(source.hash == null ? '' : source.hash);
      const block = table.find((one) => one.line === line && one.type === kind);
      if (!block) return '';
      const text = blockPlainText(block);
      if (blockHash(text) !== hash) return '';
      const span = clampSpan(source.start, source.end, text.length);
      return text.slice(span.start, span.end);
    }

    /**
     * 多选标注拼成**一条**引用（④）：走现成的 quote 机制进答疑会话草稿，不新开路由。
     *
     * 形状：每条一段
     *     标注 1（第 3 段）：原文摘录
     *     注释：…
     * 原文摘录为空（原文已变）时省略「：摘录」；注释为空时整行省略。
     * 选中的顺序就是传进来的数组顺序（调用处按列表顺序取）——顺序稳定才拼得出稳定的引用。
     *
     * @param {Array<{id, note, ranges}>} annotations
     * @param {{path?: string, blocks?: Array}} lesson 这一课（`path` 进来源锚点，`blocks` 用来取原文）
     * @returns {{text: string, anchor: {lesson: string, section: string, sectionTitle: string}}}
     */
    function annotationQuoteFor(annotations, lesson) {
      const chosen = Array.isArray(annotations) ? annotations.filter(Boolean) : [];
      const table = flattenBlocks(lesson && lesson.blocks);
      const lines = [];
      chosen.forEach((annotation, index) => {
        const ranges = Array.isArray(annotation.ranges) ? annotation.ranges : [];
        const first = ranges[0] && typeof ranges[0] === 'object' ? ranges[0] : null;
        const line = first ? Number(first.line) : 0;
        let excerpt = '';
        for (const range of ranges) {
          excerpt = excerptOfRange(range, table);
          if (excerpt) break;
        }
        lines.push('标注 ' + (index + 1) + (line ? '（第 ' + line + ' 段）' : '') + (excerpt ? '：' + excerpt : ''));
        const note = String(annotation.note == null ? '' : annotation.note).trim();
        if (note) lines.push('注释：' + note);
      });
      const path = lesson && typeof lesson === 'object' ? (lesson.path || lesson.lesson || '') : (lesson || '');
      return { text: lines.join('\n'), anchor: { lesson: String(path || ''), section: '', sectionTitle: '' } };
    }

    /**
     * 选区在**一个块**里的字符偏移：DOM 侧把这一块的可见文本按顺序切成 pieces（每个 piece 是
     * 一个文本节点 / 一个公式原子），再报「落在第几片、片内第几字」，这里折成块内偏移。
     * 越界一律夹住——选区端点落在元素边界上（index 等于片数）是常态，不该抛。
     */
    function offsetInText(pieces, index, offset) {
      const list = Array.isArray(pieces) ? pieces : [];
      const at = Math.max(0, Math.min(list.length, Math.floor(Number(index) || 0)));
      let total = 0;
      for (let i = 0; i < at; i++) total += String(list[i] == null ? '' : list[i]).length;
      const piece = String(list[at] == null ? '' : list[at]).length;
      const inside = Math.max(0, Math.min(piece, Math.floor(Number(offset) || 0)));
      return total + inside;
    }

    /* -- STUDY_ANNOTATE_KERNEL_END -- */

    /* ═══════════════════════════════════════════════════════════════════════
       公式排版（KaTeX）：离线、按需、失败可读

       分工是 `docs/规范/课件内容格式.md` §3 已经写下的那条：**模型只写 TeX，排版在阅读端**。
       三件事都在这一节里，改之前先读一遍：

       1. **按需加载**：资源只在**真的渲染出一个数学元素**时才去取。`MathSpan` 是唯一入口
          ——正文的 `$…$` / `$$…$$` 与题库字段都走它，所以「公式只出现在题面里」也照样加载；
          反过来，没有数学式的页面（非数学课、老课件）一个请求都不发。
       2. **降级可读**：元素里先放 TeX 原文；引擎到位之前、或根本没到位，学生读到的还是公式
          源码，不是空白。
       3. **失败给一句人话**：没排出来时把原因写进同一个元素（`公式没排出来：…`）。
          「没收尾的 `$`」**不在这里报**——那是内容层的确定性错误，`lib/core/format.ts` 已经
          带行号拦下了，阅读端重报只会让学生在两处看到同一件事。
       ═══════════════════════════════════════════════════════════════════════ */

    /**
     * 样式表与引擎在哪个基址下：默认是 Host 半的投送路由（`lib/math-route.ts` 一条文件
     * 一条精确路由）。两个字段都可以缺，也都可以给空串：
     *   · `css`：样式表 URL；空串 = 宿主已经备好了样式表，别再插 `<link>`；
     *   · `js`：引擎脚本 URL；空串 = 引擎必须已经挂在 `window.katex` 上。
     *
     * 导出页没有 Host 半，产物里的 `host.js` 用 `window.__STUDYMATE_MATH__` 声明位置（与取图
     * 那条地址改写同一个口径：同一份阅读端代码，两种宿主）。产物里那份 KaTeX 走 vendor 包装壳
     * 登记进离线页面的模块表，由 `boot.js` 挂成 `window.katex`——所以导出页不给 `js`。
     */
    function mathSource() {
      const provided = window.__STUDYMATE_MATH__;
      const table = provided && typeof provided === 'object' ? provided : {};
      const pick = (value, fallback) => (typeof value === 'string' ? value : fallback);
      return {
        css: pick(table.css, MATH_ENDPOINT + '/katex.min.css'),
        js: pick(table.js, MATH_ENDPOINT + '/katex.min.js'),
      };
    }

    /** 引擎就位没有：KaTeX 的 UMD 在 classic script 里自己写上 `window.katex`。 */
    function mathEngineHere() {
      const engine = window.katex;
      return engine && typeof engine.renderToString === 'function' && typeof engine.render === 'function'
        ? engine
        : null;
    }

    let mathEngine = null;    // 加载成功之后就缓在这里（一次加载，全页共用）
    let mathPending = null;   // 正在加载的那个 promise：一页里几十个公式也只加载一次

    /** 样式表只插一次；宿主说它已经备好（`css` 为空串）就不插。 */
    function ensureMathStylesheet(href) {
      if (!href || document.querySelector('link[data-smb-math]')) return;
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('data-smb-math', '');
      link.href = href;
      document.head.appendChild(link);
    }

    function loadMathScript(url) {
      return new Promise((resolve, reject) => {
        const el = document.createElement('script');
        el.async = true;
        el.src = url;
        el.addEventListener('load', () => { el.remove(); resolve(); }, { once: true });
        el.addEventListener('error', () => {
          el.remove();
          reject(new Error('公式引擎没加载成功（' + url + '）'));
        }, { once: true });
        document.head.appendChild(el);
      });
    }

    /**
     * 取排版引擎：一次加载，之后复用；取不到就带着原因拒绝（调用处把原因显示出来）。
     * 失败**不重试**——一页里几十个公式各重试一次，控制台会脏成一片。
     */
    function ensureMath() {
      if (mathEngine) return Promise.resolve(mathEngine);
      if (mathPending) return mathPending;
      const source = mathSource();
      ensureMathStylesheet(source.css);
      const here = mathEngineHere();
      mathPending = (here
        ? Promise.resolve(here)
        : (source.js
          ? loadMathScript(source.js).then(() => {
            const loaded = mathEngineHere();
            if (!loaded) throw new Error('公式引擎加载了但没挂上（' + source.js + '）');
            return loaded;
          })
          : Promise.reject(new Error('这台宿主没有备好的公式引擎（没给资源位置，window.katex 也不在）'))))
        .then((engine) => { mathEngine = engine; return engine; });
      return mathPending;
    }

    /**
     * 一个数学元素：**先显示 TeX 原文**，引擎到位后换成排版结果。
     *
     * 用 `renderToString` + `dangerouslySetInnerHTML`，而不是 `katex.render(tex, el)`：这一层
     * 由 React 管，命令式地改它的子节点会在下一次重画时打架（React 去删它以为还在的节点，
     * 报 `removeChild`）。走 state 就是「排版结果也是一份状态」，重画多少次都对。
     *
     * 标注锚点（③）给这个组件加了两样东西：
     *   · `data-tex`：数学元素在**块纯文本**里算一个原子，取的是 TeX 原文而不是排版字形——
     *     DOM 侧的文本 walker 见 `data-tex` 就整块当原子，不往里走；
     *   · `anchorLine`：块级公式（`$$…$$`）是叶子块，根元素要挂 `data-line`。
     * 排版完成（或失败）之后 dispatch 一个 window 事件：高亮覆盖层要等公式落位再量矩形，
     * 否则量到的是「TeX 原文还在上屏」那一帧的几何（KaTeX 排版会改行高）。
     */
    function MathSpan({ tex, block, anchorLine }) {
      const [state, setState] = useState({ html: null, error: null });
      const source = String(tex == null ? '' : tex);
      const cls = block ? 'smb-math-block' : 'smb-math';
      useEffect(() => {
        let alive = true;
        // 换了一个公式（同一个座位上的组件被复用）就回到「先显示原文」那一态
        setState((prev) => (prev.html === null && prev.error === null ? prev : { html: null, error: null }));
        ensureMath().then((engine) => {
          if (!alive) return;
          try {
            // `strict: false`：KaTeX 默认会给「数学模式里的 CJK / 有歧义的写法」发 console 告警，
            // 而告警在浏览器套件里会被算成页面问题。内容层已经按确定性错误拦过一轮了，
            // 这里不再把告警升级成噪音。
            const html = engine.renderToString(source, { displayMode: !!block, throwOnError: true, strict: false });
            setState({ html, error: null });
          } catch (error) {
            setState({ html: null, error: String((error && error.message) || error) });
          }
        }, (error) => {
          if (alive) setState({ html: null, error: String((error && error.message) || error) });
        });
        return () => { alive = false; };
      }, [source, block]);
      // 排版落位（成功或降级）的信号：只给覆盖层做「重新量一遍」的触发器，不参与任何渲染判断。
      useEffect(() => {
        if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
        try {
          if (typeof Event === 'function') window.dispatchEvent(new Event('studymate:math-settled'));
        } catch (error) { /* 派发不出去不影响阅读 */ }
      }, [state.html, state.error]);
      const attrs = {
        className: cls,
        'data-tex': source,
        'data-line': anchorLine == null ? null : anchorLine,
      };
      if (state.html !== null) {
        return h(block ? 'div' : 'span', Object.assign({}, attrs, { dangerouslySetInnerHTML: { __html: state.html } }));
      }
      return h(block ? 'div' : 'span', attrs,
        source,
        state.error ? h('span', { className: 'smb-math__bad', role: 'status' }, '公式没排出来：' + state.error) : null);
    }

    /* 题库字段（题面 / 选项 / 参考答案 / 判分要点 / 解析）**只接数学式**这一件事：
       它们是纯文本字段，粗体/反引号/链接那套行内标记不在本票范围里——带进去就是行为变化。
       判据与正文同一份：`$…$` 行内、`$$…$$` 块级。 */
    const MATH_ONLY = /(\$\$[\s\S]+?\$\$|\$[^$\n]+\$)/g;

    function mathNodes(text, keyPrefix) {
      const out = [];
      const fromMathOnly = (chunk) => {
        chunk.split(MATH_ONLY).filter((part) => part !== '' && part != null).forEach((part) => {
          const key = keyPrefix + '-' + out.length;
          if (/^\$\$[\s\S]+\$\$$/.test(part)) out.push(h(MathSpan, { key, tex: part.slice(2, -2), block: true }));
          else if (/^\$[^$\n]+\$$/.test(part)) out.push(h(MathSpan, { key, tex: part.slice(1, -1) }));
          else out.push(part);
        });
      };
      // `\$` 是字面美元号（与正文 format.ts:1264 同口径），不参与 `$…$` 配对。
      String(text == null ? '' : text).split(/(\\\$)/).forEach((chunk) => {
        if (chunk === '') return;
        if (chunk === '\\$') out.push('$');
        else fromMathOnly(chunk);
      });
      return out;
    }

    /* 题库的整段字段按行渲染：``` 围栏内逐字保留、不参与 `$…$` 配对（与正文
       format.ts:693 的围栏同口径），围栏外仍走 mathNodes。 */
    const MATH_FENCE = /^\s*```/;

    function mathParagraphs(text, keyPrefix) {
      let fenced = false;
      return String(text == null ? '' : text).split('\n').map((line, index) => {
        const marker = MATH_FENCE.test(line);
        const literal = fenced || marker;
        if (marker) fenced = !fenced;
        return h('p', { key: keyPrefix + index }, literal ? line : mathNodes(line, keyPrefix + index));
      });
    }

    /* ── 行内标记 → React 节点 ────────────────────────────────────────────── */

    // 切分口径 `INLINE` 在「标注锚点 · 纯函数内核」那一节（与 inlinePlainText 共用；
    // 渲染与标注偏移必须逐字对齐，别在这里再定义一份）。

    // 只认完整名称；例如 model 不会误连到 models，带括号的函数名也可定位调用。
    function codeTermRanges(text, term) {
      const name = String(term || '').trim().replace(/\(\)$/, '');
      if (!name) return [];
      const word = (ch) => !!ch && /[\p{L}\p{N}_$]/u.test(ch);
      const ranges = [];
      for (let from = 0; from <= text.length - name.length;) {
        const at = text.indexOf(name, from);
        if (at < 0) break;
        const end = at + name.length;
        if ((!word(name[0]) || !word(text[at - 1]))
          && (!word(name[name.length - 1]) || !word(text[end]))) ranges.push([at, end]);
        from = end;
      }
      return ranges;
    }

    function codeReferenceFor(examples, term) {
      for (let i = (examples || []).length - 1; i >= 0; i--) {
        const block = examples[i];
        if (/^(?:term|sh|bash|shell|powershell)$/i.test(block.lang)) continue;
        const lines = String(block.code).split('\n');
        const hits = lines.map((text, index) => codeTermRanges(text, term).length ? index : -1).filter((i) => i >= 0);
        if (hits.length) return { block, term, hits };
      }
      return null;
    }

    function highlightedCode(text, term) {
      const nodes = [];
      let from = 0;
      codeTermRanges(text, term).forEach(([start, end]) => {
        nodes.push(text.slice(from, start), h('mark.smb-code-match', { key: start }, text.slice(start, end)));
        from = end;
      });
      nodes.push(text.slice(from));
      return nodes;
    }

    function CodePeek({ focus, onDismiss, onJump }) {
      const panelRef = useRef(null);
      const close = () => {
        onDismiss(null);
        focus.anchor.focus({ preventScroll: true });
      };
      (React.useLayoutEffect || useEffect)(() => {
        const panel = panelRef.current;
        const anchor = focus.anchor;
        if (!panel || !anchor.isConnected) return undefined;

        if (typeof panel.showPopover === 'function') {
          panel.setAttribute('popover', 'manual');
          panel.showPopover();
        }
        const place = () => {
          const margin = 8;
          const rect = anchor.getBoundingClientRect();
          const { width, height } = panel.getBoundingClientRect();
          const below = rect.bottom + margin;
          const above = rect.top - margin - height;
          const top = below + height <= window.innerHeight - margin || above < margin ? below : above;
          panel.style.left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)) + 'px';
          panel.style.top = Math.max(margin, Math.min(top, window.innerHeight - height - margin)) + 'px';
          panel.style.visibility = 'visible';
        };
        const onPointerDown = (event) => {
          if (!panel.contains(event.target) && !anchor.contains(event.target)) close();
        };
        const onEscape = (event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          close();
        };
        place();
        panel.focus({ preventScroll: true });
        document.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('keydown', onEscape, true);
        document.addEventListener('scroll', place, true);
        window.addEventListener('resize', place);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          window.removeEventListener('keydown', onEscape, true);
          document.removeEventListener('scroll', place, true);
          window.removeEventListener('resize', place);
          if (typeof panel.hidePopover === 'function') panel.hidePopover();
        };
      }, [focus, onDismiss]);

      const lines = String(focus.block.code).split('\n');
      const visible = new Set();
      focus.hits.forEach((at) => {
        for (let i = Math.max(0, at - 2); i <= Math.min(lines.length - 1, at + 2); i++) visible.add(i);
      });
      let previous = -1;
      const rows = [...visible].sort((a, b) => a - b).map((at) => {
        const gap = previous >= 0 && at > previous + 1;
        previous = at;
        return h(React.Fragment, { key: at },
          gap ? h('span.smb-code-peek__line', { 'aria-hidden': 'true' }, '…') : null,
          h('span.smb-code-peek__line', null,
            h('span.smb-code-peek__no', { 'aria-hidden': 'true', 'data-no': at + 1 }),
            h('span', null, highlightedCode(lines[at], focus.term))));
      });
      return h('aside.smb-code-peek', { ref: panelRef, role: 'dialog', tabIndex: -1, 'data-proto': 'code-peek', 'aria-label': focus.term + ' 相关代码' },
        h('div.smb-code-peek__head', null,
          h('b', null, focus.term + ' · ' + (focus.block.lang || 'text')),
          h('span.smb-spacer'),
          h('button.smb-btn', { type: 'button', onClick: () => onJump(focus) }, '查看完整代码'),
          h('button.smb-btn', { type: 'button', onClick: close, 'aria-label': '关闭相关代码' }, '关闭')),
        h('pre', null, h('code', null, rows)));
    }

    function inlineNodes(text, keyPrefix, codeCtx = null) {
      const out = [];
      const parts = String(text == null ? '' : text).split(INLINE).filter((p) => p !== '' && p != null);
      parts.forEach((part, index) => {
        const key = keyPrefix + '-' + index;
        if (/^\*\*[^*]+\*\*$/.test(part)) out.push(h('strong', { key }, part.slice(2, -2)));
        else if (/^`[^`]+`$/.test(part)) {
          const text = part.slice(1, -1);
          const target = codeCtx ? codeReferenceFor(codeCtx.codeExamples, text) : null;
          const focused = codeCtx && codeCtx.codeFocus;
          const active = target && focused && focused.anchor && focused.origin === codeCtx.origin
            && focused.occurrence === key;
          out.push(target ? h('button.smb-code-ref', {
            key, type: 'button', 'data-proto': 'code-reference',
            'aria-label': '对照 ' + text + ' 的代码', 'aria-expanded': active ? 'true' : 'false',
            onClick: (event) => codeCtx.onCodeFocus(active ? null : {
              ...target, origin: codeCtx.origin, occurrence: key, anchor: event.currentTarget,
            }),
          }, h('code', null, text)) : h('code', { key }, text));
        }
        else if (/^\$[^$\n]+\$$/.test(part)) out.push(h(MathSpan, { key, tex: part.slice(1, -1) }));
        else {
          const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
          if (link) {
            const safe = safeHref(link[2]);
            out.push(safe
              ? h('a', { key, href: safe, target: '_blank', rel: 'noreferrer' }, link[1])
              : h('span', { key }, link[1]));
          }
          else out.push(part);
        }
      });
      return out;
    }

    /* ── 块 → React 元素 ──────────────────────────────────────────────────── */

    /**
     * `::: related` 里的**一条**：三种去向各一种元素（判据在 `relatedTarget`，上面与解析放在一起）。
     * `open` 拿不到时退成纯文字——开不了就别画成链接（例如 RESOURCES.md 那个 `ctx: {}` 的折叠块）。
     */
    function relatedItemNode(item, open, nodes) {
      const target = item.href ? relatedTarget(item.href, nodes) : { kind: 'missing' };
      if (target.kind === 'lesson' && open) {
        return h('button', {
          type: 'button',
          className: 'smb-related__link',
          'data-node': target.id,
          onClick: () => open(target.id),
        }, item.text);
      }
      if (target.kind === 'external') {
        const safe = safeHref(item.href);
        return safe ? h('a', { href: safe, target: '_blank', rel: 'noreferrer' }, item.text) : h('span', null, item.text);
      }
      return h('span', null, item.text);
    }

    function Block({ block, ctx }) {
      // 标注锚点（③）：每个**叶子块**的根元素挂 `data-line`（它在正文里的起始行号，见 parseBlocks）。
      // 划选捕获靠它认「这一段落在哪一块」，高亮覆盖层靠它把标段贴回正确的块。
      // 容器块（callout / practice）与 quiz 不挂：它们的行号属于内部块 / 不是正文。
      const line = block.line == null ? null : block.line;
      const codeCtx = ctx && ctx.onCodeFocus ? { ...ctx, origin: line } : null;
      switch (block.type) {
        case 'heading':
          return h(block.level >= 3 ? 'h3' : 'h2', { 'data-line': line }, inlineNodes(block.text, 'hd'));
        case 'para':
          return h('p', { 'data-line': line }, inlineNodes(block.text, 'para', codeCtx));
        case 'quote':
          return h('blockquote.smb-quote', { 'data-line': line }, inlineNodes(block.text, 'quote', codeCtx));
        case 'math':
          // 块级公式：类名与样式不动（`.smb-math-block` 是容器），内容交给同一个 MathSpan；
          // 公式是叶子块，行号挂在 MathSpan 的根元素上（它还要 `data-tex` 给文本 walker 用）
          return h(MathSpan, { tex: block.tex, block: true, anchorLine: line });
        case 'list': {
          // 条目可能是 `{ text, children }`（解析器产出），也可能还是裸字符串
          // （`::: resources` / `::: related` 那些老路径、以及外部喂进来的块）。
          // 两种都认：渲染层只取「这一条的文字」，有子列表就再挂一层。
          // 子列表的缩进交给 CSS 的 2 字符一层，这里**不写内联 padding**——层级缩进只有一个出处。
          const renderItems = (items, keyPrefix) => (items || []).map((item, i) => {
            // 空条目先判：`::: resources` 的老数据、外部喂进来的块里可能夹着 null/undefined，
            // 先取 `item.text` 会在渲染里抛 TypeError，整页跟着白屏。`== null` 只挡这两个，
            // 空字符串是合法的裸条目（老路径里就是空一行，渲染成空的 <li> 即可）。
            if (item == null) return null;
            const text = typeof item === 'string' ? item : item.text;
            const children = typeof item === 'string' ? null : item.children;
            return h('li', { key: keyPrefix + i },
              inlineNodes(text, keyPrefix + i, codeCtx),
              children
                ? h(children.ordered ? 'ol' : 'ul', null, renderItems(children.items, keyPrefix + i + '.'))
                : null);
          });
          return h(block.ordered ? 'ol' : 'ul', { 'data-line': line }, renderItems(block.items, 'li'));
        }
        case 'code': {
          // 三档行在渲染层按行首前缀判（#115）：`> ` 命令、`# ` 注释、其余输出。
          // 只加一个呈现用的类名，行的原文一字不动（前缀不删不重写、空白不动）。
          // 顶栏写语言标记（`term`、`js`…）：原来那支写死的终端块标题跟这一处渲染一起删了
          // ——`term` 本来就是语言标记本身，不必另起一个说法。
          const tier = (line) => (line.startsWith('> ') ? 'cmd' : (line.startsWith('# ') ? 'cmt' : 'out'));
          const lines = String(block.code).split('\n');
          const codeFocus = ctx && ctx.codeFocus && ctx.codeFocus.block.line === block.line ? ctx.codeFocus : null;
          const hits = new Set(codeFocus?.hits);
          // #116：`::: code` 的两个槽。`alt` 是**这一块的无障碍名字**——代码块不是图，不冒充
          // `role="img"`（那是 `::: svg` 的落法），用 `role="group"` + `aria-label`：读屏软件进
          // 这一块时会报出组名，长代码块的「一句话替代文字」因此读得到；围栏没有 alt，属性不加。
          // `caption` 落在**框内**、代码那一层下方（`.smb-code` 自己的框里），由 `inlineNodes`
          // 走行内语法；不编号——「图 N ·」是图的序列。
          // 两个槽都只由 `::: code` 产出（围栏解析出来的块没有这两个字段），所以围栏的呈现一字不变。
          return h('div', {
            className: 'smb-code',
            'data-line': line,
            role: block.alt ? 'group' : null,
            'aria-label': block.alt || null,
          },
            h('div', { className: 'smb-code__bar' },
              h('span', { className: 'smb-code__dots', 'aria-hidden': 'true' },
                h('span', { className: 'smb-code__dot' }),
                h('span', { className: 'smb-code__dot' }),
                h('span', { className: 'smb-code__dot' })),
              h('span', { className: 'smb-code__lang' }, block.lang || 'text')),
            h('div', { className: 'smb-code__body' },
              h('div', { className: 'smb-code__gutter', 'aria-hidden': 'true' },
                lines.map((_, i) => h('span', {
                  key: i, className: 'smb-code__ln' + (hits.has(i) ? ' smb-code__ln--match' : ''),
                }, String(i + 1)))),
              h('pre', null, h('code', null, lines.map((line, i) =>
                h('span', { key: i, className: 'smb-code__line smb-code__line--' + tier(line)
                  + (hits.has(i) ? ' smb-code__line--match' : '') },
                  codeFocus ? highlightedCode(line, codeFocus.term) : line))))),
            block.caption
              ? h('p', { className: 'smb-code__caption' }, inlineNodes(block.caption, 'codecap'))
              : null);
        }
        case 'table':
          return h('div', { className: 'smb-table-wrap', 'data-line': line },
            h('table', { className: 'smb-table' },
              h('thead', null, h('tr', null, block.head.map((cell, i) => h('th', { key: i }, inlineNodes(cell, 'th-' + i, codeCtx))))),
              h('tbody', null, block.rows.map((row, r) => h('tr', { key: r },
                row.map((cell, c) => h('td', { key: c }, inlineNodes(cell, 'td-' + r + '-' + c, codeCtx))))))));
        case 'figure': {
          const caption = block.caption
            ? h('figcaption', null, block.figureNo ? h('b', null, '图 ' + block.figureNo + ' · ') : null, inlineNodes(block.caption, 'cap'))
            : null;
          if (block.kind === 'figure') {
            const src = assetUrl((ctx.subject && ctx.subject.slug) || '', (ctx.node && ctx.node.lesson) || '', block.src);
            return h('figure', { className: 'smb-figure', 'data-line': line },
              h('div', { className: 'smb-figure__frame' },
                h('img', { src, alt: block.alt, loading: 'lazy' })),
              caption);
          }
          // SVG 原样透传：内容文件里唯一允许写标签的地方，来源是仓库内容而非用户输入
          return h('figure', { className: 'smb-figure', 'data-line': line },
            h('div', { className: 'smb-figure__frame', role: 'img', 'aria-label': block.alt || block.caption || '配图' }),
            caption);
        }
        case 'callout':
          return h('div', { className: 'smb-note' + (block.tone === 'warn' ? ' smb-note--warn' : block.tone === 'tip' ? ' smb-note--brand' : '') },
            h('div', null,
              block.title ? h('b', null, block.title) : null,
              h('div', null, h(Blocks, { blocks: block.blocks, ctx }))));
        case 'practice':
          return h('section', { className: 'smb-practice' },
            h('div', { className: 'smb-practice__head' }, block.title || block.kind, h('span', null, block.kind)),
            h('div', { className: 'smb-practice__body' }, h(Blocks, { blocks: block.blocks, ctx })));
        case 'resources':
          return h('section', { className: 'smb-note smb-note--brand', 'data-line': line },
            h('div', null,
              h('b', null, '参考资源'),
              h('ul', { style: { margin: '4px 0 0', paddingLeft: '1.2em' } }, block.items.map((item, i) => {
                const safe = safeHref(item.href);
                return h('li', { key: i },
                  safe ? h('a', { href: safe, target: '_blank', rel: 'noreferrer' }, item.text) : h('span', null, item.text),
                  item.note ? h('span', { className: 'smb-meta' }, ' · ' + item.note) : null);
              }))));
        /* #202：`related` 的条目按去向分三支渲染（判据在 `relatedTarget`，只看 href 与本科目的
           节点清单）：外链照旧开新窗口、本科目里真有的那一课就地打开（`ctx.openLesson` = 左栏
           节点树那条 `onLesson`）、认不出来的那条**不给链接**只留文字。第三种是刻意的：写错的
           相对路径渲染成 `<a>` 就是一个点了没反应的新窗口（学生那边看着像死页）。
           站内那一支用 `<button>` 而不是 `<a href>`：它没有可打开的地址，路由也不新增
           （渲染成 `<a>` 还会被打开器当成外链、键盘顺序也走不到 `goLesson`）。 */
        case 'related': {
          const open = ctx.openLesson;
          const nodes = (ctx.subject && ctx.subject.nodes) || [];
          return h('div', { className: 'smb-note', 'data-line': line },
            h('div', null, h('ul', { style: { margin: 0, paddingLeft: '1.2em' } }, block.items.map((item, i) => h('li', { key: i },
              relatedItemNode(item, open, nodes))))));
        }
        case 'quiz':
          return ctx.renderAnchor ? ctx.renderAnchor(block) : null;
        default:
          return h('div', { className: 'smb-note smb-note--warn', 'data-line': line },
            h('div', null, h('b', null, '这个块阅读端还不认识：' + block.name), h('div', null, block.text)));
      }
    }

    /**
     * SVG 块先经白名单清洗（标签 / 事件属性 / 危险协议），再把清洗后的字符串贴进图框。
     * 单独抽出来是因为 React 不允许在 createElement 里塞裸 HTML 字符串。
     */
    function SvgFrame({ svg, label }) {
      const ref = useRef(null);
      useEffect(() => {
        if (ref.current) ref.current.innerHTML = sanitizeSvgMarkup(svg);
      }, [svg]);
      return h('div', { className: 'smb-figure__frame', role: 'img', 'aria-label': label, ref });
    }

    function Blocks({ blocks, ctx }) {
      // 每个小节独立扫描，关联当前段落前最近且含该名称的代码示例。
      const examples = ((ctx && ctx.codeExamples) || []).slice();
      return h(React.Fragment, null, blocks.map((block, i) => {
        if (block.type === 'figure' && block.kind === 'svg') {
          return h('figure', { className: 'smb-figure', key: i, 'data-line': block.line == null ? null : block.line },
            h(SvgFrame, { svg: block.svg, label: block.alt || block.caption || '配图' }),
            block.caption ? h('figcaption', null, block.figureNo ? h('b', null, '图 ' + block.figureNo + ' · ') : null, inlineNodes(block.caption, 'cap')) : null);
        }
        if (block.type === 'code') examples.push(block);
        return h(Block, { block, ctx: Object.assign({}, ctx, { codeExamples: examples.slice() }), key: i });
      }));
    }

    /* ═══════════════════════════════════════════════════════════════════════
       锚点四态与判分
       目标态规格 §4.4：锚点定位分 resolved / stale / ambiguous / missing 四态，
       多匹配**绝不静默取第一个**；非 resolved 时判分入口关闭。
       ═══════════════════════════════════════════════════════════════════════ */

    const STATE_TEXT = {
      resolved: '锚点已对上',
      stale: '锚点与题库键只差空白',
      ambiguous: '一个锚点对上了多个题库键',
      missing: '题库里没有这道题',
    };
    const STATE_NOTE = {
      resolved: '',
      stale: '正文里的锚点文字与题库键不完全一致，要人来确认；确认前不判分。',
      ambiguous: '同一段正文下有多个题库键都能对上，选一个才算数。',
      missing: '正文里声明了这个锚点，题库里却没有对应的题，只能标记「这道题缺了」。',
    };
    const letter = (i) => String.fromCharCode(65 + i);
    /* 题型词表：与 schemas/question.schema.json 的 kind.enum 逐字一致（纯函数域的权威是
       lib/core/rules.ts 的 QUESTION_KINDS，这里只是阅读端按题型选渲染分支）。
       旧题库不写 kind，按字段推断——与 lib/core/rules.ts 的 inferQuestionKind 同一口径。 */
    const QUESTION_KINDS = ['客观题', '预测验证', '开放题', '交付物'];
    function questionKind(item) {
      // 显式写了 kind：在词表里直通（与 core 的 questionKindProblem 上游检查同一步）。
      if (typeof item.kind === 'string' && QUESTION_KINDS.indexOf(item.kind) >= 0) return item.kind;
      // 旧题库不写 kind：推断判据与 lib/core/rules.ts 的 inferQuestionKind **逐字同构**——
      // 只看字段是否存在（不看值类型），客观/开放两组字段同时出现是形状冲突，返回 null 不猜；
      // 推不出来也返回 null。阅读端零构建、逐字发货，运行期引不到 core TS，这份是镜像；两端
      // 一致性由 scripts/tests/test_client_question_kind.mjs 逐 case 对账钉住。
      const choice = Object.hasOwn(item, 'opts') || Object.hasOwn(item, 'ans');
      const open = Object.hasOwn(item, 'answer') || Object.hasOwn(item, 'criteria');
      if (choice && open) return null; // 两组字段同时出现：形状冲突，不替它选一边
      if (choice) return '客观题';
      if (open) return '开放题';
      return null;
    }

    /* ═══════════════════════════════════════════════════════════════════════
       阅读位置三级恢复 · 纯函数内核
       目标态规格 §4.4：捕获 `{sectionOffset, scrollTop, progress}`，恢复按
       section → offset → progress 三级降级（对齐 F4）。

       ⚠️ 这一段里**只有纯数学**：不碰 DOM、不碰存储，所以能脱离浏览器单测
       （`scripts/tests/test_client_reading_position.mjs`）。改这里时别顺手加 DOM 调用——
       那会把唯一能确定性验证的一半拖进「只能靠人眼看」的境地。
       两个标记之间就是内核，测试按这两个标记切出来。
       ═══════════════════════════════════════════════════════════════════════ */

    /* -- STUDY_POSITION_KERNEL_START -- */

    /* 三级降级的三个名字：section 最准（正文改过也跟得住），offset 是绝对像素，
       progress 是比例——越往后越不耐改动，所以按这个次序退。 */
    const POSITION_TIERS = ['section', 'offset', 'progress'];

    /** 判断 canvas 的类属。 */
    function isPositiveNumber(value) {
      return typeof value === 'number' && isFinite(value) && value > 0;
    }

    /**
     * 滚动区的容差参数。判断「是不是同一段」用比例而不是像素——缩放与字体大小都会
     * 改像素值，比例不会。
     */
    function positiveOr(value, fallback) {
      return isPositiveNumber(value) ? value : fallback;
    }

    /**
     * 按量好的小节几何挑一个「最靠上那个还露着的小节」，返回它在**候选数组里**的下标。
     * 可见范围（`viewportTop` / `viewport`）由调用方给，所以这个函数不依赖任何 DOM 概念，
     * 也不要在这里读 DOM——「当前读到哪一节」的判定就是这一处。
     *
     * 极短的小节（不足一屏的一半）自己撑不起一屏，跳过它，否则它们会在滚动时互相抢
     * `aria-current`；这与只有一个短小节时仍取它的兜底并不冲突（兜底在最后一行）。
     *
     * @param {{index: number, id: string, top: number, bottom: number}[]} sections
     *   元素坐标一律在**滚动区坐标系**里（`top` 是相对滚动区上边缘的距离）
     * @param {number} viewportTop 判断「读到哪」的那条线：正文实际可见范围的上边缘
     * @param {number} viewport 正文实际可见范围的高度
     */
    function topmostSectionIndex(sections, viewportTop, viewport) {
      const list = sections || [];
      if (!list.length) return -1;
      const probe = (typeof viewportTop === 'number' && isFinite(viewportTop)) ? viewportTop : 0;
      const height = positiveOr(viewport, 1);
      let found = -1;
      for (let i = 0; i < list.length; i++) {
        const section = list[i];
        // 极短的小节（不足可见高度的一半）自己撑不起一屏，跳过它才不会在滚动时抖
        if (section.bottom - section.top < height / 2) continue;
        if (section.top <= probe + 1) found = i;
      }
      if (found >= 0) return found;
      // 一个小节都还没到顶（比如刚进页面）：取第一个露头的
      for (let i = 0; i < list.length; i++) if (list[i].bottom > probe) return i;
      return 0;
    }

    /**
     * 把存下来的位置换算成**这次上屏该滚到哪儿**，并说清是哪一级兜住的。
     *
     * 三级逐级退：
     *   1. `section`：按 `id` 找同一个小节——小节被挪动过也跟得住，正文改动的首选；
     *   2. `offset`：存下来的绝对 `scrollTop`——小节找不到时的一根锚；
     *   3. `progress`：存下来的比例 × 新的可滚高度——正文加长或缩短时的最后一根锚。
     *
     * @param {{sectionId?: string, offset?: number, scrollTop?: number, progress?: number}} saved
     * @param {{index: number, id: string, top: number, bottom: number}[]} sections
     *   这次上屏量到的小节几何（`top`/`bottom` 都在滚动区坐标系里）
     * @param {number} maxScroll 这次上屏可滚的最大距离
     * @returns {{tier: string, top: number, aim: number, section: number}}
     *   `top` 是**当下这个可滚范围里**的落点（夹在 `[0, maxScroll]`，拿去赋给 `scrollTop`）；
     *   `aim` 是夹之前那个**意图位置**。「恢复到位没有」只能拿 `aim` 比：首帧正文可能只有
     *   一屏，`top` 会被夹成 0，拿它比就成了「已经到位」（#214）。
     */
    function resolveReadingTargets(saved, sections, maxScroll) {
      const list = sections || [];
      const limit = positiveOr(maxScroll, 0) > 0 ? Math.max(0, maxScroll) : 0;
      const source = saved || {};
      const wantId = source.sectionId == null ? '' : String(source.sectionId);
      const offset = (typeof source.offset === 'number' && isFinite(source.offset)) ? Math.max(0, source.offset) : 0;

      const steps = [];
      if (wantId) {
        const at = list.findIndex((section) => section && String(section.id) === wantId);
        if (at >= 0) {
          const section = list[at];
          // 小节自己也会长：存下来的段内偏移最多到这一节的末尾，不能溢到下一节去
          const within = Math.min(offset, Math.max(0, section.bottom - section.top));
          steps.push({ tier: 'section', section: at, top: section.top + within });
        }
      }
      if (isPositiveNumber(source.scrollTop)) steps.push({ tier: 'offset', section: -1, top: source.scrollTop });
      if (typeof source.progress === 'number' && isFinite(source.progress) && source.progress > 0) {
        steps.push({
          tier: 'progress', section: -1,
          top: Math.min(1, source.progress) * limit,
        });
      }

      for (const step of steps) {
        if (!isFinite(step.top)) continue;             // 这一级没有量到可用几何，退下一级
        const aim = Math.max(0, step.top);
        return { tier: step.tier, top: Math.max(0, Math.min(limit, aim)), aim, section: step.section };
      }
      return { tier: '', top: 0, aim: 0, section: -1 };
    }

    /**
     * 从一次量到的几何里算出要存下来的三元组。`offset` 是**段内**偏移（滚到这一节顶端
     * 时是 0），所以小节被挪动过也还原得回去；`progress` 是整篇的比例，改长了还落得回
     * 相近的位置。`sectionId` 按 id 存而不是按下标存——插入一节不会让所有位置串位。
     *
     * @param {{index: number, id: string, top: number, bottom: number}[]} sections
     * @param {number} scrollTop
     * @param {number} maxScroll
     */
    function readingPositionOf(sections, scrollTop, maxScroll) {
      const list = sections || [];
      const top = (typeof scrollTop === 'number' && isFinite(scrollTop)) ? Math.max(0, scrollTop) : 0;
      const limit = positiveOr(maxScroll, 0) > 0 ? Math.max(0, maxScroll) : 0;
      const at = topmostSectionIndex(list, top, 0);
      const section = at >= 0 ? list[at] : null;
      const within = section ? Math.min(Math.max(0, top - section.top), Math.max(0, section.bottom - section.top)) : 0;
      return {
        sectionId: section ? String(section.id) : '',
        offset: within,
        scrollTop: top,
        progress: limit > 0 ? Math.min(1, Math.max(0, top / limit)) : 0,
      };
    }

    /**
     * 恢复到位没有。
     *
     * 判据只有一条：**滚动位置离目标够近**（±24px）。目标要拿 `aim`（夹之前那个），不能拿
     * `top`——首帧正文往往只有一屏，`top` 被夹到 `maxScroll` 附近甚至 0，拿它比就成了
     * 「已经到位」，恢复当场收尾、停在顶部（#214 报的就是这个）。
     *
     * `wait`：这一帧还不能下结论，调用方给的两个理由——
     *   · 正文这一帧比上一帧高/矮（图与公式刚上屏，几何还在变）；
     *   · 存下来的绝对像素还没被正文撑到（正文比上次读的时候短，说明还没长全）。
     * 两种都是「等它长起来再算」，不是「到位」。空转有上限：调用方给 40 帧与 1500ms 两道，
     * 目标比整篇还远（正文被真改短了）时就靠这个上限收尾，停在已经滚到的地方，不回顶部。
     */
    function readingPositionSettled(aim, scrollTop, wait) {
      if (wait) return false;
      const target = (typeof aim === 'number' && isFinite(aim)) ? aim : 0;
      const at = (typeof scrollTop === 'number' && isFinite(scrollTop)) ? scrollTop : 0;
      return Math.abs(at - target) <= 24;
    }

    /* -- STUDY_POSITION_KERNEL_END -- */

    /* ── 阅读位置：捕获与恢复（规格 §4.4 / #76）─────────────────────────────
       位置**只住在浏览器本地偏好里**——与栏宽同一类东西，不写进学习工作区（那是学习内容的
       落点）。键名跟着 `studymate.panes.v1` 的命名走，一篇文章一条。

       恢复是**三级降级**（section → offset → progress）：正文改过、锚点漂了的时候逐级退，
       而不是直接回到顶部。三级各自怎么算、怎么退，都在上面的纯函数内核里；这一段只负责
       量 DOM、读写偏好、以及「什么时候可以下结论」。

       为什么不挂 beforeunload：帧内换视图（跳去提问、开搜索）时组件**不卸载**，靠
       `beforeunload` 根本抓不到那一下。所以改成滚动时就捕获（rAF 合并 + 停手后落盘），
       切视图/卸载时再补一次 flush——两条路都不依赖页面关闭。

       面板里的定时器：rAF 被屏蔽时退回 `setTimeout`（宿主对客户端 timer 有意见，
       但 `setTimeout` 在本文件里本来就在用，见栏宽的合并写入）。 */

    const POSITION_KEY = 'studymate.reading.v1';

    /** 宿主给的那套 rAF 不一定在（headless / 特殊预设），退回宏任务，别让恢复整条断掉。 */
    const raf = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16));
    const cancelRaf = (id) => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
      else clearTimeout(id);
    };

    /**
     * 一个节点存一条。读不出来（没存过 / 无痕里抛 / 坏值）就当作没有——**不抛**，
     * 读不了位置不该把整页阅读端带崩。
     */
    function readReadingPosition(nodeKey) {
      if (!nodeKey) return null;
      try {
        const raw = JSON.parse(window.localStorage.getItem(POSITION_KEY) || 'null');
        if (!raw || typeof raw !== 'object') return null;
        const one = raw[nodeKey];
        return (one && typeof one === 'object') ? one : null;
      } catch (error) { return null; }
    }

    /** 写回整张表：一条一条 `setItem` 会让键越堆越多，也不好在 DevTools 里读。 */
    function writeReadingPosition(nodeKey, value) {
      if (!nodeKey) return;
      try {
        const raw = JSON.parse(window.localStorage.getItem(POSITION_KEY) || 'null');
        const table = (raw && typeof raw === 'object') ? raw : {};
        table[nodeKey] = { sectionId: value.sectionId, offset: value.offset, scrollTop: value.scrollTop, progress: value.progress };
        window.localStorage.setItem(POSITION_KEY, JSON.stringify(table));
      } catch (error) { /* 存不下就算了：下次进这一课就从头读 */ }
    }

    /**
     * 量这一次上屏的小节几何与可滚范围。
     * `fresh` 为真时重新取一次正文容器（恢复时用）；否则沿用上一次那份引用，省一次查询。
     */
    function measureReadingScroller(scroller, fresh, within) {
      if (!scroller) return null;
      let doc = within;
      if (!doc || fresh || !doc.isConnected) {
        doc = scroller.querySelector('.smb-doc') || scroller.firstElementChild;
      }
      const frame = scroller.getBoundingClientRect();
      const viewport = Math.max(0, frame.height);
      const sections = [];
      for (const el of scroller.querySelectorAll('[data-section]')) {
        // 元素坐标 → 滚动区坐标：两边量到的都是视口坐标，减掉滚动区上边缘就换算过去了
        const rect = el.getBoundingClientRect();
        sections.push({
          index: Number(el.dataset.section) || 0,
          id: el.id || '',
          top: rect.top - frame.top + scroller.scrollTop,
          bottom: rect.bottom - frame.top + scroller.scrollTop,
        });
      }
      sections.sort((a, b) => a.index - b.index);
      return { sections, maxScroll: Math.max(0, scroller.scrollHeight - scroller.clientHeight), top: frame.top, viewport, doc };
    }

    /**
     * 阅读位置：捕获 + 三级降级恢复。[#76]
     *
     * @returns {{bodyRef: object, section: number, setSection: Function}}
     *   `bodyRef` 挂在 `.smb-center__body` 上（那是三栏里唯一属于正文的滚动区）；
     *   `section` 是当前读到哪一节，目录条拿它点 `aria-current`。
     */
    function useReadingPosition(nodeKey, lesson) {
      const scrollerRef = useRef(null);
      const bodyRef = useRef(null);
      const [section, setSection] = useState(0);

      // 捕获侧与恢复侧要的东西全在 ref 里：滚动监听只装一次，回调里读 ref，
      // 免得每次渲染都重装监听（重装会漏事件，也会把上一次的落盘时机弄丢）
      const lastRef = useRef(null);
      const pendingRef = useRef(0);
      const canFlushRef = useRef(true);
      const restoreRef = useRef({
        done: true,
        attempts: 0,
        frame: 0,
        startedAt: 0,
        height: null,          // 上一帧量到的 maxScroll：用来判「正文还在长」
        programmatic: false,
      });

      const flush = useCallback(() => {
        if (pendingRef.current) { cancelRaf(pendingRef.current); pendingRef.current = 0; }
        const scroller = scrollerRef.current;
        const last = lastRef.current;
        // 卸载后再落盘会把位置写脏（滚动区已经不是原来那一个），用 canFlush 拦住
        if (!scroller || !last || !canFlushRef.current) return;
        if (!last.sections.length && !last.scrollTop) return;
        const at = readingPositionOf(last.sections, scroller.scrollTop, last.maxScroll);
        const before = last.saved;
        if (before && before.sectionId === at.sectionId && before.offset === at.offset
          && before.scrollTop === at.scrollTop && before.progress === at.progress) return;   // 没动过就别写盘
        last.saved = at;
        writeReadingPosition(nodeKey, at);
      }, [nodeKey]);

      /**
       * 一次滚动事件：**就地量**（量晚了拿到的 `scrollTop` 已经是滚完之后的值，存下来会
       * 偏出一次滚动），再合并到一帧之后写盘——一次滚动会来几十个事件，每个都写一遍
       * 本地偏好会卡。
       */
      const capture = useCallback(() => {
        const scroller = scrollerRef.current;
        if (!scroller) return;
        const before = lastRef.current;
        const now = measureReadingScroller(scroller, false, before && before.doc);
        if (!now) return;
        lastRef.current = now;
        if (pendingRef.current) cancelRaf(pendingRef.current);
        pendingRef.current = raf(() => { pendingRef.current = 0; flush(); });
      }, [flush]);

      // 恢复：滚到目标；没落到位就等一帧再来一次——正文里的图与公式会把高度撑起来，
      // 只做一次的话首帧量到的几何是矮的，位置会落在半路。
      const applyRestore = useCallback(() => {
        const scroller = scrollerRef.current;
        const run = restoreRef.current;
        if (!scroller || run.done) return;
        // 兜底：别跟一篇一直在长的正文较劲，超时就停下（停在已经滚到的地方，不回顶部）
        if (Date.now() - run.startedAt > 1500) { run.done = true; return; }
        const now = measureReadingScroller(scroller, true, null);
        if (!now) { run.done = true; return; }
        lastRef.current = now;                       // 捕获侧也拿它当基线，省一次查询
        const saved = readReadingPosition(nodeKey) || {};
        const at = resolveReadingTargets(saved, now.sections, now.maxScroll);
        if (!at.tier) { run.done = true; return; }
        // 这一帧的正文比上一帧高/矮（图与公式刚上屏）= 几何还在变，这一帧不作数。
        // 第一帧 `run.height` 是 null，一律算「在变」——刚上屏那一帧的几何从来不可信，
        // 就是它把目标夹成 0、判成「已到位」，于是停在顶部（#214）。
        const growing = run.height !== now.maxScroll;
        run.height = now.maxScroll;
        // 存下来的绝对像素比当下能滚的还远：正文还没长到上次读到的地方（图没上屏完），
        // 这时落点是被夹过的，不算到位——继续等，别在那儿收尾。
        const short = typeof saved.scrollTop === 'number' && isFinite(saved.scrollTop)
          && saved.scrollTop > now.maxScroll + 24;
        if (readingPositionSettled(at.aim, scroller.scrollTop, growing || short)) { run.done = true; return; }
        // 定位用 instant：`.smb-center__body` 的 `scroll-behavior: smooth` 会让每次重试
        // 都从当前位置再滑一段，几次下来位置就飘了
        run.programmatic = true;
        scroller.scrollTop = at.top;
        run.attempts += 1;
        // 滚动区的可见上边缘 = 正文的可见上边缘。顶部那条（课件标题 + 小节跳转）**不在
        // 滚动区里**（#89 把它从 sticky 的小节条并进了 `.smb-center__head`），所以量到的
        // 小节坐标就是正文自己的坐标，没有再叠一层浮层高度。
        setSection(topmostSectionIndex(now.sections, scroller.scrollTop, now.viewport));
        if (run.attempts < 40) run.frame = raf(applyRestore);
        else run.done = true;
      }, [nodeKey]);

      const attach = useCallback((node) => {
        scrollerRef.current = node;
        if (node) { bodyRef.current = node; return; }
        // 卸载：停掉重试，把当下这一处位置补写一次，再回收这一篇的进度
        const run = restoreRef.current;
        if (run.frame) cancelRaf(run.frame);
        run.frame = 0;
        run.done = true;
        flush();
        canFlushRef.current = false;
        bodyRef.current = null;
        pendingRef.current = 0;
      }, [flush]);

      /**
       * 滚动区尺寸变了（右栏滑出/收起、拖栏宽、窗口缩放）就地重新锚一次。
       * 这不是「恢复」的重复：换宽度会让正文重排，`scrollTop` 停在同一像素上会挪出好几段，
       * 学生点一下题目标记回来就找不到刚才那段了。整篇只有一处位置来源，所以从
       * `resolveReadingTargets` 拿目标，不另写一套。
       */
      const reflow = useCallback(() => {
        const scroller = scrollerRef.current;
        const last = lastRef.current;
        if (!scroller || !last) return;
        const now = measureReadingScroller(scroller, true, null);
        if (!now) return;
        if (now.maxScroll === last.maxScroll) { lastRef.current = now; return; }   // 高度没变 = 没重排
        const at = resolveReadingTargets(last.saved || {}, now.sections, now.maxScroll);
        lastRef.current = now;
        if (!at.tier) return;
        restoreRef.current.programmatic = true;
        scroller.scrollTop = at.top;
        setSection(topmostSectionIndex(now.sections, scroller.scrollTop, now.viewport));
      }, []);

      useEffect(() => {
        if (!nodeKey || !lesson) return undefined;
        canFlushRef.current = true;
        return () => {
          const run = restoreRef.current;
          if (run.frame) cancelRaf(run.frame);
          run.frame = 0;
          run.done = true;
          flush();
        };
      }, [nodeKey, lesson, flush]);

      // 监听装在正文那个滚动区上而不是 window：右栏展开会改中间栏宽度，但滚动只在正文区发生。
      // 同时挂一份到 window 的捕获阶段：宿主若在哪一层吞掉滚动事件，这里还拿得到。
      useEffect(() => {
        const scroller = scrollerRef.current;
        if (!scroller) return undefined;
        const onScroll = () => {
          const run = restoreRef.current;
          if (run.programmatic) { run.programmatic = false; return; }   // 恢复自己滚的那一下不算学生的动作
          capture();
        };
        scroller.addEventListener('scroll', onScroll, { passive: true });
        window.addEventListener('scroll', onScroll, { passive: true, capture: true });
        // 换宽度 → 正文重排 → 同一像素会落到别的小节上，所以尺寸一变就重新锚一次
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(reflow) : null;
        if (observer) observer.observe(scroller);
        return () => {
          scroller.removeEventListener('scroll', onScroll);
          window.removeEventListener('scroll', onScroll, { capture: true });
          if (observer) observer.disconnect();
        };
      }, [nodeKey, lesson, capture, reflow]);

      // 上屏后从本地偏好里恢复。滚动时捕获的那一份只是「上屏那一刻的量」，
      // 所以进这一篇的第一帧要多量一次——正文里的小节几何是渲染之后才有的。
      useEffect(() => {
        const scroller = scrollerRef.current;
        if (!scroller || !lesson) return undefined;
        const run = restoreRef.current;
        run.done = false;
        run.attempts = 0;
        run.startedAt = Date.now();
        run.height = null;
        run.frame = raf(applyRestore);
        return () => {
          if (run.frame) cancelRaf(run.frame);
          run.frame = 0;
          run.done = true;
        };
      }, [nodeKey, lesson, applyRestore]);

      /**
       * 当前阅读位置的只读读数，挂成 DOM 属性。
       * 位置是「滚动/切视图那一瞬间才成立」的东西，肉眼与截图都看不出对错，所以给浏览器
       * 套件留一个能读的出口（`scripts/tests/browser/reading_position_test.mjs`）。
       * 它**不参与排版**（挂在 `hidden` 上），也不是给学生看的控件。
       */
      const mdAttrs = useCallback(() => {
        const scroller = scrollerRef.current;
        const last = lastRef.current;
        if (!scroller || !last) return ' data-section-offset="0" data-top="0"';
        const at = readingPositionOf(last.sections, scroller.scrollTop, last.maxScroll);
        return ' data-section-offset="' + Math.round(at.offset) + '" data-top="' + Math.round(scroller.scrollTop) + '"';
      }, []);

      return { bodyRef, section, attach, mdAttrs };
    }

    /* ═══════════════════════════════════════════════════════════════════════
       阅读端本体
       ═══════════════════════════════════════════════════════════════════════ */

    const TIERS = ['未开始', '学习中', '已学完'];

    const READER_NS = '@yunmiao/studymate/reader';
    const READER_ZH = {
      learning: '学习', home: '学习工作台',
      home_hint: '没有待复习队列，也没有今天该刷多少题的排期——接着上次那个节点往下读就行。',
      start: '从这里开始', resume: '接着上次', no_nodes: '{name} 还没有节点。',
      not_started: '未开始', studying: '学习中', done: '已学完',
      progress: '已学完 {done} / {total}', subject_progress: '{name} 已学完 {done} / {total}',
      start_reading: '开始读 →', continue_reading: '继续读 →', no_lesson: '还没有课件',
      levels: '{n} 层', subjects: '科目', subject_count: '{n} 门', no_subjects: '还没有科目。',
      finished_subjects: '已学完的 {n} 门', collapse: '收起', expand: '展开',
      unreadable_one: '有一门科目读不了', unreadable_many: '有 {n} 门科目读不了', retry: '重试',
      empty_workspace: '这个学习工作区里还没有科目。',
      loading_workspace: '正在读学习工作区…', workspace_error: '读不到学习工作区',
      missing_lesson: '这个节点还没有课件内容文件。', progress_notes: '进度笔记',
      course: '课程', read_only: '只读 · {name}', open_learning: '在学习端打开',
      reference_empty: '这个节点还没有课件内容文件，笔记里先只显示节点本身。',
      reference_missing: '课程引用已失效',
      reference_reason: '这条引用指向的课件不在当前学习工作区里（工作区、科目或节点对不上）。',
      reference_hint: '不会按标题猜一课；可以从左栏重新引用。',
      lesson_number: '{name} · 第 {n} 课', objective: '本节目标：',
      switch_learning: '切换到学习', switch_notes: '切换到无界笔记',
      back_learning: '回到学习', open_notes: '打开无界笔记', back_home: '回主页',
      notes: '无界笔记', location: '位置', search: '搜索', search_hint: '搜索（⌘K）',
      render_error: '阅读端这一屏没渲染出来',
      unknown_course: '未知课程',
      motion_hint: '动效档位（只影响本机，记在浏览器本地偏好里）', motion: '动效档位',
      motion_auto: '动效：跟随系统', motion_full: '动效：全', motion_reduced: '动效：减弱', motion_off: '动效：关',
      font_hint: '字号档位（只影响本机，记在浏览器本地偏好里）', font: '字号档位',
      font_standard: '字号：标准', font_medium: '字号：中', font_large: '字号：大', font_xlarge: '字号：特大',
    };
    const READER_EN = {
      learning: 'Learning', home: 'Learning workspace',
      home_hint: 'No review queue or daily question quota — continue reading where you left off.',
      start: 'Start here', resume: 'Continue where you left off', no_nodes: '{name} has no nodes yet.',
      not_started: 'Not started', studying: 'In progress', done: 'Completed',
      progress: 'Completed {done} / {total}', subject_progress: '{name}: completed {done} / {total}',
      start_reading: 'Start reading →', continue_reading: 'Continue reading →', no_lesson: 'No lesson yet',
      levels: '{n} levels', subjects: 'Subjects', subject_count: '{n} subjects', no_subjects: 'No subjects yet.',
      finished_subjects: '{n} completed subjects', collapse: 'Collapse', expand: 'Expand',
      unreadable_one: 'One subject could not be read', unreadable_many: '{n} subjects could not be read', retry: 'Retry',
      empty_workspace: 'This learning workspace has no subjects yet.',
      loading_workspace: 'Reading the learning workspace…', workspace_error: 'Could not read the learning workspace',
      missing_lesson: 'This node has no lesson content file yet.', progress_notes: 'Progress notes',
      course: 'Course', read_only: 'Read-only · {name}', open_learning: 'Open in learning',
      reference_empty: 'This node has no lesson content file yet; only the node is shown in notes for now.',
      reference_missing: 'Course reference is unavailable',
      reference_reason: 'The referenced lesson is not in this learning workspace (workspace, subject or node does not match).',
      reference_hint: 'Lessons are not matched by title; add a new reference from the sidebar.',
      lesson_number: '{name} · Lesson {n}', objective: 'Lesson objective: ',
      switch_learning: 'Switch to learning', switch_notes: 'Switch to unbounded notes',
      back_learning: 'Back to learning', open_notes: 'Open unbounded notes', back_home: 'Back to home',
      notes: 'Unbounded notes', location: 'Location', search: 'Search', search_hint: 'Search (⌘K)',
      render_error: 'This reader view could not be rendered',
      unknown_course: 'Unknown course',
      motion_hint: 'Animation level (saved in this browser only)', motion: 'Animation level',
      motion_auto: 'Motion: follow system', motion_full: 'Motion: full', motion_reduced: 'Motion: reduced', motion_off: 'Motion: off',
      font_hint: 'Font size (saved in this browser only)', font: 'Font size',
      font_standard: 'Font: standard', font_medium: 'Font: medium', font_large: 'Font: large', font_xlarge: 'Font: extra large',
    };
    const readerLocale = { t: null, revision: 0, listeners: new Set() };
    function rt(key, params = {}) {
      if (readerLocale.t) return readerLocale.t(key, params);
      return Object.entries(params).reduce((text, [name, value]) =>
        text.split('{' + name + '}').join(String(value)), READER_ZH[key] || key);
    }
    // 数据标识与 CSS 后缀仍用原值；只翻译已知三档的显示文字。
    function tierText(tier) {
      return tier === '未开始' ? rt('not_started') : tier === '学习中' ? rt('studying')
        : tier === '已学完' ? rt('done') : tier;
    }
    function notifyReaderLocale() {
      readerLocale.revision++;
      for (const listener of [...readerLocale.listeners]) listener();
    }
    function subscribeReaderLocale(listener) {
      readerLocale.listeners.add(listener);
      return () => readerLocale.listeners.delete(listener);
    }
    function useReaderLocale() {
      if (React.useSyncExternalStore) {
        React.useSyncExternalStore(subscribeReaderLocale, () => readerLocale.revision, () => readerLocale.revision);
        return;
      }
      const [, setRevision] = useState(readerLocale.revision);
      useEffect(() => {
        const update = () => setRevision(readerLocale.revision);
        const off = subscribeReaderLocale(update);
        update();
        return off;
      }, []);
    }
    function registerReaderLocale(ctx) {
      const start = (lctx) => {
        const locale = hostService(lctx, 'locale') || hostService(ctx, 'locale');
        const owner = lctx && typeof lctx.effect === 'function' ? lctx : ctx;
        if (!locale || typeof locale.register !== 'function' || typeof locale.bind !== 'function'
          || typeof owner.effect !== 'function') return;
        owner.effect(() => {
          const unregister = locale.register(READER_NS, { zh: READER_ZH, en: READER_EN });
          let unsubscribe;
          try {
            readerLocale.t = locale.bind(READER_NS);
            if (typeof locale.subscribe === 'function') unsubscribe = locale.subscribe(notifyReaderLocale);
            notifyReaderLocale();
          } catch (error) {
            if (typeof unsubscribe === 'function') unsubscribe();
            readerLocale.t = null;
            unregister();
            throw error;
          }
          let disposed = false;
          return () => {
            if (disposed) return;
            disposed = true;
            if (typeof unsubscribe === 'function') unsubscribe();
            readerLocale.t = null;
            unregister();
            notifyReaderLocale();
          };
        }, 'studymate: 阅读端字典');
      };
      // 不给 main 声明硬 locale 依赖：旧宿主和离线导出仍能挂载；服务稍后到达只重绘，不重挂。
      const optionalStart = (lctx) => {
        try { start(lctx); }
        catch (error) { console.warn('[studymate] Reader locale unavailable: ' + String(error && error.message || error)); }
      };
      try {
        if (typeof ctx.inject === 'function') ctx.inject(['locale'], optionalStart);
        else optionalStart(ctx);
      } catch (error) { optionalStart(ctx); }
    }

    /* ── 「未变即同引用」（#74）──────────────────────────────────────────────
       推送只说明「变了」，不知道变的是哪一片（通知会去抖合并，域只是提示）。
       所以收到通知仍旧整份重取 GET /api/studymate/library——但**不要**把新对象
       整个塞进 state：`data.subjects` 这类顶层键换个引用，就会把所有
       `useMemo(…, [subjects])` 的视图击穿重渲，改一个课件文件等于整页重算。

       规则：**逐层比较，没变的直接沿用上一轮的对象**——
         · 顶层键：内容一样就沿用 `prev[key]`（包括整个 `subjects` 数组）；
         · `subjects` 再按 slug 比一层：只改了一个科目，别的科目对象也不换引用。
       比较走 JSON 文本：payload 本来就是 JSON，比手写深比较短、也没有漏字段的风险；
       代价是每次重取序列化两遍，而发生频率是「有推送/手动重取」的量级，不是每帧。 */

    function sameJsonValue(a, b) {
      if (a === b) return true;
      if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
      try { return JSON.stringify(a) === JSON.stringify(b); } catch (error) { return false; }
    }

    /** 顶层键逐个比较：没变的沿用上一轮那个对象。 */
    function carryUnchangedKeys(prev, next) {
      if (!prev || typeof prev !== 'object' || !next || typeof next !== 'object') return next;
      const merged = {};
      for (const key of Object.keys(next)) {
        merged[key] = Object.prototype.hasOwnProperty.call(prev, key) && sameJsonValue(prev[key], next[key])
          ? prev[key]
          : next[key];
      }
      return merged;
    }

    /** 科目数组按 slug 配对：内容没变的科目对象沿用上一轮的那个。 */
    function carryUnchangedSubjects(prevSubjects, nextSubjects) {
      if (!Array.isArray(prevSubjects) || !Array.isArray(nextSubjects)) return nextSubjects;
      const before = new Map(prevSubjects.map((subject) => [subject && subject.slug, subject]));
      return nextSubjects.map((subject) => {
        const previous = before.get(subject && subject.slug);
        return previous && sameJsonValue(previous, subject) ? previous : subject;
      });
    }

    /** 重取回来的整份 payload → 与上一轮合并（同引用的那一份）。 */
    function mergeLibraryData(prev, next) {
      const merged = carryUnchangedKeys(prev, next);
      // `merged.subjects === next.subjects` 才说明这一片真的变了（没变的话上面已经沿用了旧的）
      if (next && merged.subjects === next.subjects) {
        merged.subjects = carryUnchangedSubjects(prev && prev.subjects, next.subjects);
      }
      return merged;
    }

    function useLibrary() {
      // readSeq = 这次读数**开始**时的本地动作序号（栅栏的刻度，见 mergeNodeAttempts）
      const [state, setState] = useState({ status: 'loading', data: null, error: '', readSeq: 0 });
      // 合并轮询：读在飞时不排队，只记一个「回来之后再补读一次」。作答连点五下也只会多跑一趟，
      // 而不是五份快照一起回来、后到的那个说了算（那正是陈旧响应覆盖新作答的经典死法）。
      const inFlight = useRef(false);
      const trailing = useRef(false);
      // silent = 后台重读：保留当前画面，拿到新数据再换。
      // 写完一份参考资料要重读一次；如果这一下把整页打回「正在读…」，刚写成的回执与
      // 滚动位置都会被清掉（踩过），所以刷新必须是无闪烁的。
      const load = useCallback((silent) => {
        if (inFlight.current) { trailing.current = true; return; }
        inFlight.current = true;
        const readSeq = attemptSeqNow();
        setState((prev) => (silent && prev.data ? prev : { status: 'loading', data: null, error: '', readSeq: prev.readSeq }));
        const settle = () => {
          inFlight.current = false;
          if (!trailing.current) return;
          trailing.current = false;
          load(true);   // 合并掉的那些请求，补一次
        };
        fetch(LIBRARY_ENDPOINT, { headers: { accept: 'application/json' } })
          .then(async (response) => {
            // Host 半出错时回 500 + `{ ok:false, error:{ code, message } }`（唯一信封，见
            // lib/route-envelope.ts）：把那句话原样带给学生，别只丢一个状态码
            const body = await response.json().catch(() => null);
            if (!response.ok) throw new Error(routeMessage(body) || ('HTTP ' + response.status));
            if (!body) throw new Error('返回的不是 JSON');
            return body;
          })
          .then((data) => {
            setState((prev) => ({
              status: 'ready',
              // 只在「上一轮已经有数据」时合并：首次加载 / 出错重试没有可沿用的引用。
              // 没变的那几片沿用 prev 里的同一个对象（#74「未变即同引用」）。
              data: prev.data ? mergeLibraryData(prev.data, data) : data,
              error: '',
              readSeq,
            }));
            settle();
          })
          .catch((error) => {
            // 静默重读失败（网络抖一下）：画面留着——把学生读到一半的课件打回错误页，
            // 比这一趟没刷成更糟。首次加载失败才进错误页。
            const message = String((error && error.message) || error);
            setState((prev) => (silent && prev.data
              ? Object.assign({}, prev, { error: message })
              : { status: 'error', data: null, error: message, readSeq: prev.readSeq }));
            settle();
          });
      }, []);
      useEffect(() => { load(false); }, [load]);

      // 变更推送：Host 半一变就推一条通知，这里静默重取（重取仍按上面的规则沿用旧引用）。
      // 不用定时器轮询——浏览器的 timer 全局是被宿主屏蔽的，而这里也不需要：
      // 断了由 EventSource 自己重连，重连成功（onopen）时补一次对账。
      useEffect(() => {
        if (typeof EventSource !== 'function') return undefined;
        let active;
        let connected = false;
        const connect = (endpoint) => {
          let opened = false;
          const source = new EventSource(endpoint);
          active = source;
          source.onopen = () => {
            // 重连期间的改动不会补发，换路后也需要重取一次。
            if (connected || endpoint === COMPAT_EVENTS_ENDPOINT) load(true);
            opened = connected = true;
          };
          source.onmessage = (event) => {
            let notice = null;
            try { notice = JSON.parse(event.data); } catch (error) { return; }
            if (notice && notice.kind === 'changed') load(true);
          };
          source.onerror = () => {
            // 已连过的流遇到暂时断线时交给浏览器重连。路由不存在时浏览器会关闭它。
            if (active !== source || (opened && source.readyState !== 2)) return;
            source.close();
            active = undefined;
            if (endpoint === EVENTS_ENDPOINT) connect(COMPAT_EVENTS_ENDPOINT);
          };
        };
        connect(EVENTS_ENDPOINT);
        return () => {
          active?.close();
          active = undefined;
        };
      }, [load]);

      return [state, load];
    }

    /** 供界面用的重读句柄：一律走静默刷新。 */
    function useRefresh(load) {
      return useCallback(() => load(true), [load]);
    }

    /* ── 第一级 · 主页（工作台）────────────────────────────────────────────── */

    /**
     * 主卡放哪一门：最近改过进度的那门（`progress.yaml` 的 `updated_at`）。
     * `subjects` 由 `lib/library.ts` 按目录序 push，**本身没有排序**，所以这里得自己排；
     * 只看「最后一次改动」，不看掌握度、不看节点多少。
     */
    function lastTouched(subjects) {
      let best = null;
      for (const subject of subjects) {
        if (!best || String(subject.updated_at || '') > String(best.updated_at || '')) best = subject;
      }
      return best;
    }

    /**
     * 主卡「接着上次」：**只有一张**，落到最近那门的 continue_node。
     *
     * 第一屏要给的是「去哪继续」这两件事：**哪一课**（科目 + 位次 + 标题 + 目标）与
     * **怎么进去**（整张卡就是一个按钮）。所以它排在科目列表之前、紧跟着标题——
     * 学生不用先在一列科目里找「上次读到哪」。
     *
     * 标题按状态说实话：这门课一个节点都没动过时（新建的科目 / 还没有 progress.yaml）
     * 说「接着上次」是在编故事，改说「从这里开始」，动作也跟着从「继续读」变成「开始读」。
     */
    function ContinueCard({ subjects, onLesson }) {
      const subject = lastTouched(subjects);
      if (!subject) return null;
      const node = subject.nodes.find((n) => n.id === subject.continue_node) || subject.nodes[0];
      if (!node) {
        return h('section.smb-block', null,
          h('h2.smb-block__title', null, rt('start')),
          h('div.smb-empty', null, rt('no_nodes', { name: subject.name })));
      }
      const note = (node.notes || '').split(/(?<=[。！？；])/)[0] || '';
      const done = subject.stats['已学完'] || 0;
      const total = subject.nodes.length;
      // 动过没有：学过完的、或正学着的那一档有计数，就算「上次读到过」
      const started = done + (subject.stats['学习中'] || 0) > 0;

      return h('section.smb-block', null,
        h('h2.smb-block__title', null, started ? rt('resume') : rt('start')),
        h('button.smb-continue.smb-continue--hero', { 'data-proto': 'continue', onClick: () => onLesson(subject, node.id) },
          h('div.smb-continue__top', null,
            h('span.smb-continue__subject', null, subject.name),
            h('span.smb-spacer'),
            h('span.smb-chip.smb-chip--' + node.tier, null, h('i.smb-dot.smb-dot--' + node.tier), tierText(node.tier))),
          h('div.smb-continue__title', null,
            h('span.smb-node__no', null, node.number || '—'),
            node.title),
          node.objective ? h('div.smb-continue__goal', null, inlineNodes(node.objective, 'cg' + node.id)) : null,
          note ? h('div.smb-continue__note', null, note) : null,
          h('div.smb-continue__bar', null,
            h('div.smb-progressbar', {
              role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': total, 'aria-valuenow': done,
              'aria-label': rt('subject_progress', { name: subject.name, done, total }),
            }, h('i', { style: { width: (total ? (done / total) * 100 : 0) + '%' } })),
            h('span.smb-meta', null, rt('progress', { done, total })),
            h('span.smb-spacer'),
            h('span.smb-continue__go', null,
              node.lesson_md ? (started ? rt('continue_reading') : rt('start_reading')) : rt('no_lesson')))));
    }

    /** 科目列表的一行：名字 + 一句话目标 + 进度细条 + 三档计数。 */
    function SubjectRow({ subject, onSubject }) {
      const done = subject.stats['已学完'] || 0;
      const total = subject.nodes.length;
      return h('button.smb-course', { 'data-proto': 'nav-subject', onClick: () => onSubject(subject) },
        h('div.smb-course__main', null,
          h('div.smb-course__name', null,
            subject.name,
            subject.status ? h('span.smb-chip', null, subject.status) : null,
            subject.levels ? h('span.smb-chip', null, rt('levels', { n: subject.levels })) : null),
          subject.goal ? h('div.smb-course__goal', null, subject.goal) : null),
        h('div.smb-course__side', null,
          h('div.smb-course__bar', null,
            h('div.smb-progressbar', {
              role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': total, 'aria-valuenow': done,
              'aria-label': rt('subject_progress', { name: subject.name, done, total }),
            }, h('i', { style: { width: (total ? (done / total) * 100 : 0) + '%' } })),
            h('span.smb-meta', null, done + ' / ' + total)),
          h('div.smb-course__stats', null, TIERS.map((tier) => h('span', { key: tier },
            h('i.smb-dot.smb-dot--' + tier), tierText(tier) + ' ' + (subject.stats[tier] || 0)))),
          h('span.smb-course__go', { 'aria-hidden': 'true' }, '›')));
    }

    /**
     * 科目列表：**只有一份**。「未完成的科目」与「课程目录」曾是另外两块 `subjects.map`，
     * 键还都是 `slug`——4 门科目于是在主页出现 12 条条目（用户原话：「都是同一个东西」）。
     * 现在一行一门，已学完的折在列表末尾。
     */
    function SubjectList({ subjects, onSubject }) {
      const [openDone, setOpenDone] = useState(false);
      const finished = subjects.filter((s) => s.nodes.length && (s.stats['已学完'] || 0) >= s.nodes.length);
      const rest = subjects.filter((s) => finished.indexOf(s) < 0);

      return h('section.smb-block', null,
        h('h2.smb-block__title', null, rt('subjects'), h('span.smb-meta', null, rt('subject_count', { n: subjects.length }))),
        subjects.length === 0
          ? h('div.smb-empty', null, rt('no_subjects'))
          : h('div.smb-courses', null, rest.map((subject) => h(SubjectRow, { key: subject.slug, subject, onSubject }))),
        finished.length ? h('div.smb-donefold', null,
          h('button.smb-fold__head', { onClick: () => setOpenDone((open) => !open) },
            rt('finished_subjects', { n: finished.length }),
            h('span.smb-fold__count', null, openDone ? rt('collapse') : rt('expand'))),
          openDone ? h('div.smb-courses.smb-courses--folded', null,
            finished.map((subject) => h(SubjectRow, { key: subject.slug, subject, onSubject }))) : null) : null);
    }

    /* 读不出来的科目（#222）：一门读写坏了只该坏那一门。整页一张「读不到学习工作区」会把
       「一门坏」说成「工作区没了」，还把其余科目一起带走——这里点名是哪门、哪份文件第几行，
       学生照着去修那一行。错误由 `lib/library.ts` 的 `unreadable` 原样递过来。 */
    function Unreadable({ items, onRetry }) {
      return h('div.smb-unreadable', null,
        h('div', { style: { fontWeight: 600, marginBottom: 6, color: 'var(--smb-text)' } },
          items.length === 1 ? rt('unreadable_one') : rt('unreadable_many', { n: items.length })),
        ...items.map((item) => h('div', { key: item.dir, style: { marginTop: 6 } },
          h('div', null, item.dir),
          h('div.smb-meta', { style: { whiteSpace: 'pre-wrap', marginTop: 2 } }, item.error))),
        onRetry ? h('button.smb-btn', { style: { marginTop: 12 }, onClick: onRetry }, rt('retry')) : null);
    }

    /* 一门可用的科目都没有时的整页空态（#90 / #222）：工作区在、课还没建，说「还没有科目」；
       有科目但一门都读不了，就点名是哪几门、坏在哪——这两件事不能共用一句话。 */
    function EmptyLibrary({ unreadable, workspace, onRetry }) {
      return h('div.smb-empty', null,
        unreadable && unreadable.length
          ? h(Unreadable, { items: unreadable, onRetry })
          : rt('empty_workspace'),
        h('div.smb-meta', { style: { marginTop: 6 } }, workspace));
    }

    function HomePage({ subjects, unreadable, onSubject, onLesson, onRetry }) {
      return h('div.smb-wrap', null,
        h('header.smb-hero', null,
          h('h1.smb-hero__title', null, rt('home')),
          h('p.smb-hero__sub', null, rt('home_hint'))),
        unreadable && unreadable.length
          ? h('div', { style: { marginBottom: 16 } }, h(Unreadable, { items: unreadable, onRetry }))
          : null,
        h(ContinueCard, { subjects, onLesson }),
        h(SubjectList, { subjects, onSubject }));
    }

    /* ── 参考资料：列已有的 + 学生自己加（ADR-0010 的写入路径）────────────── */

    const TEXT_EXT = ['.md', '.markdown', '.txt'];

    /**
     * 参考资料清单（**只读**）：科目主页与课件页左栏共用一份。
     * 写入入口只在科目主页（规格 §4.1：科目主页 = 目录 + 学生自加资料入口），
     * 所以这里不带表单——左栏是读课件时随手翻的地方，不该在那里写文件。
     */
    function ReferenceList({ subject, empty }) {
      const list = subject.reference || [];
      const [reading, setReading] = useState(null);
      useEffect(() => { setReading(null); }, [subject.slug]);

      const load = async (entry) => {
        setReading({ entry, text: '正在读…' });
        try {
          const response = await fetch(REFERENCE_ENDPOINT + '?subject=' + encodeURIComponent(subject.slug) + '&path=' + encodeURIComponent(entry.path));
          const payload = await response.json().catch(() => null);
          setReading({ entry, text: response.ok && payload ? (payload.text || '') : (routeMessage(payload) || ('HTTP ' + response.status)) });
        } catch (error) {
          setReading({ entry, text: '读不出来：' + String((error && error.message) || error) });
        }
      };

      return h('div', null,
        list.length === 0
          ? h('div.smb-empty', null, empty || '这个科目还没有参考资料。')
          : h('ul.smb-reflist', null, list.map((entry) => h('li.smb-refitem', { key: entry.path },
            h('button.smb-refitem__open', {
              disabled: TEXT_EXT.indexOf(entry.ext) === -1,
              title: TEXT_EXT.indexOf(entry.ext) === -1 ? '这个类型阅读端不内联显示' : '点开看内容',
              onClick: () => load(entry),
            }, entry.title),
            h('span.smb-chip' + (entry.source === 'learner' ? '.smb-chip--info' : ''), null,
              entry.source === 'learner' ? '我加的' : '资料收集'),
            h('span.smb-meta', null, entry.ext + (entry.bytes ? ' · ' + Math.max(1, Math.round(entry.bytes / 1024)) + ' KB' : '')),
            entry.added_at ? h('span.smb-meta', null, entry.added_at.slice(0, 10)) : null))),
        reading ? h('div.smb-reader', null,
          h('div.smb-reader__head', null,
            h('b', null, reading.entry.title),
            h('span.smb-spacer'),
            h('button.smb-btn.smb-btn--ghost', { onClick: () => setReading(null) }, '关闭')),
          h('pre.smb-reader__body', null, reading.text)) : null);
    }

    function ReferenceSection({ subject, onRefresh }) {
      const [open, setOpen] = useState(false);
      const [title, setTitle] = useState('');
      const [body, setBody] = useState('');
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState(null);

      // 换科目时把这一块本地状态清掉（不再靠 key 重挂：重挂会把写入成功的回执一起清掉）
      useEffect(() => { setNote(null); setOpen(false); }, [subject.slug]);

      const submit = async () => {
        setBusy(true);
        setNote(null);
        try {
          const response = await fetch(REFERENCE_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              subject: subject.slug,
              title: title.trim(),
              markdown: body,
              // 幂等键与版本号：同一次提交重复点不会写两份；别人改过 reference/ 就拒绝并重读
              operationId: 'op-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10),
              expectedVersion: subject.reference_version || '',
            }),
          });
          const payload = await response.json().catch(() => null);
          if (!response.ok) {
            setNote({ bad: true, text: routeMessage(payload) || ('HTTP ' + response.status) });
            if (response.status === 409) onRefresh();
          } else {
            setNote({ bad: false, text: '已写进 reference/：' + ((payload && payload.entry && payload.entry.path) || '') });
            setTitle('');
            setBody('');
            setOpen(false);
            onRefresh();
          }
        } catch (error) {
          setNote({ bad: true, text: '写不进去：' + String((error && error.message) || error) });
        } finally {
          setBusy(false);
        }
      };

      return h('section.smb-block', null,
        h('h2.smb-block__title', null, '参考资料',
          h('span.smb-spacer'),
          h('button.smb-btn', { onClick: () => { setOpen((v) => !v); setNote(null); } }, open ? '取消' : '＋ 加一份')),
        h('p.smb-block__hint', null, '你自己加的资料会写进科目的 reference/，与资料收集角色收的放在一起，但带来源标记，日后分得清。'),

        open ? h('div.smb-addform', null,
          h('input.smb-input', {
            placeholder: '标题（会用作文件名）', value: title, maxLength: 80,
            onChange: (event) => setTitle(event.target.value),
          }),
          h('textarea.smb-ta', {
            rows: 6, placeholder: '正文（Markdown）', value: body,
            onChange: (event) => setBody(event.target.value),
          }),
          h('div.smb-btnrow', null,
            h('button.smb-btn.smb-btn--primary', {
              disabled: busy || !title.trim() || !body.trim(),
              onClick: submit,
            }, busy ? '正在写…' : '保存到 reference/'),
            h('span.smb-meta', null, '写入会做版本冲突检查；别人刚改过就会拒绝并让你重读'))) : null,

        note ? h('div.smb-note' + (note.bad ? '.smb-note--warn' : ''), null, h('div', null, note.text)) : null,

        h(ReferenceList, { subject }));
    }

    /* ── 第二级 · 科目主页 ─────────────────────────────────────────────────── */

    /**
     * 第二级 · 科目主页（**单栏**）。规格 §4.1 只留两块：目录 + 学生自加资料入口。
     * 四个附件折叠块搬去了课件页左栏——代价是这里看不到本科目的术语表与参考资源，
     * 那是「科目主页只管目录与加资料」换来的（规格里记了这笔账）。
     */
    function SubjectPage({ subject, onLesson, onRefresh }) {
      const done = subject.stats['已学完'] || 0;

      return h('div.smb-wrap', null,
        h('header.smb-subhead', null,
          h('h1.smb-subhead__title', null, subject.name),
          subject.status ? h('span.smb-chip', null, subject.status) : null,
          h('p.smb-subhead__goal', null, inlineNodes(subject.goal || '', 'sg')),
          h('div.smb-subhead__stats', null,
            h('div.smb-progressbar', {
              role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': subject.nodes.length, 'aria-valuenow': done,
              'aria-label': '已学完 ' + done + ' / ' + subject.nodes.length,
            }, h('i', { style: { width: (subject.nodes.length ? (done / subject.nodes.length) * 100 : 0) + '%' } })),
            h('div.smb-subhead__counts', null, TIERS.map((tier) => h('span.smb-chip.smb-chip--' + tier, { key: tier },
              h('i.smb-dot.smb-dot--' + tier), tier + ' ' + (subject.stats[tier] || 0))))) ),

        subject.project ? h('section.smb-note.smb-note--brand', null,
          h('div', null, h('b', null, '在做的项目'), h('div', null, subject.project))) : null,

        h('section.smb-block', null,
          h('h2.smb-block__title', null, '目录'),
          h('p.smb-block__hint', null, '按前置依赖分层；点卡片进课件。'),
          h(Roadmap, { subject, onNode: (id) => onLesson(subject, id) })),

        h(ReferenceSection, { subject, onRefresh }));
    }

    /** 资源清单是 RESOURCES.md 原文，按块解析一次再渲染（与课件同一套块渲染）。 */
    function parseResourceBlocks(markdown) {
      return parseLesson(String(markdown || '')).blocks;
    }

    /* ── 第三级 · 课件阅读页 ───────────────────────────────────────────────── */

    /** 题目位置卡片：页内作答（规格 §4.1），四态里只有 resolved 才判分。 */
    /**
     * 一个锚点下真正要作答的东西（右栏「题目」tab 里那张卡的主体）。
     * 非 resolved 时只说明原因、**不给判分入口**：多匹配绝不静默取第一个（规格 §4.4）。
     */
    function QuizCard({ anchor, index, node, subject, attempts, record, drafts, recordDraft, onDraftBlur, onAskAnswer, labRuns, onLabRun }) {
      const state = anchor.resolution || 'missing';
      const questions = state === 'resolved' ? (node.pool[anchor.keys[0]] || []) : [];
      const [chosen, setChosen] = useState({});
      const [self, setSelf] = useState({});

      if (state !== 'resolved') {
        return h('div.smb-note.smb-note--warn', null,
          h('div', null,
            h('b', null, STATE_TEXT[state]),
            h('div', null, STATE_NOTE[state]),
            state === 'stale' ? h('div.smb-quiz__pair', null,
              h('code', null, '正文：' + anchor.text),
              h('span', null, '→'),
              h('code', null, '题库：' + (anchor.keys[0] || '（没找到）'))) : null,
            state === 'ambiguous' ? h('ul.smb-quiz__keys', null, anchor.keys.map((key, i) => h('li', { key: i },
              h('code', null, key), ' · ' + ((node.pool[key] || []).length) + ' 题'))) : null,
            state === 'missing' ? h('div.smb-meta', { style: { marginTop: 6 } },
              '要么补一道题，要么在内容文件里写 empty_reason: 说明这里为什么不出题。') : null));
      }

      return h('div', null, questions.map((item, qi) => {
        const stateKey = node.id + '|' + anchor.keys[0] + '|' + qi;
        // 每道题一格边界（#174 ②）：这一格崩了只丢它自己，同组其它题与正文照常
        return h(RenderBoundary, {
          key: qi, proto: 'question',
          title: '这道题没渲染出来',
          where: '节点 ' + ((node && node.id) || '未知') + ' · 第 ' + (qi + 1) + ' 题',
        }, h(Question, {
          key: qi, item, index: qi, node, subject, stateKey,
          chosen: chosen[qi], self: self[qi], attempts, record, drafts, recordDraft, onDraftBlur, onAskAnswer,
          // 代跑那一块（#77）：这一次的运行状态按 stateKey 取；入口交给上层（它才知道科目 slug
          // 与写队列）。只有交付物题会用到它们（Question 里按题型分派）。
          lab: labRuns ? labRuns.get(stateKey) : undefined, onLabRun,
          onChoose: (choice) => setChosen((prev) => Object.assign({}, prev, { [qi]: choice })),
          onSelf: (label) => setSelf((prev) => Object.assign({}, prev, { [qi]: label })),
        }));
      }));
    }

    /**
     * 正文里的题目标记：正文流里**只留这一颗**，题面与判分都在右栏（规格 §7.2）。
     * 点它 → 右栏滑出并定位到那道题（§4.4）。
     *
     * 组号（#89 条目 16）：标记头上那个圆圈是**组的编号**，与右栏 `.smb-agroup__no` 里的
     * 是同一个数（都从 1 数起），所以「这一颗对应右栏第几组」不用点开就知道；
     * 组号后的文字是这一组的锚点原文。点开之后右栏哪一组是「当前」，是 #93 的活。
     */
    function QuizMarker({ anchor, index, count, onOpen }) {
      const state = anchor.resolution || 'missing';
      const group = String((Number(index) || 0) + 1);
      return h('button.smb-qmark', {
        'data-proto': 'quiz-marker', 'data-state': state, 'data-group': group,
        title: '在右栏打开第 ' + group + ' 组题',
        onClick: () => onOpen(index),
      },
        h('span.smb-qmark__no', null, group),
        h('span.smb-qmark__badge', null, '练习'),
        h('span.smb-qmark__text', null, anchor.text || '（没有锚点文字）'),
        h('span.smb-spacer'),
        state === 'resolved'
          ? h('span.smb-qmark__n', null, count + ' 题')
          : h('span.smb-qmark__n.smb-qmark__n--warn', null, STATE_TEXT[state]),
        h('span.smb-qmark__go', { 'aria-hidden': 'true' }, '→'));
    }

    /** 右栏「题目」tab 里的一张锚点卡：可折叠，头上有编号与题数。 */
    function AnchorGroup({ group, node, subject, attempts, record, drafts, recordDraft, onDraftBlur, onAskAnswer, labRuns, onLabRun, current }) {
      const [open, setOpen] = useState(true);
      const state = group.anchor.resolution || 'missing';
      return h('section.smb-agroup', {
        id: 'smb-anchor-' + group.index, 'data-anchor': group.index,
        // 「当前」= 学生刚在正文里点开的那一组（#93 条目 18）。标记源只有 Inspector 一处，
        // 这里只负责把它画出来：属性与样式同源（.smb-agroup[aria-current="true"]）。
        'aria-current': current ? 'true' : null,
      },
        h('div.smb-agroup__head', null,
          h('button.smb-agroup__title', { onClick: () => setOpen((v) => !v), 'aria-expanded': open ? 'true' : 'false' },
            h('span.smb-agroup__no', null, String(group.index + 1)),
            h('span.smb-agroup__text', null, group.anchor.text || '（没有锚点文字）')),
          state === 'resolved'
            ? h('span.smb-meta', null, group.questions.length + ' 题')
            : h('span.smb-chip.smb-chip--warn', null, STATE_TEXT[state]),
          h('button.smb-agroup__fold', {
            onClick: () => setOpen((v) => !v), 'aria-label': open ? '收起这一组' : '展开这一组',
          }, open ? '⌃' : '⌄')),
        open ? h('div.smb-agroup__body', null,
          h(QuizCard, {
            anchor: group.anchor, index: group.index, node, subject, attempts, record,
            drafts, recordDraft, onDraftBlur, onAskAnswer, labRuns, onLabRun,
          })) : null);
    }

    /** 「题目」tab 的主体：节内进度 + 编号跳转 + 每组一张卡。 */
    function QuestionList({ node, subject, groups, total, answered, attempts, record, drafts, recordDraft, onDraftBlur, onAskAnswer, labRuns, onLabRun, current }) {
      if (!groups.length) return h('div.smb-empty', null, '这一课的正文里没有题目标记。');

      const jump = (index) => {
        const el = document.getElementById('smb-anchor-' + index);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };

      return h('div', null,
        h('div.smb-qsum', null,
          h('div.smb-progressbar', {
            role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': total, 'aria-valuenow': answered,
            'aria-label': '这一课已作答 ' + answered + ' / ' + total,
          }, h('i', { style: { width: (total ? (answered / total) * 100 : 0) + '%' } })),
          h('span.smb-meta', null, '作答 ' + answered + ' / ' + total)),
        groups.length > 1 ? h('div.smb-qjump', { 'aria-label': '跳到某一组' }, groups.map((group) => h('button.smb-qjump__btn', {
          key: group.index, title: group.anchor.text, onClick: () => jump(group.index),
        }, String(group.index + 1)))) : null,
        h('p.smb-block__hint', null, '正文里只留编号标记；题面与判分都在这里。'),
        groups.map((group) => h(AnchorGroup, {
          key: group.index, group, node, subject, attempts, record,
          drafts, recordDraft, onDraftBlur, onAskAnswer, labRuns, onLabRun,
          current: group.index === current,
        })));
    }

    /**
     * 右栏检查器（规格 §4.1）：`题目` / `问答` 两个 tab；组合产物里再加一个 `笔记`。
     * `focus` 每次点标记都换一个新对象，所以同一个标记连点两次也会重新滚过去；
     * 它同时带着**哪一课**（`node`）——换课之后那一组不该还自称「当前」（#93 条目 18）。
     *
     * 笔记 tab 与无界侧栏共用 `notesContext.bridge` 那一份 store（选中与正文都在那里，
     * 不在这里另存一份）；`ensureNotes()` 只是让外层把常驻的笔记面板挂起来——学习这一侧
     * 不读笔记 API、不写笔记数据。没有 notesContext（纯 lib/client.js）时这一栏不存在。
     */
    function Inspector({ tab, onTab, node, subject, groups, total, answered, attempts, record, drafts, recordDraft, onDraftBlur, onAskAnswer, labRuns, onLabRun, focus, quotes, onQuoteClear, hostKit, notesContext }) {
      const bodyRef = useRef(null);
      // 只有「这一课里点过的那一组」才算当前：focus 是 LessonPage 的状态，换课不重挂，
      // 不按 node 收一下的话，下一课会凭空冒出一个「当前」标记（点都没点过）。
      const current = focus && focus.node === node.id ? focus.index : null;
      const notesReady = !!(notesContext && notesContext.bridge && notesBridge
        && typeof notesBridge.LearningNotesPanel === 'function');

      useEffect(() => {
        const root = bodyRef.current;
        if (!root || !focus || focus.node !== node.id) return;
        const el = root.querySelector('[data-anchor="' + focus.index + '"]');
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, [focus, tab, node.id]);

      return h('div.smb-inspector', null,
        h('div.smb-right__tabs', { role: 'tablist' },
          h('button.smb-rtab', {
            role: 'tab', 'aria-selected': tab === '题目' ? 'true' : 'false', 'data-proto': 'tab-quiz',
            onClick: () => onTab('题目'),
          }, '题目', total ? h('span.smb-right__n', null, String(total)) : null),
          h('button.smb-rtab', {
            role: 'tab', 'aria-selected': tab === '问答' ? 'true' : 'false', 'data-proto': 'tab-ask',
            onClick: () => onTab('问答'),
          }, '问答'),
          notesReady ? h('button.smb-rtab', {
            role: 'tab', 'aria-selected': tab === '笔记' ? 'true' : 'false', 'data-proto': 'tab-notes',
            onClick: () => { if (notesContext.ensureNotes) notesContext.ensureNotes(); onTab('笔记'); },
          }, '笔记') : null),
        h('div.smb-right__body', { ref: bodyRef, role: 'tabpanel', 'aria-label': tab },
          tab === '题目'
            ? h(QuestionList, { node, subject, groups, total, answered, attempts, record, drafts, recordDraft, onDraftBlur, onAskAnswer, labRuns, onLabRun, current })
            // `key` 按这一课认：切节点时把面板重挂一遍——它手里的会话与那条 retain 都跟着换，
            // 否则下一课会带着上一课的答疑会话（引用本身住在 StudyMateApp，不受重挂影响）
            : tab === '问答'
              ? h(AskPanel, { key: subject.slug + '/' + node.id, subject, node, quotes, onQuoteClear, hostKit })
              // 笔记面板自己共享选中状态，不按 node 重挂：换课只是把 scope/node 递过去，
              // 选中由 bridge 决定（学习端与无界侧栏看到的是同一条）。
              : notesReady
                ? h('div.studymate-notes', { 'data-proto': 'learning-notes-panel' },
                  h(notesBridge.LearningNotesPanel, {
                    bridge: notesContext.bridge, scope: notesContext.scope, subject, node,
                  }))
                : h('div.smb-empty', null, '笔记还没有准备好。')));
    }

    /* ── 栏宽：左右各记一份，住在浏览器本地偏好里（规格 §4.4）─────────────────
       与主题、动效档同级：换科目、换层级都不变，**收起不丢宽度**。
       两条规则抄自宿主（`dsh-client-ui-layout` 的 `stores.d.ts` 写明）：
         · 拖拽写入按**当前画布**的区间 clamp——所以存下来的值不会超过当时画布允许的范围；
         · **响应式让步绝不覆写已存的宽度**——画布变窄只是收起，变宽后自动恢复。
       localStorage 在无痕模式里会抛，读写都包一层，读不到就用默认宽。 */

    const PANE_KEY = 'studymate.panes.v1';
    const PANE_LIMITS = { left: { min: 200, max: 460, fallback: 264 }, right: { min: 280, max: 640, fallback: 372 } };
    const MIN_CENTER = 420;   // 中间栏的保底宽度
    /* 抽屉铺开时给正文留的那条缝。窄画布上「读正文」与「看题」没法两全，但整屏盖住
       等于把正文弄丢了——留一条缝，学生至少知道正文还在那儿、收起就回来。 */
    const DRAWER_SLIT = 48;

    /* 窄轨的宽（两条加起来）**不是这儿的常量**：唯一出处是样式表里的 `--smb-rail`，
       脚本侧量渲染出来的窄轨（LessonPage 的 measure 里那段），再当参数传进下面的几何。
       ADR-0011 记的「38px 在样式表与脚本里各写一遍、把手偏移又各自重算 38 + width − 3」
       就是这条收掉的东西——量出来的值不会与视觉漂。 */

    function readPaneWidths() {
      const out = { left: PANE_LIMITS.left.fallback, right: PANE_LIMITS.right.fallback };
      try {
        const raw = JSON.parse(window.localStorage.getItem(PANE_KEY) || 'null');
        for (const side of ['left', 'right']) {
          const value = raw ? Number(raw[side]) : NaN;
          if (Number.isFinite(value)) out[side] = Math.min(PANE_LIMITS[side].max, Math.max(PANE_LIMITS[side].min, value));
        }
      } catch (error) { /* 读不到（无痕 / 坏值）就用默认宽，不影响本次会话 */ }
      return out;
    }

    function writePaneWidths(widths) {
      try { window.localStorage.setItem(PANE_KEY, JSON.stringify(widths)); } catch (error) { /* 存不下就算了 */ }
    }

    /** 存下来的栏宽。写入延后一点合并，拖动时每帧写 localStorage 会卡。 */
    function usePaneWidths() {
      const [widths, setWidths] = useState(readPaneWidths);
      useEffect(() => {
        const timer = setTimeout(() => writePaneWidths(widths), 200);
        return () => clearTimeout(timer);
      }, [widths]);
      const resize = useCallback((side, value) => {
        setWidths((prev) => (prev[side] === value ? prev : Object.assign({}, prev, { [side]: value })));
      }, []);
      return [widths, resize];
    }

    /**
     * 按当前画布算三栏（ADR-0011：右栏先拿、左栏先让、中栏永远保底 MIN_CENTER）。
     * `rails` 是两条窄轨的实际总宽（量出来的），`asked` 是学生最近要的那一栏。
     * 只读存下来的宽度，**绝不回写**：让步是临时的，画布变宽要能自动恢复。
     *
     * 并排装不下时**不静默归零**：点「题目」没反应、而选项只在右栏渲染，学生就做不了题
     * （父 spec #84 的现状与差距三）。这一栏改成**盖在正文上的抽屉**（`drawer`），宽度
     * 照旧按记忆值与当前画布 clamp、不写回记忆值。抽屉只给**最近要的那一栏**（`asked`）：
     * 画布都判定「并排装不下」了，两栏都盖上来只会把正文盖没。
     */
    function planPanes(frame, want, stored, rails, asked) {
      const avail = Math.max(0, frame - rails - MIN_CENTER);
      let right = want.right ? Math.min(stored.right, avail) : 0;
      if (right < PANE_LIMITS.right.min) right = 0;
      let left = want.left ? Math.min(stored.left, Math.max(0, avail - right)) : 0;
      if (left < PANE_LIMITS.left.min) left = 0;

      const short = ['right', 'left'].filter((side) => want[side] && !(side === 'right' ? right : left));
      // 抽屉只给**最近要的那一栏**：学生点的是「题目」，就不该顺手把早先要过的左栏
      // 盖到正文上来。要过、后来并排不下的那一栏仍旧收起（窄轨上的 aria-expanded 是真话，
      // 再点一次它就换成抽屉）。
      const owner = short.indexOf(asked) >= 0 ? asked : null;
      if (!owner) return { left, right, drawer: null };
      // 已经并排好的那一栏不动：开一栏不该把另一栏关掉。
      const other = owner === 'left' ? right : left;
      return {
        left, right,
        drawer: { side: owner, width: drawerWidth(owner, stored[owner], frame, rails, other) },
      };
    }

    /** 抽屉的宽：按记忆值与当前画布 clamp（留一条缝给正文），**绝不越过画布**，
        越过就会给三栏壳拉出一条横向滚动条。 */
    function drawerWidth(side, stored, frame, rails, other) {
      const usable = Math.max(0, frame - rails - other - DRAWER_SLIT);
      return Math.round(Math.min(usable, Math.max(PANE_LIMITS[side].min, stored)));
    }

    /** 拖拽/按键写入前按当前画布 clamp（规格 §4.4 第一条）。 */
    function clampPane(side, wanted, frame, rails, other) {
      const limits = PANE_LIMITS[side];
      const room = Math.max(limits.min, frame - rails - MIN_CENTER - other);
      return Math.round(Math.min(limits.max, room, Math.max(limits.min, wanted)));
    }

    /** 抽屉的拖拽 clamp：抽屉不占并排预算，只受「给正文留一条缝」与画布本身限制。 */
    function clampDrawer(side, wanted, frame, rails, other) {
      const limits = PANE_LIMITS[side];
      const room = Math.max(limits.min, frame - rails - other - DRAWER_SLIT);
      return Math.round(Math.min(limits.max, room, Math.max(limits.min, wanted)));
    }

    /**
     * 一条栏的把手落点：**它自己那一侧**的窄轨 + 这一栏的宽（并排看 column、抽屉看 drawer）。
     *
     * `railWidths` 是按侧记的窄轨宽（`{ left, right }`）。别把 `rails`（两条的**和**）传进来：
     * 那是画布预算的量，拿它算落点会让左右两把手各朝中间偏**一条**窄轨——右把手于是落进正文、
     * 压在正文滚动条的左边，左把手落进正文的右侧，两条本该压在栏线上的线就成了分开的两根。
     * 收起态 column 是 0，落点正好压在窄轨的内侧边缘上。
     */
    function handleAt(side, railWidths, mode, column, drawer) {
      return railWidths[side] + (mode === 'drawer' ? drawer : column);
    }

    /**
     * 栏宽拖拽把手：贴在这条栏的内侧边缘上，收起时也留着——拖一下即展开。
     * 指针事件挂在 window 上而不是靠 setPointerCapture：收起状态下拖第一下会把把手
     * 从窄轨搬进展开的栏里，元素一换，捕获就断了。
     */
    function PaneHandle({ side, base, value, collapsed, style, onResize, onReset, onExpand }) {
      const [dragging, setDragging] = useState(false);
      const origin = useRef({ x: 0, w: 0 });
      const limits = PANE_LIMITS[side];

      useEffect(() => {
        if (!dragging) return undefined;
        const move = (event) => {
          const delta = event.clientX - origin.current.x;
          onResize(origin.current.w + (side === 'left' ? delta : -delta));
        };
        const up = () => setDragging(false);
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
        document.body.style.userSelect = 'none';
        return () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          document.body.style.userSelect = '';
        };
      }, [dragging, side, onResize]);

      const start = (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        // 收起时从**存下来的宽度**起拖，不是从 0：这样「拖一下即展开」不会先跳成最窄
        origin.current = { x: event.clientX, w: collapsed ? base : value };
        setDragging(true);
        if (collapsed) onExpand();
      };

      const key = (event) => {
        const step = event.shiftKey ? 32 : 12;
        const toward = side === 'left' ? 1 : -1;   // 这个方向算「变宽」
        const from = collapsed ? base : value;
        const widen = (delta) => { if (collapsed) onExpand(); onResize(from + delta); };
        if (event.key === 'ArrowLeft') { widen(step * -toward); event.preventDefault(); }
        else if (event.key === 'ArrowRight') { widen(step * toward); event.preventDefault(); }
        else if (event.key === 'Enter' || event.key === ' ') { onExpand(); event.preventDefault(); }
        else if (event.key === 'Home') { onReset(); event.preventDefault(); }
      };

      return h('div.smb-panehandle', {
        role: 'separator', 'aria-orientation': 'vertical', tabIndex: 0,
        'data-side': side, 'data-dragging': dragging ? '1' : '0',
        'aria-label': (side === 'left' ? '左栏' : '右栏') + '宽度',
        'aria-valuenow': Math.round(collapsed ? base : value),
        'aria-valuemin': limits.min, 'aria-valuemax': limits.max,
        title: '拖动改宽 · 双击回默认 · 收起时拖一下即展开',
        style,
        onPointerDown: start,
        onDoubleClick: onReset,
        onKeyDown: key,
      }, h('i', null));
    }

    /** 左栏的节点树：按依赖层分组（与科目主页那张路线图同一套分层）。 */
    function NodeTree({ subject, node, onLesson }) {
      const byLevel = [];
      for (const item of subject.nodes) {
        if (!byLevel[item.level]) byLevel[item.level] = [];
        byLevel[item.level].push(item);
      }
      return h('div', null, byLevel.map((nodes, level) => {
        if (!nodes) return null;
        return h('div.smb-level', { key: level },
          h('div.smb-level__label', null, '第 ' + (level + 1) + ' 层'),
          nodes.map((item) => h('button.smb-node', {
            key: item.id, 'data-proto': 'tree-node',
            'aria-current': item.id === node.id ? 'true' : null,
            onClick: () => onLesson(subject, item.id),
          },
            h('i.smb-dot.smb-dot--' + item.tier),
            h('span.smb-node__no', null, item.number || '—'),
            h('span.smb-node__title', null, item.title),
            item.lesson_md ? null : h('span.smb-node__none', null, '无课件'))));
      }));
    }

    /** 参考资源折叠块：`reference/` 的清单 + RESOURCES.md 那份资料清单。 */
    function ReferenceFoldBody({ subject }) {
      const hasList = String(subject.resources_md || '').trim().length > 0;
      return h('div', null,
        h(ReferenceList, { subject, empty: '这个科目的 reference/ 还是空的。' }),
        hasList ? h('div', null,
          h('div.smb-left__title.smb-left__title--plain', { style: { marginTop: 8 } }, h('b', null, '资料清单（RESOURCES.md）')),
          h('div.smb-prose', null, h(Blocks, { blocks: parseResourceBlocks(subject.resources_md || ''), ctx: {} }))) : null);
    }

    /**
     * 左栏本体：节点树 + 四个附件折叠块（规格 §4.1）。只在课件阅读页出现。
     *
     * 组合产物里再加一份**平级**的「笔记」：每个节点都列出来（有没有笔记都列），
     * 切过去时整块取代原来的节点树与附件——不把笔记塞进节点树、也不另造一套嵌套分类。
     * 树里选中一条后调用 `onOpenNotes()`，右栏的笔记 tab 跟着打开；两栏看的是同一条选中。
     */
    function LessonNav({ subject, node, onLesson, notesContext, onOpenNotes }) {
      const terms = (subject.glossary || []).reduce((n, group) => n + group.terms.length, 0);
      const resources = (subject.reference || []).length
        + String(subject.resources_md || '').split('\n').filter((line) => line.trim().startsWith('- ')).length;
      const done = subject.stats['已学完'] || 0;
      const total = subject.nodes.length;
      const [fold, setFold] = useState({ glossary: false, resources: false, records: false, mis: false });
      // 'course' = 原节点树；'notes' = 平级的笔记树。只有组合产物有后者。
      const [pane, setPane] = useState('course');
      const toggle = (key) => setFold((prev) => Object.assign({}, prev, { [key]: !prev[key] }));
      const notesReady = !!(notesContext && notesContext.bridge && notesBridge
        && typeof notesBridge.LearningNotesTree === 'function');
      const showNotes = notesReady && pane === 'notes';
      const openNotes = () => {
        if (!notesReady) return;
        if (notesContext.ensureNotes) notesContext.ensureNotes();
        setPane('notes');
      };

      return h(React.Fragment, null,
        h('div.smb-left__head', null,
          h('b', null, subject.name),
          h('span.smb-spacer'),
          h('span.smb-meta', null, total + ' 节点')),
        h('div.smb-left__body', null,
          notesReady ? h('div.smb-left__switch', { role: 'group', 'aria-label': '左栏内容' },
            h('button', {
              type: 'button', 'data-proto': 'left-pane-course',
              'aria-pressed': pane === 'course' ? 'true' : 'false',
              onClick: () => setPane('course'),
            }, '课程'),
            h('button', {
              type: 'button', 'data-proto': 'left-pane-notes',
              'aria-pressed': pane === 'notes' ? 'true' : 'false',
              onClick: openNotes,
            }, '笔记')) : null,
          showNotes
            ? h('div.studymate-notes', { 'data-proto': 'learning-notes-tree' },
              h(notesBridge.LearningNotesTree, {
                bridge: notesContext.bridge, scope: notesContext.scope, subject, node,
                onOpen: (ref, id) => { if (notesContext.ensureNotes) notesContext.ensureNotes(); if (onOpenNotes) onOpenNotes(ref, id); },
              }))
            : [
              h('div.smb-left__title', { key: 'nodes-title' }, h('b', null, '节点')),
              h(NodeTree, { key: 'nodes', subject, node, onLesson }),
              h('div.smb-left__title', { key: 'fold-title', style: { marginTop: 12 } }, h('b', null, '附在科目上的东西')),
              h(Fold, { key: 'glossary', title: '术语表', count: terms, open: fold.glossary, onToggle: () => toggle('glossary') },
                h(GlossaryBody, { groups: subject.glossary || [] })),
              h(Fold, { key: 'resources', title: '参考资源', count: resources, open: fold.resources, onToggle: () => toggle('resources') },
                h(ReferenceFoldBody, { subject })),
              h(Fold, { key: 'records', title: '学习记录', count: (subject.records || []).length, open: fold.records, onToggle: () => toggle('records') },
                h(RecordsBody, { records: subject.records || [] })),
              h(Fold, { key: 'mis', title: '误解记录', count: (subject.misconceptions || []).length, open: fold.mis, onToggle: () => toggle('mis') },
                h(MisconceptionBody, { items: subject.misconceptions || [] })),
            ]),
        h('div.smb-left__foot', null,
          (subject.status || '进行中') + ' · ' + done + '/' + total + ' 已学完'));
    }

    /**
     * 画布装不下并排时的降级形态：这一栏**盖在正文上**，顶上一条看得见的说明 + 一条出路。
     * 「说明」回答为什么它不并排，「出路」是这一栏照样能用——学生点得到、做得成题。
     * 只有画布不足时才走到这里（planPanes 算出来装不下），所以不必再解释别的。
     *
     * 内容用 `body` 传而不是 `children`：夹具用的 mini-react 不是真 React，它调函数组件时
     * 不把 children 放进 props（`Fold` 那几个折叠块在套件里就是这么渲染成空壳的）。而
     * 「抽屉里的题目点得到、选得动」正是 #88 要取证的东西——用 children 的话套件里取不到。
     */
    function PaneDrawer({ side, width, label, body, onClose }) {
      return h('aside.smb-drawer.smb-drawer--' + side, {
        style: { width: width + 'px' }, 'data-proto': 'pane-drawer', 'data-side': side,
      },
        h('div.smb-drawer__note', null,
          h('b', null, '窗口太窄'),
          h('span', null, '装不下并排的' + label + '栏，先盖在正文上；拉宽窗口就并排。'),
          h('button.smb-btn', { 'data-proto': 'pane-drawer-close', onClick: onClose }, '收起')),
        h('div.smb-drawer__body', null, body));
    }

    /**
     * 第三级 · 课件阅读页（**三栏**）。规格 §4.1：
     * 左导航 / 中正文 / 右检查器，左右栏**默认收起**——读正文时不该被抢宽度，
     * 收起时各留一条窄轨，点一下就滑出来；正文里的题目标记直接展开右栏并定位。
     */
    function LessonPage({
      subject, node, lesson, attempts, record, drafts, recordDraft, onDraftBlur,
      labRuns, onLabRun, onLesson, onQuote, quotes, onQuoteClear,
      widths, onResizePane, hostKit, annotations, onAnnotationsWrite, readOnly,
      notesContext, onSubject, onOpenLessonNote, missing = false,
    }) {
      const [wantLeft, setWantLeft] = useState(false);
      const [wantRight, setWantRight] = useState(false);
      // 学生最近要的那一栏：画布只够让一栏降级成抽屉时，这个位归它（见 planPanes）
      const [asked, setAsked] = useState(null);
      const [tab, setTab] = useState('题目');
      const [focus, setFocus] = useState(null);
      const frameRef = useRef(null);
      // 正文列（`.smb-doc`）：高亮覆盖层的坐标锚，也是划选捕获认 `[data-line]` 块的范围
      const docRef = useRef(null);
      /* 标注（③④）的界面状态：
         · annotSel     划选后的「高亮并写注释」浮动按钮（`{ranges, top, left}`）
         · annotEditor 小编辑器（新建 / 编辑）
         · annotPopover 点行内小标记打开的弹层
         · annotSelected 列表里被 checkbox 选中的标注 id（④ 拼引用用）
         · annotOpen    本页标注列表展不展开 */
      const [annotSel, setAnnotSel] = useState(null);
      const [annotEditor, setAnnotEditor] = useState(null);
      const [annotPopover, setAnnotPopover] = useState(null);
      const [annotSelected, setAnnotSelected] = useState(() => new Set());
      const [annotOpen, setAnnotOpen] = useState(false);
      // 正文滚动区的位置与「读到哪一节」都归它管（切视图回来要回到原位，见 #76）
      const reading = useReadingPosition(subject.slug + '/' + node.id, lesson);
      const bodyRef = reading.bodyRef;
      const activeSection = reading.section;
      const annotItems = (annotations && Array.isArray(annotations.items)) ? annotations.items : [];
      const annotLayout = useAnnotationLayout(docRef, annotations, lesson);
      // 先拿视口宽当第一猜，ResizeObserver 量到真画布后立刻纠正——不然首帧两条栏会闪一下
      const [frame, setFrame] = useState(() => (typeof window === 'undefined' ? 0 : window.innerWidth));
      // 两条窄轨的实际总宽。0 是「还没量到」：两条栏默认收起，这一帧算出来的栏宽与它无关，
      // 量到之后（effect 就在挂载后跑）才可能有人点开栏。
      const [rails, setRails] = useState(0);
      // 同上，但**按侧记**（`{ left, right }`）：把手只贴自己那一侧的那条窄轨（见 handleAt），
      // 而 `rails` 是两条的和，只喂画布预算（planPanes / clamp*）。
      const [railWidths, setRailWidths] = useState({ left: 0, right: 0 });
      const [quoteCandidate, setQuoteCandidate] = useState(null);
      const [codeFocus, setCodeFocus] = useState(null);

      useEffect(() => {
        const root = frameRef.current;
        if (!root) return undefined;
        const measure = () => {
          setFrame(root.getBoundingClientRect().width);
          // 窄轨宽从**渲染出来的窄轨**上量：宽的唯一出处是 CSS 的 --smb-rail（别在这儿再写一遍）
          let total = 0;
          const sides = { left: 0, right: 0 };
          const bars = root.querySelectorAll('.smb-railbar');
          bars.forEach((bar) => {
            const width = bar.getBoundingClientRect().width;
            total += width;
            // 右边那条认成 right；别把两条的和记给同一侧，把手会因此偏一条窄轨
            sides[bar.classList.contains('smb-railbar--right') ? 'right' : 'left'] += width;
          });
          if (bars.length) {
            setRails(Math.round(total));
            const left = Math.round(sides.left), right = Math.round(sides.right);
            setRailWidths((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
          }
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(root);
        return () => observer.disconnect();
      }, []);

      useEffect(() => {
        const onUp = (event) => {
          const live = window.getSelection();
          // 点工具条 / 编辑器 / 弹层自己：浏览器会把选区折叠成空，但这一下不是「学生不要标了」
          const target = event && event.target;
          const insideAnnot = !!(target && typeof target.closest === 'function' && target.closest('.smb-annot'));
          const candidate = readAnnotationSelection(live, docRef.current, lesson);
          setAnnotSel((prev) => {
            if (insideAnnot) return prev;
            if (!candidate) return null;
            const doc = docRef.current;
            // 选区矩形 → `.smb-doc` 坐标系：浮动按钮贴着选中的那一段上沿
            let top = 0;
            let left = 0;
            if (doc && candidate.box && typeof doc.getBoundingClientRect === 'function') {
              const docRect = doc.getBoundingClientRect();
              top = Math.max(0, candidate.box.top - docRect.top - 34);
              left = Math.max(36, Math.min(candidate.box.left - docRect.left, Math.max(36, doc.clientWidth - 36)));
            }
            return { ranges: candidate.ranges, top, left };
          });
        };
        document.addEventListener('mouseup', onUp);
        document.addEventListener('touchend', onUp);
        return () => {
          document.removeEventListener('mouseup', onUp);
          document.removeEventListener('touchend', onUp);
        };
      }, [lesson]);

      useEffect(() => {
        setQuoteCandidate(null);
        if (readOnly) return undefined;
        // 读取实际选区，鼠标在正文外松开、键盘与触屏划选都走同一个入口。
        const update = () => {
          const selection = window.getSelection();
          const anchor = selection && selection.anchorNode;
          const element = anchor && (anchor.nodeType === 1 ? anchor : anchor.parentElement);
          const section = element && element.closest('.smb-sec-block');
          const doc = docRef.current;
          setQuoteCandidate(doc && section && doc.contains(section)
            ? captureQuote(null, selection, doc, node.lesson || '') : null);
        };
        document.addEventListener('selectionchange', update);
        return () => document.removeEventListener('selectionchange', update);
      }, [subject.slug, node.id, node.lesson, lesson, readOnly]);

      function addQuote(selected) {
        onQuote(selected);
        window.getSelection()?.removeAllRanges();
        setQuoteCandidate(null);
        setAnnotSel(null);
        setAsked('right');
        setTab('问答');
        setWantRight(true);
      }

      // 换课 / 换节点：标注的界面状态（选区、编辑器、弹层、多选）不跟过去
      useEffect(() => {
        setAnnotSel(null);
        setAnnotEditor(null);
        setAnnotPopover(null);
        setAnnotSelected(new Set());
        setAnnotOpen(false);
      }, [subject.slug, node.id]);

      useEffect(() => {
        setCodeFocus(null);
      }, [subject.slug, node.id, lesson]);

      // 存下来的宽度 → 实际宽度（并排装不下就降级成抽屉，见 planPanes）；
      // want* 是学生的意图，不因画布变化被改掉
      const plan = planPanes(frame, { left: wantLeft, right: wantRight }, widths, rails, asked);
      const leftWidth = plan.left;
      const rightWidth = plan.right;
      const leftDrawer = plan.drawer && plan.drawer.side === 'left' ? plan.drawer.width : 0;
      const rightDrawer = plan.drawer && plan.drawer.side === 'right' ? plan.drawer.width : 0;
      // 'column' 并排 / 'drawer' 盖在正文上 / 'off' 收起。窄轨与把手两种开着的样子都要认
      const leftMode = leftWidth > 0 ? 'column' : (leftDrawer ? 'drawer' : 'off');
      const rightMode = rightWidth > 0 ? 'column' : (rightDrawer ? 'drawer' : 'off');
      const leftOpen = leftMode !== 'off';
      const rightOpen = rightMode !== 'off';
      // 开着的栏是哪种形态，就把把手贴到哪种形态的内侧边缘上：抽屉也要能拖（拖的是它的宽）。
      // 落点走模块级的 handleAt，它只加**自己那一侧**的窄轨（railWidths），不是两条的和。
      const resize = useCallback((side, wanted) => {
        const other = side === 'left' ? rightWidth : leftWidth;
        const drawer = (side === 'left' ? leftMode : rightMode) === 'drawer';
        onResizePane(side, drawer
          ? clampDrawer(side, wanted, frame, rails, other)
          : clampPane(side, wanted, frame, rails, other));
      }, [frame, rails, leftWidth, rightWidth, leftMode, rightMode, onResizePane]);
      const reset = useCallback((side) => onResizePane(side, PANE_LIMITS[side].fallback), [onResizePane]);

      const groups = useMemo(() => (node.anchors || []).map((anchor, index) => ({
        index, anchor,
        questions: (anchor.resolution || 'missing') === 'resolved' ? (node.pool[anchor.keys[0]] || []) : [],
      })), [node]);
      // 作答完成度由宿主算好（node.attempts.coverage）：题答完没有、每个锚点答对没有。
      // 它只是**当场读数**，不是进度——没这个字段（旧宿主 / 旧 payload）就退回原来的数法。
      const coverage = (node.attempts && node.attempts.coverage) || null;
      const total = coverage ? coverage.total : groups.reduce((n, group) => n + group.questions.length, 0);
      let answered = coverage ? coverage.answered : 0;
      if (!coverage) {
        attempts.forEach((value, key) => { if (key.indexOf(node.id + '|') === 0) answered++; });
      }
      const complete = !!(coverage && coverage.complete);

      // 笔记：与无界侧栏共用同一份 store。`ensureNotes()` 只负责让外层把常驻的笔记面板
      // 挂起来（Board 是唯一落盘 owner），本页不读笔记 API、也不在本地存一份正文。
      const notesReady = !!(notesContext && notesContext.bridge && notesBridge
        && typeof notesBridge.LearningNotesPanel === 'function');

      // 同一个 tab 再点一次就收起——收起是默认态，来回切不用找按钮
      const openTab = (name) => {
        if (name === '笔记' && notesContext && notesContext.ensureNotes) notesContext.ensureNotes();
        setAsked('right');
        if (wantRight && tab === name) { setWantRight(false); return; }
        setTab(name);
        setWantRight(true);
      };
      const openQuestion = (index) => { setAsked('right'); setTab('题目'); setWantRight(true); setFocus({ index, node: node.id }); };
      // 左栏笔记树选中一条：这是「打开」，不是开关——右栏已经停在笔记 tab 时也必须保持
      // 打开（学生刚点的是另一条笔记，不能因为同 tab 再把整栏收掉）。窄轨上的「笔记」
      // 才沿用 openTab 的来回切。
      const openNotesTab = (ref, id) => {
        if (ref && onOpenLessonNote && !onOpenLessonNote(ref, id)) return;
        if (notesContext && notesContext.ensureNotes) notesContext.ensureNotes();
        setAsked('right');
        setTab('笔记');
        setWantRight(true);
      };

      const index = subject.nodes.findIndex((n) => n.id === node.id);
      const prev = subject.nodes[index - 1];
      const next = subject.nodes[index + 1];
      // `openLesson` 只服务 `::: related` 指向本科目另一课的那一条（#202）：它必须走**同一条**
      // 打开路径——左栏节点树与「上一课 / 下一课」用的就是这个 props 上的 `onLesson`
      // （最外层拿到的 `goLesson`：换 slug / nodeId / 视图），所以这里不另立路由、不另写渲染。
      const ctx = { subject, node, assetBase: '', renderAnchor: null, openLesson: (id) => onLesson(subject, id) };
      const markerCtx = Object.assign({}, ctx, {
        codeFocus, onCodeFocus: setCodeFocus,
        renderAnchor: (block) => {
          const group = groups[block.quizIndex] || { questions: [] };
          return h(QuizMarker, {
            anchor: group.anchor || { text: block.anchor, resolution: 'missing', keys: [], level: block.level },
            index: block.quizIndex, count: group.questions.length, onOpen: openQuestion,
          });
        },
      });
      function jumpToCode(selected) {
        const doc = docRef.current;
        const block = doc?.querySelector('.smb-code[data-line="' + selected.block.line + '"]');
        const row = block?.querySelectorAll('.smb-code__line')[selected.hits[0]];
        if (!row) return;
        setCodeFocus({ ...selected, anchor: null });
        row.tabIndex = -1;
        row.focus({ preventScroll: true });
        row.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      }
      const askOpen = rightOpen && tab === '问答';
      const lessonFile = node.lesson || '';
      const lessonQuotes = useMemo(() => quotes?.filter((quote) => quote.anchor?.lesson === lessonFile) || [], [quotes, lessonFile]);
      const popoverItem = annotPopover
        ? (annotItems.find((one) => one.id === annotPopover.id) || null)
        : null;

      /* ── 标注（③）的五个动作：新建 / 编辑 / 删除 / 重指 / 提问 ──────────────
         全部只改本地这一格并交给最外层的写队列（onAnnotationsWrite 收的是**下一份完整数组**）。
         只读模式（导出页）走不到这里：界面上那几个入口根本不渲染。 */

      /** 编辑器落点：相对 `.smb-doc` 夹进正文列，别撑出右边缘。 */
      function editorPlacement(anchor) {
        const doc = docRef.current;
        const width = doc && doc.clientWidth ? doc.clientWidth : 640;
        const box = anchor || { top: 16, left: 16 };
        return {
          top: Math.max(4, Number(box.top) || 0),
          left: Math.max(8, Math.min(Number(box.left) || 0, Math.max(8, width - 300))),
        };
      }

      function openCreateEditor() {
        if (readOnly || !annotSel) return;
        const place = editorPlacement(annotSel);
        setAnnotEditor({ mode: 'create', ranges: annotSel.ranges, note: '', top: place.top, left: place.left });
        setAnnotSel(null);
      }

      function openAnnotationEditor(item, anchor) {
        if (readOnly) return;
        const popover = annotPopover;
        const place = editorPlacement(anchor || (popover ? { top: popover.top + 24, left: popover.left } : { top: 16, left: 16 }));
        setAnnotPopover(null);
        setAnnotEditor({ mode: 'edit', id: item.id, note: item.note || '', top: place.top, left: place.left });
      }

      /** 保存：新建 = 追加一条；编辑 = 只换这一条的 note 与 modified。整份数组写回。 */
      function saveAnnotationDraft(noteText) {
        const draft = annotEditor;
        if (!draft || readOnly) return;
        const note = String(noteText == null ? '' : noteText);
        const stamp = nowIso();
        if (draft.mode === 'edit') {
          const nextItems = annotItems.map((one) => (one.id === draft.id
            ? Object.assign({}, one, { note, modified: stamp })
            : one));
          onAnnotationsWrite(node, nextItems);
        } else {
          const item = {
            id: newId('an-'),
            note,
            ranges: Array.isArray(draft.ranges) ? draft.ranges : [],
            created: stamp,
            modified: stamp,
          };
          onAnnotationsWrite(node, annotItems.concat([item]));
        }
        setAnnotEditor(null);
        setAnnotSel(null);
      }

      function deleteAnnotationById(id) {
        if (readOnly) return;
        onAnnotationsWrite(node, annotItems.filter((one) => one.id !== id));
        setAnnotEditor(null);
        setAnnotPopover(null);
      }

      /**
       * 「重新指定到当前段落」：逐段走内核 `reassignRange`（已经 resolved 的段原样保留）。
       * 一段都指不出来时什么都不写——按钮那边已经禁用并写了原因，别假装成功。
       */
      function reassignAnnotation(item) {
        if (readOnly) return;
        const ranges = (item.ranges || []).map((range) => {
          const info = resolveRange(range, flattenBlocks(lesson.blocks));
          if (info.state === 'resolved') return info.range;
          return reassignRange(range, lesson.blocks);
        }).filter(Boolean);
        if (!ranges.length) return;
        const nextItems = annotItems.map((one) => (one.id === item.id
          ? Object.assign({}, one, { ranges, modified: nowIso() })
          : one));
        onAnnotationsWrite(node, nextItems);
      }

      /** 点列表里那一条：滚到对应高亮（原文已变、没有高亮的就停在原地）。 */
      function jumpToAnnotation(id) {
        const doc = docRef.current;
        if (!doc) return;
        const all = doc.querySelectorAll('[data-annotation-id]');
        for (let i = 0; i < all.length; i++) {
          if (all[i].getAttribute('data-annotation-id') !== id) continue;
          if (typeof all[i].scrollIntoView === 'function') {
            try { all[i].scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (error) { all[i].scrollIntoView(); }
          }
          return;
        }
      }

      function toggleAnnotationSelected(id) {
        setAnnotSelected((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id); else next.add(id);
          return next;
        });
      }

      /**
       * ④：把多选标注拼成**一条**引用，走现成的 quote 机制（`onQuote` → 面板 chip → 会话草稿）。
       * 顺序按列表顺序（`annotItems` 的次序），所以同样多选两次拼出来的文本逐字相同。
       * 同时把右栏切到「问答」tab：AskPanel 挂载后会 retain 当前科目的答疑会话。
       */
      function askWithAnnotations() {
        if (readOnly) return;
        const chosen = annotItems.filter((one) => annotSelected.has(one.id));
        if (!chosen.length) return;
        const composed = annotationQuoteFor(chosen, { path: node.lesson || '', blocks: lesson.blocks });
        if (!composed.text) return;
        onQuote(composed);
        openTab('问答');
      }

      /**
       * 「带进答疑」：题干 + 我的作答拼成一条引用，切到问答 tab 并把引用插进会话草稿。
       *
       * 宿主**没有提交钩子**（见 `putQuoteInDraft` 上方的注释）：插件只能预填草稿，不能替
       * 学生按发送。`anchor.lesson` 必须是当前课件文件名，否则 LessonPage 的课件过滤
       * 会把 chip 丢掉（`quote.anchor.lesson === lessonFile`）。
       */
      function askWithAnswer(item, kind, text) {
        if (readOnly) return;
        const answer = capAnswerText(text).trim();
        if (!answer) return;
        onQuote(answerQuoteFor(item, kind, answer, lessonFile));
        openTab('问答');
      }

      // 两条栏的内容先取出来：同一份要挨着两种形态用（并排的一栏 / 盖在正文上的抽屉）
      const nav = h(LessonNav, {
        subject, node, onLesson, notesContext,
        onOpenNotes: openNotesTab,
      });
      const inspector = h(Inspector, {
        tab, onTab: (name) => { setAsked('right'); setTab(name); }, node, subject, groups, total, answered,
        attempts, record, drafts, recordDraft, onDraftBlur, onAskAnswer: askWithAnswer,
        labRuns, onLabRun, focus, quotes: lessonQuotes, onQuoteClear, hostKit, notesContext,
      });

      return h('div.smb-lesson', {
        ref: frameRef,
        'data-left': leftOpen ? '1' : '0', 'data-right': rightOpen ? '1' : '0',
        // 形态也报出来：套件按它分辨「并排」与「盖在正文上」，人看截图时也少猜一层
        'data-left-mode': leftMode, 'data-right-mode': rightMode,
      },
        h('div.smb-railbar', null,
          h('button.smb-rail', {
            'data-proto': 'toggle-left', 'aria-expanded': leftOpen ? 'true' : 'false',
            title: leftOpen ? '收起节点树' : '展开节点树',
            onClick: () => { setAsked('left'); setWantLeft((v) => !v); },
          }, h('span.smb-rail__ico', { 'aria-hidden': 'true' }, '☰'), h('span.smb-rail__label', null, '节点'))),

        leftMode === 'column' ? h('aside.smb-left', { style: { width: leftWidth + 'px' } }, nav) : null,
        leftMode === 'drawer' ? h(PaneDrawer, {
          side: 'left', width: leftDrawer, label: '节点', body: nav, onClose: () => setWantLeft(false),
        }) : null,

        // 把手贴在每条栏的内侧边缘；收起时留在窄轨边上，拖一下即展开（规格 §4.4）
        h(PaneHandle, {
          side: 'left', base: widths.left, value: leftMode === 'drawer' ? leftDrawer : leftWidth,
          collapsed: !leftOpen,
          style: { left: handleAt('left', railWidths, leftMode, leftWidth, leftDrawer) + 'px' },
          onResize: (next) => resize('left', next), onReset: () => reset('left'),
          onExpand: () => { setAsked('left'); setWantLeft(true); },
        }),

        h('div.smb-center', null,
          // 顶部**一条**（#89 条目 12）：第几课 + 课件标题 + 标签 + 小节跳转，右端是作答进度。
          // 原来标题与小节是两条，各自只占左边一小截；合成一条之后两样都在这条上，
          // 窄画布下这条自己换行（`.smb-center__head` 的 flex-wrap）。
          h('div.smb-center__head', null,
            h('span.smb-center__no', null, '第 ' + (node.number || '?') + ' 课'),
            h('span.smb-center__name', null, node.title),
            h('span.smb-chip.smb-chip--kind', null, node.kind),
            h('span.smb-chip.smb-chip--' + node.tier, { title: '旧词表：' + node.raw_status },
              h('i.smb-dot.smb-dot--' + node.tier), node.tier),
            node.lab ? h('span.smb-chip', null, 'lab') : null,
            complete ? h('span.smb-chip.smb-chip--done', {
              title: '作答 ' + answered + '/' + total + ' · 答对 ' + coverage.right
                + (coverage.every_anchor_right ? ' · 每个锚点都答对过' : ' · 还有锚点没答对过'),
            }, '题已答完') : null,
            // 小节跳转：原来在滚动区里 sticky 着（`.smb-secsbar`），现在挂在顶部这一条上——
            // 这一条不跟正文滚，所以跳转一直在，还不占正文的滚动高度。
            h('nav.smb-secs', { 'aria-label': '本节目录' }, lesson.sections.map((section) => h('button.smb-sec', {
              key: section.id, 'aria-current': section.index === activeSection ? 'true' : 'false',
              onClick: () => {
                const el = document.getElementById(section.id);
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
              },
            }, section.title))),
            h('span.smb-spacer'),
            h('span.smb-meta', null, '作答 ' + answered + '/' + total)),
          // 本页标注（③）：正文上方一条可展开的列表。放在滚动区**外面**：展开它不挤正文，
          // 正文里划选也永远不会落在这块界面里（选区捕获只认 `.smb-doc` 里的块）。
          h(AnnotationPanel, {
            annotations, lesson, readOnly,
            open: annotOpen,
            selected: annotSelected,
            error: annotations && annotations.note ? annotations.note : '',
            onToggleOpen: () => setAnnotOpen((open) => !open),
            onToggleSelect: toggleAnnotationSelected,
            onJump: jumpToAnnotation,
            onReassign: reassignAnnotation,
            onEdit: (item) => openAnnotationEditor(item, { top: 16, left: 16 }),
            onAsk: askWithAnnotations,
          }),
          h('div.smb-center__body', { ref: reading.attach },
            h('article.smb-doc', { ref: docRef },
              h('header.smb-doc__head', null,
                h('p.smb-hero__eyebrow', null, subject.name + ' · 第 ' + (node.number || '?') + ' 课'),
                h('h1', null, node.title),
                node.objective ? h('p.smb-goal', null, h('b', null, '本节目标：'), inlineNodes(node.objective, 'goal')) : null,
                // 题答完 ≠ 学完：完成度只是证据，进度三档仍由总控按证据推（写入边界见 ADR-0010）。
                // 只在还没开始时提示一次；学习中/已学完不再推销这句话。
                complete && node.tier === '未开始' ? h('p.smb-note.smb-note--info', null,
                  h('b', null, '这一课的题都答完了'),
                  '完成度只是证据，进度仍由总控按证据推——跟它说一声「这一课学完了」，它会按规则把这一课置为「学习中」',
                  coverage.every_anchor_right
                    ? '（每个锚点都答对过一次了。）'
                    : '（还有锚点没答对过，说的时候可以补一句。）') : null),
              // 当前阅读位置的只读读数。挂在 `<template>` 里：它的内容不进渲染树、不参与
              // 排版、不会被任何选择器当正文——位置恢复只在滚动与切视图的那一瞬间成立，
              // 从外面看不见也测不到，所以留一个能读的出口给浏览器套件
              // （`scripts/tests/browser/reading_position_test.mjs`）。这不是给学生看的控件。
              missing
                ? h(MissingLessonNotice, { key: 'missing', subject, node, onSubject })
                : [
                  h('template', {
                    key: 'position',
                    'data-proto': 'reading-position',
                    // `<template>` 的子节点由浏览器搬进 content，React 认的是 innerHTML 属性，
                    // 所以这里写成一串属性文本。值全是自己算出来的整数，没有外部输入。
                    dangerouslySetInnerHTML: { __html: '<i data-section="' + activeSection + '"' + reading.mdAttrs() + '></i>' },
                  }),
                  lesson.sections.map((section) => h('section.smb-sec-block', { key: section.id, id: section.id, 'data-section': section.index },
                    h('h2', null, section.title),
                    h(Blocks, { blocks: section.blocks, ctx: markerCtx }))),
                ],
              node.lab ? h('section.smb-note.smb-note--brand', null,
                h('div', null,
                  h('b', null, '这一课的 lab · ' + node.lab.dir),
                  h('div', null, (node.lab.readme || '').split('\n').filter((l) => l.trim() && !l.startsWith('#'))[0] || ''),
                  h('div.smb-labfiles', null, node.lab.files.map((file, i) => h('code', { key: i }, file))),
                  h('div.smb-meta', null, '实操题的判分由 Host 半代跑你本地的测试命令，输出原样记进作答数据——' + '交付物题的「题目」tab 里有「跑一次」。'))) : null,
              h('nav.smb-navfoot', null,
                prev ? h('button.smb-btn', { onClick: () => onLesson(subject, prev.id) }, '← ' + prev.title) : h('span'),
                next ? h('button.smb-btn', { onClick: () => onLesson(subject, next.id) }, next.title + ' →') : h('span.smb-meta', null, '这是最后一个节点')),

              /* 高亮覆盖层（③）：绝对定位在正文列里，矩形来自 Range.getClientRects()。
                 正文的 DOM 不重写、不拆文本节点——这一层只画，不改字。 */
              h('div.smb-annot.smb-annot-layer', { 'aria-hidden': 'true' },
                annotLayout.rects.map((rect) => h('div.smb-annot__hl', {
                  key: rect.key, 'data-annotation-id': rect.id, 'data-proto': 'annotation-highlight',
                  style: { top: rect.top + 'px', left: rect.left + 'px', width: rect.width + 'px', height: rect.height + 'px' },
                }))),
              h('div.smb-annot.smb-annot-layer', null,
                annotLayout.markers.map((marker) => h('button.smb-annot__marker', {
                  key: marker.id, type: 'button', 'data-annotation-id': marker.id, 'data-proto': 'annotation-marker',
                  title: '第 ' + marker.index + ' 条标注：点开看注释',
                  style: { top: marker.top + 'px', left: marker.left + 'px' },
                  onClick: () => {
                    const doc = docRef.current;
                    const width = doc && doc.clientWidth ? doc.clientWidth : 640;
                    setAnnotPopover({
                      id: marker.id,
                      top: marker.top + 18,
                      left: Math.max(8, Math.min(marker.left, Math.max(8, width - 300))),
                    });
                  },
                }, String(marker.index)))),

              annotSel && !readOnly ? h('button.smb-annot.smb-annot__pick', {
                type: 'button', 'data-proto': 'annotation-pick',
                style: { top: annotSel.top + 'px', left: annotSel.left + 'px' },
                onClick: openCreateEditor,
              }, '高亮并写注释') : null,

              annotEditor ? h(AnnotationEditor, {
                mode: annotEditor.mode,
                initialNote: annotEditor.note || '',
                top: annotEditor.top,
                left: annotEditor.left,
                onSave: saveAnnotationDraft,
                onCancel: () => setAnnotEditor(null),
                onDelete: () => { if (annotEditor.id) deleteAnnotationById(annotEditor.id); },
              }) : null,

              annotPopover && popoverItem ? h(AnnotationPopover, {
                item: popoverItem,
                top: annotPopover.top,
                left: annotPopover.left,
                readOnly,
                onEdit: () => openAnnotationEditor(popoverItem),
                onDelete: () => deleteAnnotationById(popoverItem.id),
                onClose: () => setAnnotPopover(null),
              }) : null)),
          !readOnly && quoteCandidate ? h('button.smb-askchip', {
            type: 'button', 'data-proto': 'qa-chip',
            // 按下时保留所选文本，确认动作仍由按钮的 click 统一处理。
            onPointerDown: (event) => event.preventDefault(),
            onClick: () => addQuote(quoteCandidate),
          }, '就这段问一句') : null),

        codeFocus?.anchor ? h(CodePeek, { focus: codeFocus, onDismiss: setCodeFocus, onJump: jumpToCode }) : null,

        rightMode === 'column' ? h('aside.smb-right', { style: { width: rightWidth + 'px' } }, inspector) : null,
        // 并排给不了就盖在正文上：说明条 + 收起在 PaneDrawer 里，题目照样点得到（#88）
        rightMode === 'drawer' ? h(PaneDrawer, {
          side: 'right', width: rightDrawer, label: tab, body: inspector, onClose: () => setWantRight(false),
        }) : null,

        h(PaneHandle, {
          side: 'right', base: widths.right, value: rightMode === 'drawer' ? rightDrawer : rightWidth,
          collapsed: !rightOpen,
          style: { right: handleAt('right', railWidths, rightMode, rightWidth, rightDrawer) + 'px' },
          onResize: (next) => resize('right', next), onReset: () => reset('right'),
          onExpand: () => { setAsked('right'); setWantRight(true); },
        }),

        h('div.smb-railbar.smb-railbar--right', null,
          h('button.smb-rail', {
            'data-proto': 'toggle-quiz', 'aria-expanded': rightOpen && tab === '题目' ? 'true' : 'false',
            title: '题目', onClick: () => openTab('题目'),
          }, h('span.smb-rail__ico', { 'aria-hidden': 'true' }, '≡'), h('span.smb-rail__label', null, '题目'),
            total ? h('span.smb-rail__count', null, String(total)) : null),
          h('button.smb-rail', {
            'data-proto': 'toggle-ask', 'aria-expanded': askOpen ? 'true' : 'false',
            title: '问答', onClick: () => openTab('问答'),
          }, h('span.smb-rail__ico', { 'aria-hidden': 'true' }, '？'), h('span.smb-rail__label', null, '问答')),
          notesReady ? h('button.smb-rail', {
            'data-proto': 'toggle-notes',
            'aria-expanded': rightOpen && tab === '笔记' ? 'true' : 'false',
            title: '笔记', onClick: () => openTab('笔记'),
          }, h('span.smb-rail__ico', { 'aria-hidden': 'true' }, '✎'), h('span.smb-rail__label', null, '笔记')) : null));
    }

    /**
     * 节点还没有课件内容文件：别把学生弹回主页，就地说明并给一条回去的路。
     * 这一屏**不进三栏壳**——没有正文可读，左右栏也就没有内容可放。
     */
    function MissingLesson({ subject, node, onSubject }) {
      return h('div.smb-wrap', null,
        h('button.smb-crumb', { onClick: () => onSubject(subject) }, '← ' + subject.name),
        h('header.smb-doc__head', null,
          h('p.smb-hero__eyebrow', null, rt('lesson_number', { name: subject.name, n: node.number || '?' })),
          h('h1', null, node.title),
          h('div.smb-doc__chips', null,
            h('span.smb-chip.smb-chip--kind', null, node.kind),
            h('span.smb-chip.smb-chip--' + node.tier, null, h('i.smb-dot.smb-dot--' + node.tier), tierText(node.tier)))),
        h('div.smb-empty', null, rt('missing_lesson')),
        node.objective ? h('p.smb-goal', null, h('b', null, rt('objective')), inlineNodes(node.objective, 'mg')) : null,
        node.notes ? h('div.smb-note', null, h('div', null, h('b', null, rt('progress_notes')), h('div', null, node.notes))) : null);
    }

    /**
     * 三栏壳里「没有课件正文」的那一块：说明 + 进度笔记 + 回科目主页的出路。
     * 与 `MissingLesson` 同一句话，但后者还带自己的页头且不进三栏；这里由 `LessonPage`
     * 的页头兜住标题与目标，只补「缺课件」这件事。学习端与右栏笔记因此能同时打开：
     * 没有正文可读时，右栏的笔记 tab 仍然可用（笔记本来就是另一份数据）。
     */
    const EMPTY_LESSON = { meta: {}, blocks: [], sections: [] };
    function MissingLessonNotice({ subject, node, onSubject }) {
      return h('div.smb-missing', { 'data-proto': 'missing-lesson-notice' },
        h('button.smb-crumb', { onClick: () => onSubject && onSubject(subject) }, '← ' + subject.name),
        h('div.smb-empty', null, rt('missing_lesson')),
        node.notes ? h('div.smb-note', null, h('div', null, h('b', null, rt('progress_notes')), h('div', null, node.notes))) : null);
    }

    /* ── 常驻：搜索 + 问答面板 ─────────────────────────────────────────────── */

    const KIND_ORDER = ['正文', '题目', '术语', '大纲', '学习记录', '误解'];
    /* 面板空态里那句话与上面这张表同源：类目改了、这里跟着改，不再两处各写一遍。
       `大纲` 在界面上叫「节点元信息」（规格 §4.5 第 5 条的说法），只有它换了叫法。 */
    const KIND_LABEL = { 大纲: '节点元信息' };
    const KIND_LIST_TEXT = KIND_ORDER.map((kind) => KIND_LABEL[kind] || kind).join('、');

    /**
     * 一条命中「在哪」：**科目 → 节点 →** 这一条自己的补充（目标 / 选项 / 别名 / 日期…）。
     *
     * 为什么科目与节点排在最前：跨科目搜索里同一句话可能来自任何一门课，学生扫一眼就得看出
     * 「这条属于哪门科目、哪个节点」。这一行容不下时是被省略号截掉的，截掉的应该是补充，
     * 不是出处。节点为空的命中（术语 / 学习记录 / 误解只挂在科目上）就退到科目。
     *
     * 补充与类别同名时丢掉：没有 front matter 标题、又一个小节标题都没有的一课，隐含小节名
     * 恰好也叫「正文」（`parseLesson` 的兜底），不丢的话那一条会印成「正文 正文 正文」。
     */
    function hitWhere(hit) {
      const kind = KIND_LABEL[hit.kind] || hit.kind;
      return [
        hit.subject ? hit.subject.name : '',
        hit.node ? hit.node.title : '',
        hit.label === kind || hit.label === hit.kind ? '' : hit.label,
      ].map((one) => oneLine(one)).filter(Boolean).join(' · ');
    }
    const stripMd = (text) => String(text).replace(/\*\*/g, '').replace(/`/g, '').replace(/\$/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    /** 折行、缩进、多余空白都压成一个空格：同一段话的两种排法该算同一条命中。 */
    const oneLine = (text) => String(text == null ? '' : text).replace(/\s+/g, ' ').trim();

    /* ═══════════════════════════════════════════════════════════════════════
       跨科目搜索的索引（规格 §4.5）
       覆盖五类：课件正文、题库、术语表、学习记录与误解记录、大纲节点元信息。

       两条不变量，改这里之前先看：
         · **不落盘**：索引是派生物，每次打开面板就地重建（丢失随时重来，绝不成为第二份真相）。
         · **纯**：`buildIndex` 与它下面这组 `*Fragments` 一个 React、一个网络调用都不碰——
           这样它才可单测（`scripts/tests/test_client_search_index.mjs`）。
       ═══════════════════════════════════════════════════════════════════════ */

    /**
     * 正文里一个块 → 可搜的片段（`{ text, label }`），label 是「这条命中在哪」。
     *
     * 为什么逐类补而不是「把整个块 JSON.stringify 一遍」：搜索要能说清命中的是哪一块，
     * 而且代码块/表格里的标点会污染关键词。这里逐类取真正印在页面上的字。
     * 覆盖 #78 点名的六类（列表 / 表格 / 围栏 / 引用 / 提示块 / 配图题注）+ 三级小标题、
     * 公式、练习块、resources / related。
     */
    function blockFragments(block, where) {
      const label = where || '';
      switch (block.type) {
        case 'heading': return [{ text: block.text, label }];
        case 'para': return [{ text: block.text, label }];
        case 'quote': return [{ text: block.text, label }];
        // 块级公式：索引 LaTeX 原文（`\frac` 这类关键词搜得到），$$ 定界符不算内容
        case 'math': return [{ text: block.tex, label }];
        // 列表：条目可能是 `{ text, children }`（解析器产出），也可能还是裸字符串。
        // 两种都摊平进检索串——子项一样要搜得到，只是命中的仍是这一块。
        case 'list': {
          const out = [];
          const walk = (items) => {
            for (const item of items || []) {
              // 空条目没有字可搜：跳过它，别把 null 塞进索引（`buildIndex` 里虽然会再挡一次，
              // 但检索串的拼接不该依赖下游兜底）。裸字符串是老路径，照常收下。
              if (item == null) continue;
              if (typeof item === 'string') { out.push({ text: item, label }); continue; }
              out.push({ text: item.text, label });
              if (item.children) walk(item.children.items);
            }
          };
          walk(block.items);
          return out;
        }
        // 围栏：连语言名一起进检索串，`bash` / `java` 这类词因此搜得到（值本身仍是代码）。
        // 写死的终端块标题不再进检索串（#115）：`term` 是语言标记，已经随 lang 一起进来。
        // #116：`::: code` 的 alt 与 caption 也进**检索串**——alt 照 `::: svg` 的先例（它是
        // 「这一块说的是什么」的一句话，搜得到才用得上），caption 是框内那句解释，同样得搜得到。
        // 两者都不冒充正文文本（`text` 仍是代码原文），命中回的还是这一块。
        case 'code': return [{
          text: block.code, label,
          search: [block.lang || '', oneLine(block.caption), oneLine(block.alt)].filter(Boolean).join(' '),
        }];
        case 'table': {
          const head = (block.head || []).join(' ');
          const rows = (block.rows || []).map((row) => row.join(' '));
          return (head ? [head] : []).concat(rows).map((text) => ({ text, label }));
        }
        /* 配图：题注是 #78 点名要的；没有题注时退到 alt——配图总得有个能搜到的说法。
           `图 N` 只进检索串，不冒充题注。 */
        case 'figure': {
          const caption = oneLine(block.caption);
          return [{
            text: caption || oneLine(block.alt),
            label,
            search: [block.figureNo ? '图 ' + block.figureNo : '', oneLine(block.alt)].filter(Boolean).join(' '),
          }];
        }
        // 提示块：标题（tip/warn/note 那行）+ 块里嵌套的正文，各自成条
        case 'callout': return [{ text: block.title, label }]
          .concat(nestedFragments(block.blocks, label));
        // 练习块：题目名 + 块里嵌套的正文（练习说明往往就是最该搜到的那句话）
        case 'practice': return [{ text: block.title || block.kind, label: block.kind || label }]
          .concat(nestedFragments(block.blocks, label));
        // 参考资源 / 相关：`- 标题 | 说明`，说明进 label，链接不进（搜 URL 没意义）
        case 'resources':
        case 'related':
          return (block.items || []).map((item) => ({ text: item.text, label: item.note ? label + ' · ' + item.note : label }));
        /* 锚点标记（`::: quiz`）本身不是正文，题干走题库那一类，这里不重复索引。
           来源见 `lib/core/anchors.ts`：正文锚点与题库键的对账是纯函数域的事。 */
        case 'quiz': return [];
        // 阅读端还不认识的指令：块里剩下的原文照索引，别让内容静默搜不到
        default: return block.text ? [{ text: block.text, label }] : [];
      }
    }

    /** 容器块（提示块 / 练习块）里嵌套的正文：递归下去，标签沿用外层的。 */
    function nestedFragments(blocks, label) {
      const out = [];
      for (const inner of blocks || []) {
        for (const fragment of blockFragments(inner, label)) out.push(fragment);
      }
      return out;
    }

    /** 一份课件的全部正文片段：小节标题（h2）逐条，加上每个小节里的块。 */
    function lessonFragments(markdown) {
      const out = [];
      const lesson = parseLesson(markdown);
      for (const section of lesson.sections) {
        out.push({ text: section.title, label: '' });
        for (const block of section.blocks) {
          for (const fragment of blockFragments(block, section.title)) out.push(fragment);
        }
      }
      return out;
    }

    /**
     * 一个科目的索引条目。**去重键含科目与节点**——同名内容在另一门课里是另一条。
     *
     * 为什么非要这样：键里不含 subject/node 时（今天的写法），两门课里同样一句话只留先到的那条，
     * 点它就 `goLesson(错科目, 错节点)`——搜索把人送去错的科目。同名小节标题（「小结」）同理。
     */
    function buildIndex(subjects) {
      const hits = [];
      const seen = new Set();
      const push = (hit) => {
        if (!hit.text) return;
        const key = [hit.subject ? hit.subject.slug : '', hit.node ? hit.node.id : '', hit.kind, hit.text].join('\u0000');
        if (seen.has(key)) return;
        seen.add(key);
        // 检索串 = 文本 + 位置 + 这一条特有的补充词（语言名 / 图号 / alt）
        hit.search = [hit.text, hit.label || '', hit.search || ''].join(' ').toLowerCase();
        hits.push(hit);
      };
      for (const subject of subjects) {
        for (const node of subject.nodes || []) {
          const it = (kind, text, extra) => push(Object.assign({ kind, text: oneLine(stripMd(text)), subject, node }, extra));
          it('大纲', node.title);
          it('大纲', node.objective, { label: '目标' });
          it('大纲', node.problem, { label: '问题' });
          for (const pitfall of node.pitfalls || []) it('大纲', pitfall, { label: '坑' });
          for (const list of Object.values(node.pool || {})) {
            for (let index = 0; index < list.length; index += 1) {
              const item = list[index];
              // 缺题干的题也进索引（#174 ③）：以前 `it('题目', item.q)` 撞上
              // `push` 的 `if (!hit.text) return`，这道题就无声无息地不在索引里
              const entry = questionIndexText(item, index + 1);
              it('题目', entry.text, entry.label ? { label: entry.label } : undefined);
              for (const opt of (item.opts || [])) it('题目', opt, { label: '选项' });
            }
          }
          if (node.lesson_md) {
            for (const fragment of lessonFragments(node.lesson_md)) {
              push({
                kind: '正文', text: oneLine(stripMd(fragment.text)),
                label: fragment.label, search: fragment.search, subject, node,
              });
            }
          }
        }
        for (const group of subject.glossary || []) {
          // 分组标题（「待掌握」/「已掌握」）也算术语表的一部分：它是学生找词时的入口之一
          if (group.title) push({ kind: '术语', text: oneLine(stripMd(group.title)), label: '术语分组', subject, node: null });
          for (const term of group.terms) {
            /* 规范叫法与别名都要能搜到：`text` 放规范叫法，别名并进 `label`。
               别改回「两个 push、text 都是 term.term」——那样的去重键完全相同，
               第二次 push 必然被吃掉，别名一个字都搜不到（曾是这样）。 */
            const aliases = oneLine(term.avoid);
            push({
              kind: '术语',
              text: oneLine(term.term),
              label: (aliases ? '别名：' + aliases + '。' : '') + oneLine(stripMd(term.def)),
              subject, node: null,
            });
          }
        }
        for (const record of subject.records || []) {
          /* 学习记录的**正文**也要进索引（#78 点名）。`markdown` 是整份记录原文，
             标题/日期只回答「哪一天记的」，正文才回答「当时学了什么」。
             开头那行一级标题单独成条，别让它把「一条记录算成两条命中」。 */
          const source = String(record.markdown || '');
          const heading = /^[ \t]*#[ \t]+(.*)$/m.exec(source);
          const bodyMd = heading ? source.slice(0, heading.index) + source.slice(heading.index + heading[0].length) : source;
          push({ kind: '学习记录', text: oneLine(stripMd(bodyMd)), label: record.date, subject, node: null });
          push({ kind: '学习记录', text: oneLine(stripMd(heading ? heading[1] : '')) || record.title, label: record.date, subject, node: null });
        }
        for (const item of subject.misconceptions || []) {
          /* 误解记录的字段定型见 schemas/misconceptions.schema.json（topic / source / evidence /
             status / at）。索引 `topic` + `evidence`（证据：提问原文或作答引用）+
             旧字段里的「当时怎么解的」（`legacy.answer_summary` / `legacy.misunderstanding`）。 */
          push({ kind: '误解', text: oneLine(stripMd(item.topic)), label: oneLine(item.evidence), subject, node: null });
          const legacy = item.legacy || {};
          const answer = oneLine(legacy.answer_summary || legacy.misunderstanding);
          if (answer) push({ kind: '误解', text: oneLine(stripMd(answer)), label: oneLine(stripMd(item.topic)), subject, node: null });
        }
      }
      return hits;
    }

    function SearchPalette({ subjects, onClose, onPick }) {
      const [query, setQuery] = useState('');
      const index = useMemo(() => buildIndex(subjects), [subjects]);
      const inputRef = useRef(null);
      useEffect(() => { if (inputRef.current) inputRef.current.focus(); }, []);

      const results = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return [];
        return index.filter((hit) => hit.search.includes(q))
          .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind))
          .slice(0, 60);
      }, [index, query]);

      return h('div.smb-palette', { onClick: onClose },
        h('div.smb-palette__box', { onClick: (event) => event.stopPropagation() },
          h('div.smb-palette__input', null,
            h('span.smb-meta', null, '搜索'),
            h('input', {
              ref: inputRef, value: query, placeholder: KIND_LIST_TEXT + '…',
              onChange: (event) => setQuery(event.target.value),
            }),
            h('span.smb-kbd', null, 'Esc')),
          h('div.smb-palette__list', null,
            query.trim() === '' ? h('div.smb-empty', null, '输入关键词，跨科目搜五类内容（' + KIND_LIST_TEXT + '）。')
              : results.length === 0 ? h('div.smb-empty', null, '没搜到「' + query + '」。')
                : h(React.Fragment, null,
                  h('div.smb-meta', { style: { padding: '2px 10px' } }, results.length + ' 条命中'),
                  results.map((hit, i) => h('button.smb-hit', { key: i, onClick: () => onPick(hit) },
                    h('span.smb-hit__kind', null, KIND_LABEL[hit.kind] || hit.kind),
                    h('span.smb-hit__body', null,
                      h('span.smb-hit__text', null, hit.text.length > 96 ? hit.text.slice(0, 96) + '…' : hit.text),
                      h('span.smb-hit__where', null, hitWhere(hit)))))))));
    }

    /* ── 引用：选中正文的那一段，在捕获那一下冻成一条数据（#92）─────────────────

       为什么是**数据**而不是一个字符串：引用要能回答「这段是从哪来的」——它带着来源锚点
       （哪一课、哪一小节）。锚点必须在捕获那一下取，那之后 DOM 已经换了、实时选区也没了。

       为什么捕获函数返回的是「下一份」而不是「读到的那一份」：document 级的 mouseup 在每一次
       点击后都会冒上来，而点输入框、点面板别处、切 tab 都会让浏览器把文档选区折叠成空。
       「读到空」只说明**这一次**没划中，不说明学生不要这段引用了。所以读不出合格的一段时
       返回**上一份（同一个对象）**，React 靠同引用跳过重渲染，界面一动不动。
       清除只有两处：学生点引用上的「删掉」，或提交成功（面板那边）。 */

    /** 划中多短才算数（按**码位**数）：一两个字的选区多半是双击单词或误触，带进面板只是噪音。 */
    const QUOTE_MIN = 4;

    /** 起点落在哪一小节：沿父链往上找最近的 `section.smb-sec-block`（正文的每节都带 `data-section`）。 */
    function sectionOf(start, body) {
      let el = start && start.nodeType === 1 ? start : (start ? start.parentElement : null);
      while (el && el !== body) {
        if (el.getAttribute && el.getAttribute('data-section') !== null) {
          const head = el.querySelector ? el.querySelector('h2') : null;
          return { section: el.id || '', sectionTitle: head && head.textContent ? head.textContent.trim() : '' };
        }
        el = el.parentElement;
      }
      return { section: '', sectionTitle: '' };
    }

    /**
     * 读**这一次**的实时选区；读不出合格的一段返回 `null`。
     *
     * 四条判据缺一不可：有 range、文本够长、起点真的落在正文节点里。任何一条不成立都返回
     * `null`——调用方（`captureQuote`）据此**保留**已有的引用。别在这里返回空字符串或空引用：
     * 那会让「没划中」与「划了一段空的」变成同一件事，病根就是这么来的。
     */
    function readQuote(sel, body) {
      if (!sel || typeof sel.getRangeAt !== 'function' || sel.rangeCount === 0) return null;
      const text = String(sel).trim();
      if ([...text].length < QUOTE_MIN) return null;
      let range = null;
      try { range = sel.getRangeAt(0); } catch (error) { return null; }
      const start = range ? range.startContainer : null;
      if (!body || !start || typeof body.contains !== 'function' || !body.contains(start)
        || (range.endContainer && !body.contains(range.endContainer))) return null;
      const where = sectionOf(start, body);
      return { text, section: where.section, sectionTitle: where.sectionTitle };
    }

    /**
     * 捕获那一下：读到合格的一段就冻成 `{ text, anchor }` 换上去，读不出就**原样返回 prev**。
     * `lesson` 是这一课在工作区里的相对路径（`node.lesson`），也是「哪一课」那一半锚点。
     */
    function captureQuote(prev, sel, body, lesson) {
      const read = readQuote(sel, body);
      if (!read) return prev;
      return {
        text: read.text,
        anchor: { lesson: lesson || '', section: read.section, sectionTitle: read.sectionTitle },
      };
    }

    /** 引用来自哪：小节标题（没有就用小节 id）· 这一课的路径。缺哪一半就少写哪一半。 */
    function quoteSource(quote) {
      const anchor = (quote && quote.anchor) || {};
      const section = anchor.sectionTitle || anchor.section || '';
      return [section ? '小节「' + section + '」' : '', anchor.lesson || ''].filter(Boolean).join(' · ');
    }

    /* ═══════════════════════════════════════════════════════════════════════
       标注（③）：DOM 量法、写队列与界面

       一条标注的锚点是**纯数据**（内核 `STUDY_ANNOTATE_KERNEL_*`）：`{line, kind, hash, start, end}`。
       这一节只做三件事：把 DOM 里的选区量成同一口径的字符偏移、把标段贴回正文画高亮、
       以及把整份数组写回 Host 半。**不要重写 `inlineNodes` 去拆文本节点**：高亮是覆盖层，
       正文的 DOM 一个字都不动（拆了就没法还原、也会让公式排版与选区的对应关系漂掉）。 */

    /** 标注写入口（Host 半；载荷与回执形状见 lib/annotations-route.ts / lib/library.ts）。 */
    const ANNOTATION_ENDPOINT = '/api/studymate/annotations';
    /** 公式排版落位的 window 事件：高亮覆盖层要等公式排完再量矩形。 */
    const ANNOTATION_MATH_SETTLED = 'studymate:math-settled';

    /** 四态的界面文案：状态名用仓库四态词（resolved / stale / ambiguous / missing）。 */
    const ANNOTATION_STATE_TEXT = {
      resolved: '原文已对上',
      stale: '这条标注的原文已变',
      ambiguous: '同样的原文出现多处，无法唯一重贴',
      missing: '正文里已经找不到这条标注的原文',
    };

    /** 幂等键 / 本地 id：`crypto.randomUUID` 有就用（安全上下文里才有），没有退回时间戳+随机数。 */
    function newId(prefix) {
      try {
        if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
          return prefix + crypto.randomUUID();
        }
      } catch (error) { /* 无痕 / 非安全上下文：走兜底 */ }
      return prefix + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    }

    function nowIso() {
      try { return new Date().toISOString(); } catch (error) { return ''; }
    }

    /** 本地那一格的空形状：老 payload（没有 node.annotations）也按这个起点读。 */
    function emptyAnnotations() {
      return { items: [], version: '', present: false, pending: 0, note: '' };
    }

    /** 空态的**稳定引用**：组件里 `annotations.get(id) || EMPTY_ANNOTATIONS` 用它，否则每次渲染
        都造一个新对象，`useMemo/useCallback` 的依赖会永远在变，高亮测量进死循环（踩过）。 */
    const EMPTY_ANNOTATIONS = Object.freeze({ items: [], version: '', present: false, pending: 0, note: '' });

    /** 一条标注统一成契约形状（Host payload / 回执 / 本地新建都从这儿过一遍，坏值不抛）。 */
    function normalizeAnnotationItem(item) {
      const source = item && typeof item === 'object' ? item : {};
      return {
        id: String(source.id || newId('an-')),
        note: String(source.note == null ? '' : source.note),
        ranges: (Array.isArray(source.ranges) ? source.ranges : []).map((range) => ({
          line: Number(range && range.line) || 0,
          kind: String((range && range.kind) || ''),
          hash: String((range && range.hash) || ''),
          start: Math.max(0, Number(range && range.start) || 0),
          end: Math.max(0, Number(range && range.end) || 0),
        })),
        created: String(source.created || ''),
        modified: String(source.modified || ''),
      };
    }

    /**
     * payload 里一个节点的标注那一格 → 本地那一格。
     * Host 没有 `node.annotations`（老宿主 / 老读法）时是 `{present:false, items:[], version:''}`，
     * 页面照常能写（首次写就是无版本号的创建）——别把它当错误。
     */
    function annotationsFromPayload(node) {
      const raw = node && node.annotations;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { present: false, version: '', items: [] };
      }
      return {
        present: true,
        version: typeof raw.version === 'string' ? raw.version : '',
        items: (Array.isArray(raw.items) ? raw.items : []).map(normalizeAnnotationItem),
      };
    }

    /**
     * 写回执 / 409 信封里的 `annotations` → 本地那一格。
     * 回执那一格是 Host 半**落盘形状**：中文键，`标` 是「标注 id → 标注」的 Record
     * （写入口径是全量替换：数组进、Record 落盘；空数组 = 清空但 `标:{}` 照样写出）。
     * payload 里的 `items` 却是数组——两端在这里归一成数组，界面只认一种形状。
     */
    function annotationsFromReceipt(nodeId, body) {
      const envelope = body && body.annotations && typeof body.annotations === 'object' && !Array.isArray(body.annotations)
        ? body.annotations
        : null;
      const raw = envelope ? envelope['标'] : null;
      let list = [];
      if (Array.isArray(raw)) list = raw;
      else if (raw && typeof raw === 'object') list = Object.keys(raw).map((id) => raw[id]);
      return {
        present: !!envelope,
        items: list.filter(Boolean).map(normalizeAnnotationItem),
        version: typeof (body && body.version) === 'string' ? body.version : '',
      };
    }

    /** 写不进去时给学生看的话：Host 的判词原样带上，别只丢一个状态码。 */
    function annotationRefusalNote(body) {
      const said = routeMessage(body) || '写不进去';
      if (routeCode(body) === 'version-conflict') {
        return '别处刚改过这一页的标注，这次没写进去（已重读最新内容）。再存一次即可。';
      }
      return '没写进标注：' + said;
    }

    /** 真正发出去的那一次 POST。返回 `{status, body}`——**不抛**，网络断了也要变成人话。 */
    function sendAnnotations(payload) {
      return fetch(ANNOTATION_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).then(async (response) => ({
        status: response.status,
        body: await response.json().catch(() => null),
      })).catch((error) => ({
        status: 0,
        body: { ok: false, error: { code: 'network', message: String((error && error.message) || error) } },
      }));
    }

    /**
     * 标注的写队列：一条队列管一个「科目 + 节点」，FIFO、同一时刻一次写在飞。
     *
     * 为什么必须串行：每次写入带 `expectedVersion`，它只能是**上一次回执里的版本号**；
     * 并发发出去的第二笔必然带过期版本、被 409 拒——与作答落盘（createAttemptWriter）同一条理由。
     * 整份数组写回：创建 / 编辑 / 删除都是「把当前数组换一份」，Host 侧不需要差量协议。
     *
     * 版本号是内容哈希，没有大小之分，所以「哪份更新」只能靠 `seen`（我走没走过它）判定：
     * 重读 payload 时，一个早就走过的版本号是**过期读数**，不许拿它覆盖刚写完的本地结果。
     */
    function createAnnotationWriter(hooks) {
      const lines = new Map();
      const versionOf = (body) => (body && typeof body.version === 'string' && body.version ? body.version : '');

      function lineOf(key) {
        let found = lines.get(key);
        if (!found) found = { key, jobs: [], flying: false, version: '', seen: new Set() };
        lines.set(key, found);
        return found;
      }

      function pump(line) {
        if (line.flying) return;
        const job = line.jobs.shift();
        if (!job) return;
        line.flying = true;
        deliver(line, job, line.version || job.expectedVersion, 0);
      }

      function deliver(line, job, expectedVersion, attempt) {
        hooks.send({
          subject: job.subject,
          node: job.node,
          annotations: job.items,
          operationId: job.operationId,
          expectedVersion: expectedVersion || '',
        }).then((result) => {
          const body = result.body || {};
          const version = versionOf(body);
          if (version) { line.version = version; line.seen.add(version); }
          if (result.status === 200 && body.ok) {
            line.flying = false;
            hooks.onApplied(job, body);
            pump(line);
            return;
          }
          if (result.status === 409 && routeCode(body) === 'version-conflict' && attempt < WRITE_RETRY_MAX) {
            // 拒绝并重读：Host 没写，但把当前内容与版本号带回来了；拿新版本原样再写一次。
            hooks.onRefused(job, body, true);
            deliver(line, job, version || body.version, attempt + 1);
            return;
          }
          line.flying = false;
          hooks.onRefused(job, body, false);
          pump(line);
        });
      }

      return {
        /**
         * payload 重读到的版本号能否采纳。三条不采纳的理由与 attempts 同一套：
         * 还有在飞的写入、读不到版本号、这个版本号我们早就走过（过期读数）。
         */
        acceptPayload(key, payload) {
          const line = lineOf(key);
          if (line.flying || line.jobs.length) return false;
          const version = payload && typeof payload.version === 'string' ? payload.version : '';
          if (!version) return true;   // 老 payload / 没有标注：初始空态与后续重读都不算冲突
          if (version !== line.version && line.seen.has(version)) return false;
          line.version = version;
          line.seen.add(version);
          return true;
        },
        push(job) {
          const line = lineOf(job.lineKey);
          if (job.expectedVersion) line.seen.add(job.expectedVersion);
          line.jobs.push(job);
          pump(line);
        },
        pending(key) {
          const line = lines.get(key);
          return line ? line.jobs.length + (line.flying ? 1 : 0) : 0;
        },
      };
    }

    /* ── DOM：块文本与选区的同一口径 ────────────────────────────────────────
       内核只吃字符串；这里把浏览器里的文本节点按同一口径量成字符串。**口径对不上就拒绝**
       （`readAnnotationSelection` 返回 null）——宁可让学生重选一次，也不贴错位置。 */

    /** 这些元素里的字不算正文：代码行号槽、代码顶栏（语言标记）、公式降级提示。 */
    const ANNOT_TEXT_SKIP = ['smb-code__gutter', 'smb-code__bar', 'smb-math__bad'];

    function skipAnnotText(el) {
      if (!el || !el.classList) return false;
      for (const cls of ANNOT_TEXT_SKIP) {
        if (typeof el.classList.contains === 'function' && el.classList.contains(cls)) return true;
      }
      return el.tagName === 'SCRIPT' || el.tagName === 'STYLE';
    }

    /** 一段 DOM 的可见文本长度：数学元素按 `data-tex` 的码位数算（整块当原子）。 */
    function domTextLengthOf(node) {
      if (!node) return 0;
      if (node.nodeType === 3) return String(node.nodeValue || '').length;
      if (node.nodeType !== 1) return 0;
      if (typeof node.getAttribute === 'function' && node.getAttribute('data-tex') != null) {
        return String(node.getAttribute('data-tex') || '').length;
      }
      if (skipAnnotText(node)) return 0;
      let total = 0;
      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i++) total += domTextLengthOf(children[i]);
      return total;
    }

    /** 一个块在 DOM 里渲染出来的纯文本——与内核 `blockPlainText` 逐字一致（见那里的口径）。 */
    function blockDomText(root) {
      const pieces = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) { pieces.push(String(node.nodeValue || '')); return; }
        if (node.nodeType !== 1) return;
        if (typeof node.getAttribute === 'function' && node.getAttribute('data-tex') != null) {
          pieces.push(String(node.getAttribute('data-tex') || ''));
          return;
        }
        if (skipAnnotText(node)) return;
        const children = node.childNodes || [];
        for (let i = 0; i < children.length; i++) walk(children[i]);
      };
      walk(root);
      return pieces.join('');
    }

    /**
     * 选区端点 `(container, containerOffset)` → 块内字符偏移。
     * `isEnd` 只影响「端点落在数学元素内部」这一种情形：公式不可拆分，起点贴公式开头、
     * 终点贴公式末尾（选区因此包含整个公式）。端点落不到这一块里就返回 `null`。
     */
    function pointOffsetInBlock(root, container, containerOffset, isEnd) {
      if (!root || !container) return null;
      let offset = 0;
      let found = null;
      const contains = (el) => el === container || (typeof el.contains === 'function' && el.contains(container));
      const walk = (node) => {
        if (found !== null) return;
        if (node.nodeType === 3) {
          const length = String(node.nodeValue || '').length;
          if (node === container) {
            found = offset + Math.max(0, Math.min(length, Number(containerOffset) || 0));
            return;
          }
          offset += length;
          return;
        }
        if (node.nodeType !== 1) return;
        if (typeof node.getAttribute === 'function' && node.getAttribute('data-tex') != null) {
          const length = String(node.getAttribute('data-tex') || '').length;
          if (contains(node)) { found = isEnd ? offset + length : offset; return; }
          offset += length;
          return;
        }
        if (skipAnnotText(node)) return;
        if (node === container) {
          const children = node.childNodes || [];
          const upto = Math.max(0, Math.min(children.length, Number(containerOffset) || 0));
          let before = 0;
          for (let i = 0; i < upto; i++) before += domTextLengthOf(children[i]);
          found = offset + before;
          return;
        }
        const children = node.childNodes || [];
        for (let i = 0; i < children.length; i++) walk(children[i]);
      };
      walk(root);
      return found;
    }

    /** 块内字符区间 → 一个可量矩形的 DOM Range（公式内部贴到元素边界，不拆公式）。 */
    function domRangeInBlock(root, start, end) {
      if (!root || typeof document === 'undefined') return null;
      const doc = root.ownerDocument || document;
      if (!doc || typeof doc.createRange !== 'function') return null;
      const pointAt = (theta) => {
        let offset = 0;
        let point = null;
        const want = Math.max(0, Number(theta) || 0);
        const walk = (node) => {
          if (point) return;
          if (node.nodeType === 3) {
            const length = String(node.nodeValue || '').length;
            if (want <= offset + length) {
              point = { node, offset: Math.max(0, Math.min(length, want - offset)) };
              return;
            }
            offset += length;
            return;
          }
          if (node.nodeType !== 1) return;
          if (typeof node.getAttribute === 'function' && node.getAttribute('data-tex') != null) {
            const length = String(node.getAttribute('data-tex') || '').length;
            if (want <= offset + length) {
              const parent = node.parentNode;
              const index = Array.prototype.indexOf.call(parent.childNodes, node);
              point = { node: parent, offset: want - offset >= length ? index + 1 : index };
              return;
            }
            offset += length;
            return;
          }
          if (skipAnnotText(node)) return;
          const children = node.childNodes || [];
          for (let i = 0; i < children.length; i++) walk(children[i]);
        };
        walk(root);
        return point;
      };
      const from = pointAt(start);
      const to = pointAt(end);
      if (!from || !to) return null;
      const range = doc.createRange();
      try {
        range.setStart(from.node, from.offset);
        range.setEnd(to.node, to.offset);
      } catch (error) {
        return null;
      }
      return range;
    }

    /** 从选区端点往上找最近的 `[data-line]` 块（只认 `.smb-doc` 里面的）。 */
    function closestDataLine(node, doc) {
      let el = node && node.nodeType === 1 ? node : (node ? node.parentElement : null);
      while (el && el !== doc) {
        if (typeof el.getAttribute === 'function' && el.getAttribute('data-line') != null) return el;
        el = el.parentElement;
      }
      return null;
    }

    /**
     * 读这一次选区对应的**标注范围**：每块一个 `{line, kind, hash, start, end}`。
     * 只接受「起点与终点都落在 `.smb-doc` 的叶子块里」的选区；量出来的块文本与内核
     * `blockPlainText` 对不上（公式还没排完、DOM 与内容不一致）时整段拒绝，返回 null。
     */
    function readAnnotationSelection(sel, doc, lesson) {
      if (!doc || !sel || typeof sel.getRangeAt !== 'function' || sel.rangeCount === 0) return null;
      let range = null;
      try { range = sel.getRangeAt(0); } catch (error) { return null; }
      if (!range || range.collapsed) return null;
      const startEl = closestDataLine(range.startContainer, doc);
      const endEl = closestDataLine(range.endContainer, doc);
      if (!startEl || !endEl || !doc.contains(startEl) || !doc.contains(endEl)) return null;
      const elements = Array.prototype.slice.call(doc.querySelectorAll('[data-line]'));
      const from = elements.indexOf(startEl);
      const to = elements.indexOf(endEl);
      if (from < 0 || to < 0 || from > to) return null;
      const table = flattenBlocks(lesson && lesson.blocks);
      const byLine = new Map();
      for (const block of table) byLine.set(Number(block.line), block);
      const ranges = [];
      for (let index = from; index <= to; index++) {
        const el = elements[index];
        const line = Number(el.getAttribute('data-line'));
        const block = byLine.get(line);
        if (!block) return null;
        const text = blockPlainText(block);
        // 口径守卫：DOM 里量出来的文字必须与内核逐字一致，否则偏移没有意义
        if (blockDomText(el) !== text) return null;
        let start = index === from ? pointOffsetInBlock(el, range.startContainer, range.startOffset, false) : 0;
        let end = index === to ? pointOffsetInBlock(el, range.endContainer, range.endOffset, true) : text.length;
        if (start == null || end == null) return null;
        if (end <= start) continue;   // 端点落在同一位置 / 空块：这一段没有可标的字
        ranges.push(Object.assign(annotationRangeOf(block), { start, end }));
      }
      if (!ranges.length) return null;
      let box = null;
      try {
        const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
        if (rect) box = { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right, width: rect.width, height: rect.height };
      } catch (error) { box = null; }
      return { ranges, box };
    }

    /**
     * 标注布局：每一条 resolved 标段 → 覆盖层矩形；每条标注 → 行内小标记（数字）。
     * 这是**唯一的 DOM 量法**（不重写正文、不拆文本节点）：用 DOM Range + getClientRects()
     * 算矩形，坐标换算成 `.smb-doc` 的坐标系（随滚动天然跟手——矩形与容器一起平移）。
     * 量不到、或 DOM 与内核口径对不上的，宁可不画。
     */
    function measureAnnotationLayout(doc, items, blocks) {
      const rects = [];
      const markers = [];
      try {
        const docRect = doc.getBoundingClientRect();
        const byLine = new Map();
        const elements = Array.prototype.slice.call(doc.querySelectorAll('[data-line]'));
        for (const el of elements) {
          const line = Number(el.getAttribute('data-line'));
          if (!byLine.has(line)) byLine.set(line, el);
        }
        const table = flattenBlocks(blocks);
        (items || []).forEach((item, index) => {
          const resolved = resolveAnnotation(item, blocks);
          let marker = null;
          resolved.ranges.forEach((range, rangeIndex) => {
            if (range.state !== 'resolved') return;
            const block = table[range.blockIndex];
            if (!block) return;
            const el = byLine.get(Number(block.line));
            if (!el) return;
            if (blockDomText(el) !== blockPlainText(block)) return;
            const domRange = domRangeInBlock(el, range.start, range.end);
            if (!domRange || typeof domRange.getClientRects !== 'function') return;
            const list = domRange.getClientRects();
            for (let i = 0; i < list.length; i++) {
              const rect = list[i];
              if (!rect || rect.width <= 0 || rect.height <= 0) continue;
              const placed = {
                top: rect.top - docRect.top,
                left: rect.left - docRect.left,
                width: rect.width,
                height: rect.height,
              };
              rects.push(Object.assign({ key: item.id + '-' + rangeIndex + '-' + i, id: item.id }, placed));
              if (!marker) marker = { id: item.id, index: index + 1, top: placed.top, left: placed.left };
            }
          });
          if (marker) markers.push(marker);
        });
      } catch (error) {
        return { rects: [], markers: [] };
      }
      return { rects, markers };
    }

    /**
     * 高亮布局的测量时机：标注变了、正文变了、公式排完、窗口尺寸变了、字体加载完。
     * rAF 合并（一次量一遍），卸载时把监听与观察者都收掉。
     */
    function useAnnotationLayout(docRef, annotations, lesson) {
      const [layout, setLayout] = useState({ rects: [], markers: [] });
      const items = useMemo(() => (annotations && Array.isArray(annotations.items) ? annotations.items : []), [annotations]);
      const blocks = lesson && lesson.blocks;
      const measure = useCallback(() => {
        const doc = docRef.current;
        if (!doc || typeof doc.getBoundingClientRect !== 'function') return;
        setLayout(measureAnnotationLayout(doc, items, blocks));
      }, [docRef, items, blocks]);
      useEffect(() => {
        let disposed = false;
        let frame = 0;
        const schedule = () => {
          if (disposed || frame) return;
          frame = raf(() => { frame = 0; if (!disposed) measure(); });
        };
        measure();
        window.addEventListener('resize', schedule);
        window.addEventListener(ANNOTATION_MATH_SETTLED, schedule);
        let observer = null;
        if (typeof ResizeObserver === 'function' && docRef.current) {
          observer = new ResizeObserver(schedule);
          observer.observe(docRef.current);
        }
        try {
          if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
            document.fonts.ready.then(() => { if (!disposed) schedule(); });
          }
        } catch (error) { /* 字体 API 不在就算了：公式与 resize 两条已经覆盖主要时机 */ }
        return () => {
          disposed = true;
          if (frame) cancelRaf(frame);
          window.removeEventListener('resize', schedule);
          window.removeEventListener(ANNOTATION_MATH_SETTLED, schedule);
          if (observer) observer.disconnect();
        };
      }, [measure, docRef]);
      return layout;
    }

    /* ── 标注界面：浮动工具条 / 编辑器 / 弹层 / 本页列表 ───────────────────── */

    /**
     * 划选之后的小编辑器（textarea + 保存/取消；编辑时加删除）。
     * 位置由调用方算好（相对 `.smb-doc`），编辑器自身只管内容与按钮。
     */
    function AnnotationEditor({ mode, initialNote, top, left, onSave, onCancel, onDelete }) {
      const [note, setNote] = useState(initialNote || '');
      const boxRef = useRef(null);
      useEffect(() => { if (boxRef.current && typeof boxRef.current.focus === 'function') boxRef.current.focus(); }, []);
      return h('div.smb-annot.smb-annot-editor', {
        'data-proto': 'annotation-editor', 'data-mode': mode,
        style: { top: top + 'px', left: left + 'px' },
      },
        h('div.smb-annot-editor__title', null, mode === 'edit' ? '编辑这条标注' : '高亮并写注释'),
        h('textarea.smb-ta.smb-annot-editor__text', {
          ref: boxRef, rows: 3, value: note,
          placeholder: '写下你的注释（可以只高亮、不写注释）',
          onChange: (event) => setNote(event.target.value),
        }),
        h('div.smb-btnrow', null,
          h('button.smb-btn.smb-btn--primary', { type: 'button', 'data-proto': 'annotation-save', onClick: () => onSave(note) }, '保存'),
          h('button.smb-btn', { type: 'button', 'data-proto': 'annotation-cancel', onClick: onCancel }, '取消'),
          mode === 'edit'
            ? h('button.smb-btn', { type: 'button', 'data-proto': 'annotation-delete', onClick: onDelete }, '删除')
            : null));
    }

    /** 点行内小标记打开的弹层：读注释；可原地编辑 / 删除。只读模式只读。 */
    function AnnotationPopover({ item, top, left, readOnly, onEdit, onDelete, onClose }) {
      const note = String((item && item.note) || '');
      return h('div.smb-annot.smb-annot-popover', {
        'data-proto': 'annotation-popover', 'data-annotation-id': item && item.id,
        style: { top: top + 'px', left: left + 'px' },
      },
        h('div.smb-annot-popover__head', null,
          h('b', null, '标注'),
          h('span.smb-spacer'),
          h('button.smb-btn.smb-btn--ghost', { type: 'button', 'data-proto': 'annotation-popover-close', title: '关掉', onClick: onClose }, '关闭')),
        note ? h('p.smb-annot-popover__note', null, note) : h('p.smb-meta', null, '这条标注没有注释。'),
        readOnly
          ? h('p.smb-meta', null, '导出页是只读快照：标注照常显示，不能改注释。')
          : h('div.smb-btnrow', null,
            h('button.smb-btn', { type: 'button', 'data-proto': 'annotation-edit', onClick: onEdit }, '编辑'),
            h('button.smb-btn', { type: 'button', 'data-proto': 'annotation-delete', onClick: onDelete }, '删除')));
    }

    /**
     * 正文上方的「本页标注 N 条」：可展开；每条给注释摘录 + 四态徽标；
     * 非 resolved 的显式标出并给「重新指定到当前段落」；checkbox 多选供 ④ 拼引用。
     * 只读模式（导出页）保留列表与高亮，隐藏编辑 / 删除 / 重指 / 提问入口。
     */
    function AnnotationPanel({
      annotations, lesson, readOnly, open, selected, error,
      onToggleOpen, onToggleSelect, onJump, onReassign, onEdit, onAsk,
    }) {
      const items = (annotations && Array.isArray(annotations.items)) ? annotations.items : [];
      if (!items.length) return null;
      const table = flattenBlocks(lesson && lesson.blocks);
      const resolved = items.map((item) => resolveAnnotation(item, lesson && lesson.blocks));
      const bad = resolved.filter((one) => one.state !== 'resolved').length;
      return h('section.smb-annotpanel', { 'data-proto': 'annotations' },
        h('button.smb-annotpanel__head', {
          type: 'button', 'data-proto': 'annotations-toggle',
          'aria-expanded': open ? 'true' : 'false',
          onClick: onToggleOpen,
        },
          h('b', null, '本页标注 ' + items.length + ' 条'),
          bad ? h('span.smb-chip.smb-chip--学习中', { 'data-proto': 'annotations-badcount' }, bad + ' 条待重指') : null,
          h('span.smb-spacer'),
          h('span.smb-meta', null, open ? '收起' : '展开')),
        error ? h('p.smb-annot__error', { role: 'status' }, error) : null,
        open ? h('div.smb-annotpanel__body', null,
          h('ul.smb-annotlist', null, items.map((item, index) => {
            const info = resolved[index];
            const stale = info.state !== 'resolved';
            const range = (item.ranges || [])[0] || null;
            const excerpt = range ? excerptOfRange(range, table) : '';
            const canReassign = !readOnly && stale && !!reassignRange(range || {}, lesson && lesson.blocks);
            return h('li.smb-annotitem', {
              key: item.id, 'data-annotation-id': item.id, 'data-state': info.state,
            },
              readOnly ? null : h('label.smb-annotitem__pick', { title: '选中这条标注，带着它一起提问' },
                h('input', {
                  type: 'checkbox', 'data-proto': 'annotation-pick',
                  checked: selected.has(item.id),
                  onChange: () => onToggleSelect(item.id),
                })),
              h('button.smb-annotitem__main', { type: 'button', 'data-proto': 'annotation-jump', onClick: () => onJump(item.id) },
                h('span.smb-annotitem__note', null, shortQuote(item.note || '（没有注释）', 80)),
                h('span.smb-annotitem__excerpt', null, excerpt ? '「' + shortQuote(excerpt, 48) + '」' : '（原文已变）'),
                stale
                  ? h('span.smb-chip.smb-chip--学习中', { 'data-proto': 'annotation-state' }, ANNOTATION_STATE_TEXT[info.state])
                  : h('span.smb-chip', { 'data-proto': 'annotation-state' }, ANNOTATION_STATE_TEXT.resolved)),
              readOnly ? null : h('button.smb-btn.smb-btn--ghost', { type: 'button', 'data-proto': 'annotation-edit', onClick: () => onEdit(item) }, '编辑'),
              canReassign ? h('button.smb-btn.smb-btn--ghost', {
                type: 'button', 'data-proto': 'annotation-reassign',
                onClick: () => onReassign(item),
              }, '重新指定到当前段落') : (stale && !readOnly ? h('button.smb-btn.smb-btn--ghost', {
                type: 'button', 'data-proto': 'annotation-reassign', disabled: true,
                title: '这一课里已经没有同类型的块可指',
              }, '重新指定到当前段落') : null));
          })),
          readOnly
            ? h('p.smb-meta', null, '导出页是只读快照：标注照常显示，编辑与提问入口不在离线页里。')
            : h('div.smb-annotpanel__ask', null,
              h('button.smb-btn', {
                type: 'button', 'data-proto': 'annotations-ask',
                disabled: selected.size === 0,
                onClick: onAsk,
              }, '带着 ' + selected.size + ' 条标注提问'),
              h('span.smb-meta', null, '把这些标注拼成一条引用，放进答疑会话的草稿'))) : null);
    }

    /* ── 引用 chip：`ref` 的编解码（#106）─────────────────────────────────────

       宿主那一侧的 `ref` **只是一个字符串**，没有单独的反序列化入口：`codec.serialize(ref)` 是
       「提交那一刻进消息的那段文字」的**唯一**出处。所以「原文 + 来源锚点（哪一课、哪一小节）」
       的编码/解码必须是一对纯函数，进出都从这里走（套件直接断言它们，见 TEST_HOOK）。

       形状选一行 JSON：中文原样、单行可读；`JSON.parse` 保证逐字往返，原文里有引号、换行、
       分隔符也不会歧义——自造分隔符做不到这一点。`ref` 会跟着草稿落盘（`clipboardText` 才是
       落盘投影），所以除了这几样别往里塞东西。 */

    /** 「文本 + 来源锚点」→ `ref`。空引用（没划中、太短）给空串，调用方据此什么都不做。 */
    function encodeQuoteRef(quote) {
      if (!quote || typeof quote.text !== 'string' || quote.text === '') return '';
      const anchor = quote.anchor || {};
      return JSON.stringify({
        v: 1,
        kind: QUOTE_REF_KIND,
        text: quote.text,
        lesson: String(anchor.lesson || ''),
        section: String(anchor.section || ''),
        sectionTitle: String(anchor.sectionTitle || ''),
      });
    }

    /** `ref` → `{ text, anchor }`；不是我们编的、或坏掉的给 `null`。codec 据此退回原文——
     *  宁可原样送出去，也不能让一次解码失败把整次发送拦下（宿主找不到 serializer 就是这么干的）。*/
    function decodeQuoteRef(ref) {
      if (typeof ref !== 'string' || ref === '') return null;
      let raw = null;
      try { raw = JSON.parse(ref); } catch (error) { return null; }
      if (!raw || raw.kind !== QUOTE_REF_KIND || typeof raw.text !== 'string' || raw.text === '') return null;
      return {
        text: raw.text,
        anchor: {
          lesson: String(raw.lesson || ''),
          section: String(raw.section || ''),
          sectionTitle: String(raw.sectionTitle || ''),
        },
      };
    }

    /** 一行化的短形态：换行/缩进压成空格，超长的截断（chip 的面、草稿占位都用它）。 */
    function shortQuote(text, max) {
      const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
      const cap = max || QUOTE_LABEL_MAX;
      const units = [...flat];
      return units.length > cap ? units.slice(0, cap).join('') + '…' : flat;
    }

    /** `codec.serialize` 的落点：提交那一刻进消息的那段文字——**原文 + 来源锚点**。 */
    function quoteForModel(ref) {
      const quote = decodeQuoteRef(ref);
      if (!quote) return String(ref == null ? '' : ref);
      const where = quoteSource(quote);
      return (where ? '【引用】' + where + '\n' : '【引用】') + quote.text;
    }

    /** `codec.clipboardText` 的落点：可读的短形态（草稿里的占位与剪贴板都走它）。 */
    function quoteForClipboard(ref) {
      const quote = decodeQuoteRef(ref);
      if (!quote) return String(ref == null ? '' : ref);
      const where = quoteSource(quote);
      return '【引用】' + shortQuote(quote.text) + (where ? '（' + where + '）' : '');
    }

    /** 插进草稿的那一颗 chip 的形状（宿主 `ReferenceInsert`）。空引用给 `null`。 */
    function referenceInsertFor(quote) {
      const ref = encodeQuoteRef(quote);
      if (!ref) return null;
      return {
        source: QUOTE_SOURCE_NAME,
        ref,
        label: shortQuote(quote.text),
        clipboardText: quoteForClipboard(ref),
      };
    }

    /** 从当前会话草稿读取的引用，按会话 id 提供给宿主的 @ 菜单。 */
    const quoteSlots = new Map();

    /**
     * 我们自己的引用来源（#106）。
     *
     * 它在**插件激活时**注册、随插件卸载注销——这一点是承重的：提交那一刻宿主按 `name` 找
     * owner 的 codec，找不到就抛 `no serializer for reference source`，**整次发送失败、草稿
     * 还给你**。所以别把它做成「面板打开时才注册」。
     *
     * `candidates` 读的是当前会话草稿中的引用（`@` 菜单的候选，也是 `onPick` 的数据源）；
     * `onPick` 走宿主的 pick 通道（坐标与 CAS 由 pipeline 负责）；**提交那段文字只由
     * `codec.serialize` 决定**——面板不往消息里拼一个字。
     */
    function quoteReferenceSource() {
      return {
        trigger: QUOTE_TRIGGER,
        name: QUOTE_SOURCE_NAME,
        showGroupTitle: false,
        candidates(session, req) {
          const quotes = quoteSlots.get(session && session.sessionId) || [];
          return Promise.resolve(quotes.map(({ ref, quote }, index) => ({
            name: 'quote-' + index,
            label: shortQuote(quote.text),
            description: quoteSource(quote),
            value: ref,
            section: '当前的引用',
          })));
        },
        onPick(pick) {
          const quote = decodeQuoteRef(pick && pick.candidate && pick.candidate.value);
          const insert = quote ? referenceInsertFor(quote) : null;
          return insert ? { insert } : undefined;
        },
        codec: {
          clipboardText: (ref) => quoteForClipboard(ref),
          serialize: (ref) => Promise.resolve(quoteForModel(ref)),
        },
      };
    }

    /* ── 答疑会话：标题即识别、会话在哪（#105）────────────────────────────────
       会话由插件**宿主半**按「答疑模式」预设建（`POST /api/studymate/qa/session`）：客户端建
       不出来（`sessions.create` 会静默丢掉 `agentPreset`），所以客户端不建、也不另存一份 id
       清单——「上一段会话」与刷新后回到哪一条，全靠标题前缀认（spec #102 定死的机制）。
       下面这几个纯函数同时挂给 Node 套件（见 TEST_HOOK），拼法与宿主半 `lib/ask/session.ts`
       那一份必须逐字一致：那边拼、这边认。 */

    /** 展示名：科目用它的名字（没有就退回 slug），节点用它的标题（没有就退回 id）。 */
    function askSubjectLabel(subject) {
      if (!subject) return '';
      return String(subject.name || subject.slug || '').trim();
    }

    function askNodeLabel(node) {
      if (!node) return '';
      return String(node.title || node.id || '').trim();
    }

    /** 「答疑 · 科目 · 节点」：缺哪一节就少写哪一节，**不留空的分隔符**。 */
    function titleForAskSession(subject, node) {
      return [ASK_SESSION_PREFIX, subject, node]
        .map((part) => String(part == null ? '' : part).trim())
        .filter(Boolean).join(ASK_SESSION_SEP);
    }

    /** 这条标题是不是我们建的答疑会话：只认「答疑」+ 可选的一节或多节，不是「以答疑开头就算」。 */
    function isAskSessionTitle(title) {
      if (typeof title !== 'string') return false;
      const text = title.trim();
      if (text === ASK_SESSION_PREFIX) return true;
      const head = ASK_SESSION_PREFIX + ASK_SESSION_SEP;
      return text.startsWith(head) && text.length > head.length;
    }

    /** 会话列表的快照（`ObservableSnapshot`）；拿不到就是 null（更老的宿主里没有这个服务）。 */
    function sessionListState(sessions) {
      try {
        const list = sessions && sessions.list;
        return list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null;
      } catch (error) {
        return null;
      }
    }

    /** 「我们那几条」答疑会话：按标题前缀认，最近更新的在前。
     *  用 `title` 而不是 `displayTitle`——后者会按「持久标题 → 项目名 → 会话 id」退化，
     *  工作目录恰好以「答疑」开头的项目会误命中。`title` 是可缺的（宿主还没投影出持久标题），
     *  认不出就是「没有上一段会话」，不是错。 */
    function askSessionRows(sessions) {
      const state = sessionListState(sessions);
      if (!state || !Array.isArray(state.ids)) return [];
      const byId = state.byId || {};
      return state.ids.map((id) => byId[id]).filter(Boolean)
        .filter((row) => isAskSessionTitle(row.title))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    /** 当前科目/节点那一条（标题逐字相等）：同一课聊过两段就取最近的那一段。 */
    function latestAskSessionId(sessions, title) {
      const wanted = String(title || '').trim();
      const row = askSessionRows(sessions).find((item) => item.title === wanted);
      return row ? row.id : null;
    }

    /** 那条会话在单子上怎么写：有持久标题用它，没有退回宿主给的 displayTitle。 */
    function askSessionLabel(row) {
      return String((row && (row.title || row.displayTitle)) || '未命名会话');
    }

    /* ── 答疑会话的记忆表（#241）────────────────────────────────────────────────

       病根有三条，都指向同一个洞：
         1. 面板挂载即建（原来没有「这条课开过会话吗」的持久凭据）；
         2. 建完 `refresh()` 不等结果——刷新没落地时重挂查不到新行，又建一条（竞态）；
         3. 宿主半 `rename` 不 await——持久标题投影出来之前，按标题认不出刚建的那条。

       补法就是 issue #241 的期望方案 2：把「科目/节点标题 → sessionId」记进 localStorage，
       与阅读位置（`studymate.reading.v1`）同一套姿势。读写都得是**纯函数、不抛**：无痕模式
       里 localStorage 会抛（#241 现场就是 Win11），存不下就当没有——下次退回标题认那条老路。

       只记 id 不记标题以外的东西；单条封顶防这张表无限长。键是**面板拼出来的标题**
       （`titleForAskSession`），不是会话 id——标题变了的旧条目自然失配，按「没有」处理。 */

    /** 读整张记忆表：没存过 / 存不下 / 坏值都当没有（不抛，读不出不该把面板带崩）。 */
    function readAskSessionMemory() {
      try {
        const raw = JSON.parse(window.localStorage.getItem(ASK_SESSIONS_KEY) || 'null');
        return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
      } catch (error) { return {}; }
    }

    /** 记下这一课的会话：整表一条 `setItem`（与阅读位置同一姿势），超 64 条丢最早的。 */
    function writeAskSessionMemory(title, id) {
      if (!title || !id) return;
      try {
        const table = readAskSessionMemory();
        const existing = Object.keys(table);
        if (existing.length >= 64 && !Object.hasOwn(table, title)) {
          for (const key of existing.slice(0, existing.length - 63)) delete table[key];
        }
        table[title] = id;
        window.localStorage.setItem(ASK_SESSIONS_KEY, JSON.stringify(table));
      } catch (error) { /* 存不下就算了：下次退回「按标题认」那条老路 */ }
    }

    /**
     * 宿主**服务**：只能在 `apply(ctx)` 里拿（不是 props、更不是 import）：
     *   · `sessions`（#105）：面板 retain 那条答疑会话与列「上一段会话」都靠它；
     *   · `inputTriggers`（#106）：注册我们自己的引用来源（提交时那一刻它必须还在册）；
     *   · `conversation`（#106）：那条会话的输入门面，选中的那段就是从这里进草稿的；
     *   · `uiWorkspace`（#380）：`conversation.content` 的 `onWorkspaceSelected` 转手给它。
     * 集中放这一处，别散进各个组件。
     *
     * 名字里那个 `Services` 是刻意的：它**不是**框架发下来的那份渲染 kit（`hostKit`，见
     * `StudyMateApp` 的注释）。两个来源、两个生命周期，所以是两个对象、两个名字——别再加
     * 「同一个宿主对象」的别名（`kit` 那种）。
     */
    const hostServices = { sessions: null, inputTriggers: null, conversation: null, uiWorkspace: null };

    /**
     * 宿主正文里「选了一个工作区」的回调。DSH 0.3 起 `conversation.content` 的
     * `onWorkspaceSelected: (workspaceId, adopt) => Promise<void>` 是**必填**入参
     * （`dsh-client-ui-conversation` 的 `ConversationContentInputProps`；官方嵌入用法
     * `dsh-client-ui-subagent` 把 `ctx.uiWorkspace.openWorkspace` 原样转过去）。
     * 面板自己始终是 `phase:'active'`，hero 里那次选择不会出现；但契约按宿主源码逐字段对，
     * 不按「我们用不用得到」猜——少一个必填字段，宿主就不组正文。
     */
    function openWorkspaceInHost(workspaceId, adopt) {
      const uiWorkspace = hostServices.uiWorkspace;
      if (!uiWorkspace || typeof uiWorkspace.openWorkspace !== 'function') {
        return Promise.reject(new Error('这个宿主没有提供工作区服务（uiWorkspace）'));
      }
      return uiWorkspace.openWorkspace(workspaceId, adopt);
    }

    /* ── 引用进草稿：插入 / 换掉 / 撤掉（#106）─────────────────────────────────
       宿主**没有提交钩子**，所以选中的那段必须在学生点发送之前就已经躺在草稿里——这就是这颗
       chip 是承重件、而不是装饰的原因。三件事都走那条会话的输入门面（`conversation.input.
       for(actx)`），`actx` 用我们 retain 的那条会话的 `reference.binding.ctx`。 */

    /** 那条会话的输入门面；拿不到（宿主没给服务 / 还没 retain / 老宿主）就是 null——调用方别当异常。 */
    function inputFacadeFor(held) {
      const conversation = hostServices.conversation;
      const sessions = hostServices.sessions;
      if (!conversation || !conversation.input || typeof conversation.input.for !== 'function') return null;
      let actx = null;
      try {
        if (held && held.reference && held.reference.binding) actx = held.reference.binding.ctx || null;
        if (!actx && held && held.id && sessions && typeof sessions.scope === 'function') actx = sessions.scope(held.id) || null;
      } catch (error) { actx = null; }
      if (!actx) return null;
      try { return conversation.input.for(actx); } catch (error) { return null; }
    }

    /** 只认 StudyMate 来源。occurrence 的 offset/length 是剪贴板坐标。 */
    function ourOccurrences(state) {
      return (state?.occurrences || []).filter((occurrence) => occurrence?.source === QUOTE_SOURCE_NAME);
    }

    function ourOccurrence(state, ref) {
      return ourOccurrences(state).find((occurrence) => !ref || occurrence.ref === ref) || null;
    }

    /* ── 草稿的两套投影：剪贴板 ↔ detect（#106 评审抓到的那条）───────────────────
       宿主 `conversation.input.for(actx)` 的快照里，**同一份草稿有两套坐标**（读
       `dsh-client-ui-conversation/lib/client.js` 得来，不是推断）：

         · `clipboardText` / `occurrences[].offset,length` / `draft` —— **剪贴板**投影：一颗 chip
           展开成它的 `clipboardText`（我们那颗是十几字的「【引用】…（来源）」），所以它在这里
           占十几个字；
         · `detectText` / `selection` / `caret` —— **detect** 投影：同一颗 chip 只占**一个**
           占位符（`\uFFFC`）。`insertReference(ref, span)` 的文档逐字写着 span 是
           「pick-time span snapshot (**detect coordinates**)」，越界（`span.end > detectLength`）
           由 `selectSpan` 判 null 直接拒。

       拿剪贴板坐标去喂那两个方法有两个后果：chip 后面有学生打的字时连带删错十来个字符；
       chip 落在草稿末尾时越界、两次都返回 false——草稿里留着旧 chip，发出去的还是上一段。
       下面三个纯函数就是那次修复的落点（宿主自己的 `detectOffsetOfClipboardOffset` 没有对外
       暴露，我们按同一判据折一遍；套件直接断言它们）。 */

    /** 一颗 chip 在 detect 投影里占的字数：恒 1（宿主 `pushLeaf('chip', …, '\uFFFC', …)`）。 */
    const QUOTE_CHIP_DETECT_LENGTH = 1;

    /** detect 投影的总长度 = 剪贴板长度 − Σ(每颗 chip 的 length − 1)。快照里没有这一格，只能折。 */
    function detectLengthOf(state) {
      const clipboard = String((state && (state.clipboardText || state.draft)) || '');
      const occurrences = (state && state.occurrences) || [];
      let extra = 0;
      for (const occurrence of occurrences) {
        const length = Number(occurrence && occurrence.length) || 0;
        extra += Math.max(0, length - QUOTE_CHIP_DETECT_LENGTH);
      }
      return Math.max(0, clipboard.length - extra);
    }

    /** 剪贴板偏移 → detect 偏移：排在前面的那些 occurrence 在 detect 里各只占 1 个字。
     *  落点在某颗 chip 内部（正常不会有，但旧快照可能给）时贴到它的尾边——与宿主同一判据。 */
    function detectOffsetOfClipboardOffset(occurrences, clipboardOffset) {
      const at = Number(clipboardOffset) || 0;
      let shift = 0;
      const ordered = (occurrences || []).slice()
        .sort((a, b) => (Number(a.offset) || 0) - (Number(b.offset) || 0));
      for (const occurrence of ordered) {
        const offset = Number(occurrence.offset) || 0;
        const length = Number(occurrence.length) || 0;
        if (offset + length <= at) { shift += Math.max(0, length - QUOTE_CHIP_DETECT_LENGTH); continue; }
        if (offset < at) return offset - shift + QUOTE_CHIP_DETECT_LENGTH;   // 落在 chip 内部：贴尾边
        break;
      }
      return at - shift;
    }

    /** 一颗 occurrence 在 detect 投影里的区间（chip 恒占 1 个字）：这就是喂给那两个方法的 span。 */
    function chipDetectSpan(occurrence, occurrences) {
      const start = detectOffsetOfClipboardOffset(occurrences, Number(occurrence && occurrence.offset) || 0);
      return { start, end: start + QUOTE_CHIP_DETECT_LENGTH };
    }

    /** 新建那颗 chip 的落点（detect 空间）：先看学生此刻的选区尾 / 光标，都没有才落到草稿末尾
     *  （插到末尾是 #106 声明的口径，只是坐标也得是 detect 的）。 */
    function insertPointOf(state) {
      const detectLength = detectLengthOf(state);
      const selection = state && state.selection;
      let at = selection && typeof selection.end === 'number' ? selection.end : null;
      if (at === null && state && typeof state.caret === 'number') at = state.caret;
      if (at === null) at = detectLength;
      return Math.max(0, Math.min(at, detectLength));
    }

    /**
     * 把新引用加入草稿。原有引用保留，重复选中同一段时复用已有引用。
     *
     * @returns `'same'`（已经是这一条）/ `'in'`（放进去了）/ `'failed'`（两次都没成）/
     *   `'unavailable'`（拿不到输入门面）。
     *
     * 为什么重试一次：`insertReference` 在坐标过期（`span.draftRev` 与编辑器当前 revision 不
     * 相等）或阶段不对时**静默返回 false**，不抛。重读状态再试一次多半就成；还不成就让调用方
     * 把话说明白（别静默丢）。
     */
    function putQuoteInDraft(held, quote) {
      const facade = inputFacadeFor(held);
      const state = facade && facade.state;
      if (!facade || !state || typeof state.getSnapshot !== 'function' || typeof facade.insertReference !== 'function') return 'unavailable';
      const insert = referenceInsertFor(quote);
      if (!insert) return 'failed';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const now = state.getSnapshot();
        const chips = ourOccurrences(now);
        if (chips.some((chip) => chip.ref === insert.ref)) return 'same';
        const lastEnd = chips.reduce((end, chip) => Math.max(end, chipDetectSpan(chip, now.occurrences).end), 0);
        const at = Math.max(lastEnd, insertPointOf(now));
        const span = { start: at, end: at, draftRev: now.draftRev };
        let applied = false;
        try { applied = facade.insertReference(insert, span) === true; } catch (error) { applied = false; }
        if (applied) return 'in';
      }
      return 'failed';
    }

    /**
     * 把草稿里我们那一颗 chip 撤掉（学生点 chip 上的「删掉」）。
     *
     * 先走带 revision CAS 的「把这一段换成空文本」——门面上那个方法就是宿主 `slash/input-insert-text`
     * 的落点（只动这一段，别的 chip 与打好的字都不碰）；门面上没有它（更老的宿主）就退回重设
     * 草稿（把这一段的占位从草稿里剪掉再写回去）。`@returns` `'gone'` / `'failed'` / `'unavailable'`。
     */
    function dropQuoteFromDraft(held, ref, occurrenceId) {
      const facade = inputFacadeFor(held);
      const state = facade && facade.state;
      if (!facade || !state || typeof state.getSnapshot !== 'function') return 'unavailable';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const now = state.getSnapshot();
        const chip = occurrenceId ? ourOccurrences(now).find((item) => item.occurrenceId === occurrenceId) : ourOccurrence(now, ref);
        if (!chip) return 'gone';
        const span = Object.assign(chipDetectSpan(chip, now.occurrences), { draftRev: now.draftRev });
        let applied = false;
        try {
          if (typeof facade.insertText === 'function') applied = facade.insertText('', span) === true;
          else if (now.occurrences.length === 1 && typeof facade.setDraft === 'function') {
            // 退路切的是**剪贴板**字符串：这里必须用 occurrence 自己的剪贴板坐标，别顺手改成 detect
            const start = Number(chip.offset) || 0;
            const draft = String((now && now.draft) || '');
            facade.setDraft(draft.slice(0, start) + draft.slice(start + (Number(chip.length) || 0)));
            applied = true;
          }
        } catch (error) { applied = false; }
        if (applied) return 'gone';
      }
      return 'failed';
    }


    /**
     * 「问答」tab 的主体（#105）：右栏里嵌的是**宿主自己的会话正文**——面板不再自己拼
     * messages、不再自己发请求。`hostKit` 是框架交给这颗座位的标准件，`hostServices`
     * 是插件激活时从 `ctx.get()` 取到的宿主服务，两者来源、生命周期都不同。
     *
     * #380：`sessions.retain` 要带 `facets: { conversation: true }`（DSH ≥ 0.2.3 按
     * facet 组装正文）；`conversation.content` 要带 `onWorkspaceSelected`（DSH 0.3 起
     * 必填，转给 `uiWorkspace.openWorkspace`）。少一项，正文就静默为空。
     */
    function AskPanel({ subject, node, quotes, hostKit = null, onQuoteClear }) {
      const [sessionId, setSessionId] = useState(null);
      // id 与 retain 引用一起更新，避免把已释放的引用交给 SessionProvider。
      const [held, setHeld] = useState(null);
      const [error, setError] = useState(null);
      const [busy, setBusy] = useState(false);
      const [menuOpen, setMenuOpen] = useState(false);
      const [openQuoteRef, setOpenQuoteRef] = useState(null);
      const [draftQuotes, setDraftQuotes] = useState(null);
      const creating = useRef(false);
      const title = titleForAskSession(askSubjectLabel(subject), askNodeLabel(node));
      const sessions = hostServices.sessions;
      // 这一帧真正保住的那条会话（`held` 与 `sessionId` 对得上才算数；下面两个 effect 都读它，
      // 所以住在合成之前）。
      const live = held && held.id === sessionId ? held : null;

      /* 会话从哪来（#241）：先问**记忆表**（重挂/刷新都立刻认得出，不依赖宿主投影标题），
         再认标题快照（老会话、换浏览器等没记忆的场景），都没有才请宿主半建一条。
         建成之后写回记忆——下次重挂走第一级，不再触发「挂载即建」。 */
      useEffect(() => {
        if (sessionId || !sessions) return undefined;
        const remembered = readAskSessionMemory()[title];
        if (remembered) { setSessionId(remembered); return undefined; }
        const found = latestAskSessionId(sessions, title);
        if (found) { setSessionId(found); return undefined; }
        void createAskSession();
        return undefined;
        // createAskSession 每次渲染现造，它读的 subject/node 已经在那两个依赖里（见下面的 key）
      }, [sessionId, title, sessions]);

      /* 选中哪条就 retain 哪条；换会话 / 卸载时 release——不 release 那条会话永远不退休。 */
      useEffect(() => {
        if (!sessionId || !sessions || typeof sessions.retain !== 'function') return undefined;
        let reference = null;
        try {
          // `facets.conversation` 不是可选的装饰：DSH 从 0.2.3-alpha.1 起按 facet 门控会话正文的
          // 组装，不带这一项的引用只能看到别人上次渲染的快照或空的（正文全空、输入框还在，就是这个症状）。
          reference = sessions.retain(sessionId, {
            source: ASK_RETAIN_SOURCE,
            facets: { conversation: true },
          });
        } catch (failure) {
          setError({ unavailable: false, reason: '这条会话引不住：' + String((failure && failure.message) || failure) });
          return undefined;
        }
        setHeld({ id: sessionId, reference });
        return () => {
          // 卸载 / 换会话才走这里。释放失败（已经释放过、或宿主换了代际）不值得把界面弄崩
          try { if (reference && typeof reference.release === 'function') reference.release(); } catch (ignored) { /* 随它 */ }
        };
      }, [sessionId, sessions]);

      useEffect(() => {
        if (!live) return undefined;
        const state = inputFacadeFor(live)?.state;
        if (typeof state?.getSnapshot !== 'function') return undefined;
        let previous;
        const sync = () => {
          const entries = ourOccurrences(state.getSnapshot())
            .map(({ ref, occurrenceId }) => ({ ref, occurrenceId, quote: decodeQuoteRef(ref) }))
            .filter((entry) => entry.quote);
          if (previous?.length === entries.length && entries.every(({ ref, occurrenceId }, index) =>
            previous[index].ref === ref && previous[index].occurrenceId === occurrenceId)) return;
          previous = entries;
          setDraftQuotes({ id: live.id, entries });
          if (entries.length) quoteSlots.set(live.id, entries);
          else quoteSlots.delete(live.id);
        };
        let off;
        try { off = state.subscribe?.(sync); } catch (error) { /* 仍可读取当前快照 */ }
        for (const quote of quotes || []) {
          const outcome = putQuoteInDraft(live, quote);
          if (outcome === 'unavailable') continue;
          if (outcome === 'failed') {
            try { inputFacadeFor(live)?.notify?.('error', '这段引用没能进草稿。等会话空下来再试一次。'); }
            catch (error) { /* 宿主提示服务不可用 */ }
          }
          onQuoteClear?.(encodeQuoteRef(quote));
        }
        sync();
        return () => {
          if (typeof off === 'function') off();
          quoteSlots.delete(live.id);
        };
      }, [live, quotes, onQuoteClear]);

      function dropQuote(ref, occurrenceId) {
        const outcome = dropQuoteFromDraft(live, ref, occurrenceId);
        if (outcome === 'failed') {
          try { inputFacadeFor(live)?.notify?.('error', '这段引用没能从草稿里撤掉。请在宿主输入框里删掉它。'); }
          catch (error) { /* 宿主提示服务不可用 */ }
          return;
        }
        onQuoteClear?.(ref);
      }

      /** 请宿主半建一条新的答疑会话；认下来之后 retain 它。 */
      async function createAskSession() {
        if (!sessions || creating.current) return;
        creating.current = true;
        setBusy(true);
        setError(null);
        try {
          const response = await fetch(QA_SESSION_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            // 前两个只用来拼标题；后两个是**课件指针**：答疑 agent 拿它去调取课件工具（#163 之前
            // 它手上只有显示名，只能拿文件路径去猜，猜不中就说「取不到正文」）。
            body: JSON.stringify({
              subject: askSubjectLabel(subject), node: askNodeLabel(node),
              nodeId: String((node && node.id) || ''), lesson: String((node && node.lesson) || ''),
            }),
          });
          const reply = await response.json().catch(() => null);
          const view = reply || { available: true, ok: false, error: { code: 'http-error', message: 'HTTP ' + response.status } };
          if (view.available === false || view.ok === false || !view.sessionId) {
            // 「没有可用模型」与「这条会话没建起来」是两件事，文案分开说（都如实、都不假装）
            setError({
              unavailable: view.available === false,
              reason: view.reason || routeMessage(view) || '宿主半没给出会话 id',
            });
            return;
          }
          setSessionId(view.sessionId);
          // 记住这条（#241）：宿主把标题投影出来之前、refresh 落地之前，重挂都靠这份记忆认
          // 回自己的会话——「切换节点/面板重挂就多一条空会话」的三个成因一起堵上。
          writeAskSessionMemory(title, view.sessionId);
          // 标题是刚落下去的：让宿主把列表重新投影一次，下次（刷新 / 切 tab 回来）才认得出这条前缀
          try { if (typeof sessions.refresh === 'function') void sessions.refresh(); } catch (ignored) { /* 刷新不了不影响这次会话 */ }
        } catch (failure) {
          setError({ unavailable: false, reason: '连不上建会话那条路由：' + String((failure && failure.message) || failure) });
        } finally {
          creating.current = false;
          setBusy(false);
        }
      }

      const rows = sessions ? askSessionRows(sessions) : [];
      const embeddable = !!(hostKit && hostKit.SessionProvider && hostKit.renderFactorySlot);
      const entries = draftQuotes && draftQuotes.id === live?.id ? draftQuotes.entries : [];
      const visibleQuotes = entries.concat((quotes || []).map((quote) => ({ quote, ref: encodeQuoteRef(quote) }))
        .filter(({ ref }) => !entries.some((entry) => entry.ref === ref)));

      return h('div.smb-askbody', null,
        h('div.smb-ask__head', null,
          h('b', null, '答疑会话'),
          h('span.smb-spacer'),
          h('button.smb-btn', {
            type: 'button', 'data-proto': 'qa-new', disabled: busy,
            onClick: () => { void createAskSession(); },
          }, busy ? '正在开…' : '新对话'),
          h('button.smb-btn', {
            type: 'button', 'data-proto': 'qa-history', 'aria-expanded': menuOpen ? 'true' : 'false',
            onClick: () => setMenuOpen((open) => !open),
          }, '上一段会话')),

        // 「上一段会话」：只列答疑会话（标题前缀认），最近的在前；当前那条标一下
        menuOpen ? h('div.smb-askmenu', { 'data-proto': 'qa-history-list' },
          rows.length
            ? rows.map((row) => h('button.smb-askmenu__item', {
              key: row.id, type: 'button', 'data-proto': 'qa-history-item', 'data-session': row.id,
              onClick: () => { setSessionId(row.id); writeAskSessionMemory(title, row.id); setMenuOpen(false); },
            }, h('span', null, askSessionLabel(row)),
              row.id === sessionId ? h('span.smb-meta', null, '当前') : null))
            : h('p.smb-block__hint', null, '还没有上一段答疑会话。')) : null,

        visibleQuotes.length ? h('div.smb-askquotes', null, visibleQuotes.map(({ quote, ref, occurrenceId }) => {
          const where = quoteSource(quote);
          const quoteOpen = openQuoteRef === (occurrenceId || ref);
          return h('div.smb-askquote', { key: occurrenceId || ref, 'data-proto': 'qa-quote', 'data-open': quoteOpen ? '1' : '0' },
            h('div.smb-askquote__row', null,
              h('button.smb-askquote__head', {
                type: 'button', 'data-proto': 'qa-quote-toggle', 'aria-expanded': quoteOpen ? 'true' : 'false',
                title: quoteOpen ? '收起原文' : '点开看原文与来源',
                onClick: () => setOpenQuoteRef(quoteOpen ? null : (occurrenceId || ref)),
              },
                h('span.smb-askquote__mark', { 'aria-hidden': 'true' }, '引用'),
                h('span.smb-askquote__text', null, shortQuote(quote.text))),
              h('button.smb-askquote__drop', {
                type: 'button', 'data-proto': 'qa-quote-clear', title: '不要这段引用了', onClick: () => dropQuote(ref, occurrenceId),
              }, '删掉')),
            h('div.smb-meta.smb-askquote__where', null, where ? '来源：' + where : '来源：当前课件'),
            quoteOpen ? h('div.smb-askquote__full', { 'data-proto': 'qa-quote-full' }, quote.text) : null);
        })) : null,

        h('p.smb-block__hint', null,
          '这条会话住在宿主里：多的轮次、流出来的回答、草稿都在它那边，侧边栏里也看得到、续得上。'),

        // 没有可用模型 / 会话没开起来：如实说明，不假装会答
        error ? h('div.smb-note.smb-note--warn', null, h('div', null,
          h('b', null, error.unavailable ? '这条链路上没有可用的模型' : '这条答疑会话没开起来'),
          h('div', null, error.reason),
          h('div.smb-meta', null, error.unavailable
            ? '面板不假装会答：模型没配好之前这条会话开不出来。配好模型再开一次。'
            : '这一格没有可发消息的地方；上面那句就是原因。'))) : null,

        // 宿主自己的会话正文：`variant:'embedded'` 不带主 Header 与宽度手柄、内容宽 920px，
        // composer 一起渲染——Enter 发送、Shift+Enter 换行就是它。**必须用 SessionProvider
        // 包住这个调用点**：occurrence 的会话 = 调用点所在的 React 子树被哪个 Provider 罩着。
        live && embeddable
          ? h('div.smb-asksession', null,
            h(hostKit.SessionProvider, { session: live.reference },
              hostKit.renderFactorySlot('conversation.content', {
                variant: 'embedded', phase: 'active', hero: false,
                onWorkspaceSelected: openWorkspaceInHost,
              })))
          : h('p.smb-block__hint', null,
            !hostKit
              ? '这个宿主没有把会话正文交给阅读端（没有 SessionProvider）：面板嵌不了宿主会话。'
              : !sessions
                ? '这个宿主没有把会话服务交给阅读端（ctx.sessions 不在）：面板引不住一条会话。'
                : error ? null
                  : busy ? '正在开一条答疑会话…' : '正在找这条会话…'));
    }

    /* ── 外壳：顶栏 + 三级 ─────────────────────────────────────────────────── */

    /** 「相互指」的小图标：上下两枚箭头对着，表示两个面互换（不是笔记的品牌标）。 */
    function BrandSwapIcon() {
      return h('svg.smb-brand__swap', { viewBox: '0 0 24 24', width: 15, height: 15, fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M4 8h13m0 0-3.5-3.5M17 8l-3.5 3.5', stroke: 'currentColor', strokeWidth: 1.7,
          strokeLinecap: 'round', strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M20 16H7m0 0 3.5-3.5M7 16l3.5 3.5', stroke: 'currentColor', strokeWidth: 1.7,
          strokeLinecap: 'round', strokeLinejoin: 'round',
        }));
    }

    /**
     * 顶栏。`surface` 是当前面（learning / notes），只有组合产物递进 notes 子模块时才会出现
     * 品牌切换；纯 lib/client.js（无 options）保持老行为：品牌回主页、面包屑第一项回主页。
     */
    function TopBar({ view, subject, node, surface = 'learning', onToggleSurface, onHome, onWorkspace = onHome, onSubject, onSearch, motion, onMotion, font, onFont }) {
      const notesSurface = surface === 'notes' && !!notesBridge;
      const brand = notesBridge
        ? {
          type: 'button',
          'data-proto': 'brand-switch',
          'data-surface': notesSurface ? 'notes' : 'learning',
          'aria-pressed': notesSurface ? 'true' : 'false',
          'aria-label': notesSurface ? rt('switch_learning') : rt('switch_notes'),
          title: notesSurface ? rt('back_learning') : rt('open_notes'),
          onClick: onToggleSurface,
        }
        : { type: 'button', 'data-proto': 'brand-home', title: rt('back_home'), onClick: onWorkspace };
      const names = notesBridge
        ? (notesSurface
          ? [h('span.smb-brand__name', { key: 'notes' }, rt('notes')), h(BrandSwapIcon, { key: 'swap' }),
            h('span.smb-brand__name.smb-brand__name--other', { key: 'learning' }, 'StudyMate')]
          : [h('span.smb-brand__name', { key: 'learning' }, 'StudyMate'), h(BrandSwapIcon, { key: 'swap' }),
            h('span.smb-brand__name.smb-brand__name--other', { key: 'notes' }, rt('notes'))])
        : h('span.smb-brand__name', null, 'StudyMate');
      return h('header.smb-topbar', null,
        h('button.smb-brand', brand,
          notesSurface
            ? h('span.smb-brand__mark.smb-brand__mark--notes', null, h(notesBridge.PanelIcon, { size: 18, active: true }))
            : h('span.smb-brand__mark', null, '学'),
          names),
        notesSurface ? null : h('nav.smb-crumbs', { 'aria-label': rt('location') },
          h('button.smb-crumb', {
            'data-proto': 'workspace-home',
            'aria-current': view === 'home' ? 'page' : null,
            onClick: onWorkspace,
          }, rt('home')),
          subject ? h('span.smb-crumbs__sep', null, '/') : null,
          subject ? h('button.smb-crumb', {
            'aria-current': view === 'subject' ? 'page' : null,
            onClick: () => onSubject(subject),
          }, subject.name) : null,
          subject && node ? h('span.smb-crumbs__sep', null, '/') : null,
          subject && node ? h('span.smb-crumb.smb-crumb--current', null, node.title) : null),
        h('div.smb-topbar__tools', null,
          // 字号/动效两面共用（#327 的本意，notes_brand_test 的「两面共用字号和动效」也这么验）；
          // 搜索与面包屑只留在学习面。7f950a3 的合并曾把这里误改回条件渲染，浏览器套件不在
          // 默认门禁里所以当时没暴露——这里恢复无条件渲染。
          h(FontPicker, { level: font, onPick: onFont }),
          h(MotionPicker, { level: motion, onPick: onMotion }),
          notesSurface ? null : h('button.smb-searchbtn', { onClick: onSearch, title: rt('search_hint') }, rt('search'), h('span.smb-kbd', null, '⌘K'))));
    }

    /**
     * 课程引用的**精确**形状：workspace + 科目 slug + 节点 id，外加一个给人看的标题。
     * 笔记里存的是这三项，跳转也只认这三项——标题不是身份，改标题不该改指向。
     */
    function courseRefOf(workspace, subject, node) {
      return {
        workspace: String(workspace == null ? '' : workspace),
        subject: String(subject && subject.slug != null ? subject.slug : ''),
        node: String(node && node.id != null ? node.id : ''),
        title: String((node && (node.title || node.id)) || ''),
      };
    }

    /**
     * 引用 → 库里真有的那一课。三项必须**同时**对上：工作区、科目 slug、节点 id。
     * 不按标题找回、不跨科目兜底：未知引用宁可显示「失效」，也不把学生带到另一课。
     * 纯函数，套件直接喂假 library 断言（`test_client_learning_notes.mjs`）。
     */
    function findCourse(library, ref) {
      const data = library && typeof library === 'object' ? library : {};
      const want = ref && typeof ref === 'object' ? ref : {};
      if (!want.workspace || !want.subject || !want.node) return null;
      if (!data.workspace || data.workspace !== want.workspace) return null;
      const subject = (data.subjects || []).find((one) => one && one.slug === want.subject);
      if (!subject) return null;
      const node = (subject.nodes || []).find((one) => one && one.id === want.node);
      return node ? { subject, node } : null;
    }

    /** 失效引用在提示里怎么称呼自己：有标题用标题，没有就摊开三项，别再猜一课。 */
    function courseRefText(ref) {
      const want = ref && typeof ref === 'object' ? ref : {};
      if (want.title) return String(want.title);
      return [want.subject, want.node].filter(Boolean).join(' / ') || rt('unknown_course');
    }

    /** 引用在库里对不上时的只读提示（与 CoursePreview 一样，只由 legacy 渲染）。 */
    function CourseRefMissing({ refValue }) {
      useReaderLocale();
      return h('div.smb-refcourse', { 'data-proto': 'course-ref-missing' },
        h('div.smb-refcourse__bar', null,
          h('b', null, rt('reference_missing')),
          h('span.smb-spacer'),
          h('span', null, courseRefText(refValue))),
        h('div.smb-refcourse__missing', null,
          h('p', null, rt('reference_reason')),
          h('span.smb-meta', null, rt('reference_hint'))));
    }

    /**
     * 无界笔记里「课程引用」的只读正文：按节点自己的 `lesson_md` 现场解析，
     * 与学习端共用 `parseLesson` / `Blocks`——**不把课件复制进笔记**。
     *
     * 只读的意思：不接答题（不传 `renderAnchor`）、不开问答、不挂阅读位置；
     * `::: related` 仍可点，但那是显式的 `onNavigateCourse`，把学生送回学习端。
     */
    function CoursePreview({ workspace, subject, node, onNavigate, refValue }) {
      // 笔记可能记住这颗课程卡的元素；独立订阅，不能只靠 main 的父级重绘。
      useReaderLocale();
      const lesson = useMemo(() => (node && node.lesson_md ? parseLesson(node.lesson_md) : null), [node]);
      const go = (target) => {
        if (!onNavigate || !target) return undefined;
        return onNavigate(courseRefOf(workspace, subject, target));
      };
      const bar = h('div.smb-refcourse__bar', null,
        h('b', null, (node && (node.title || node.id)) || rt('course')),
        h('span', null, rt('read_only', { name: subject && subject.name ? subject.name : rt('course') })),
        h('span.smb-spacer'),
        h('button.smb-btn', {
          'data-proto': 'course-ref-open',
          onClick: () => go(node),
        }, rt('open_learning')));
      if (!lesson) {
        return h('div.smb-refcourse', { 'data-proto': 'course-ref-empty', 'data-ref-node': node && node.id },
          bar,
          h('div.smb-refcourse__missing', null,
            h('p', null, rt('reference_empty')),
            h('span.smb-meta', null, (refValue && refValue.title) || (node && node.id) || '')));
      }
      // `related` 的跳转从「笔记里的引用」回到「学习端的课」：这里显式交回 onNavigateCourse，
      // 不在卡片里另开一套路由，也不在笔记里复制正文。
      const ctx = {
        subject, node, assetBase: '', renderAnchor: null,
        openLesson: (id) => {
          const target = ((subject && subject.nodes) || []).find((one) => one && one.id === id);
          return go(target);
        },
      };
      return h('div.smb-refcourse', { 'data-proto': 'course-ref', 'data-ref-node': node.id },
        bar,
        h('div.smb-refcourse__body', null,
          h('article.smb-doc', null,
            h('header.smb-doc__head', null,
              h('p.smb-hero__eyebrow', null, rt('lesson_number', { name: subject && subject.name ? subject.name : rt('course'), n: node.number || '?' })),
              h('h1', null, node.title || node.id),
              node.objective ? h('p.smb-goal', null, h('b', null, rt('objective')), inlineNodes(node.objective, 'ref-goal')) : null),
            lesson.sections.map((section) => h('section.smb-sec-block', { key: section.id, 'data-section': section.index },
              h('h2', null, section.title),
              h(Blocks, { blocks: section.blocks, ctx }))))));
    }

    /**
     * 阅读端本体（`main` 座位）。
     *
     * 那几个 props 是框架按**注册时的 children 声明**发下来的标准件（见文件末尾 `apply` 里
     * `main` 那条注册）：`SessionProvider` / `renderSlot` 要「children 里有非 root 座位」才有，
     * `renderFactorySlot` 无条件有。右栏「问答」那一格要用它们把宿主自己的会话正文嵌进来
     * （#105），所以这里原样接住、做成一份 `hostKit` 交给那条链（别在中间层东拼西凑）。
     *
     * `renderSlot` 这一票不用：kit 里仍会给它，但留着没人读的解构项只会让人以为它在被用——
     * 哪天要渲染那个非 root 子座位（`studymate.ask.session`）再把它加回来。
     */
    /** 把 `inert` 写成原生 DOM 属性，不交给 React 的未知属性处理。
     *  宿主的 React 是 18（DSH 锁 18.3.1）：它不认识布尔 `inert`，传 prop 会被丢掉（还可能
     *  报 unknown attribute）；React 19 才原生转这个属性。两种宿主都走这里，行为一致。
     *  能写 property 就写 property；老 DOM 没实现时才退回 attribute。 */
    function setNativeInert(node, on) {
      if (!node) return;
      if ('inert' in node) node.inert = !!on;
      else if (on) node.setAttribute('inert', '');
      else node.removeAttribute('inert');
    }

    // 工厂属于当前网页实例；不落盘、不读 storage。按 library 的稳定工作区身份隔离学习位置。
    const notesViewMemory = new Map();

    function StudyMateApp({ SessionProvider, renderSlot, renderFactorySlot, inRightbar = false }) {
      const hostKit = { SessionProvider, renderFactorySlot };
      const [library, load] = useLibrary();
      const reload = useRefresh(load);
      // 栏宽住在最外层：换科目、换层级都不变（规格 §4.4「宽度全局各记一份」）
      const [paneWidths, resizePane] = usePaneWidths();
      // 动效档同属浏览器本地偏好，也住最外层（规格 §4.4）
      const [motion, pickMotion] = useMotion();
      const getMotionScale = useCallback(() => motionFor(motion,
        window.matchMedia('(prefers-reduced-motion: reduce)').matches).ms / MOTION_MS.full, [motion]);
      // 字号档同理：换科目、换层级都不变，只影响本机
      const [font, pickFont] = useFont();
      const [view, setView] = useState('home');
      const [slug, setSlug] = useState('');
      const [nodeId, setNodeId] = useState('');
      // 同一个 main 里的两个面：learning = 三级学习页，notes = 无界笔记。
      // notesMounted 一旦置真就不再回落：笔记第一次用才挂载（懒挂载——左栏切「笔记」、
      // 右栏点「笔记」tab 或窄轨都会先把 Board 挂起来），切走只隐藏、不卸载，画布节点、
      // 资源树、编辑中的内容都留在内存里。落盘归 NativeMainPanel 里的 Board（唯一 owner），
      // 这一层只负责挂载、共享 store 与隐藏，不替它读笔记数据。
      const [surface, setSurface] = useState('learning');
      const [notesMounted, setNotesMounted] = useState(false);
      // inert 不走 React prop（宿主 React 18 会丢），用稳定 ref 在提交时写成原生属性。
      // 有 layout effect 就用它（切面与 inert 同一帧提交）；Node 里的 React 桩没有这个钩子，
      // 退回 useEffect，两条路都只是「提交后立刻赋值」。
      const learningSurface = useRef(null);
      const notesSurface = useRef(null);
      (React.useLayoutEffect || useEffect)(() => {
        setNativeInert(learningSurface.current, surface !== 'learning');
        setNativeInert(notesSurface.current, surface !== 'notes');
      }, [surface, notesMounted]);
      // 等待会话就绪的引用跨面板挂载保留；插入后由该会话的草稿持有。
      const [quotes, setQuotes] = useState([]);
      const queueQuote = useCallback((quote) => {
        const ref = encodeQuoteRef(quote);
        setQuotes((pending) => pending.some((entry) => encodeQuoteRef(entry) === ref) ? pending : pending.concat(quote));
      }, []);
      const clearQuote = useCallback((ref) => {
        setQuotes((pending) => pending.filter((entry) => encodeQuoteRef(entry) !== ref));
      }, []);
      const [paletteOpen, setPaletteOpen] = useState(false);
      const [attempts, setAttempts] = useState(() => new Map());
      /**
       * 主观题草稿（#213）：**另起一份状态，不进 attempts Map**。
       * Map<stateKey, {text, at, seq, pending, dirty, retry}>。草稿没有「对/错」，也不该
       * 出现在「作答 N/M」里——它只是输入框的内容，落盘只服务切 tab / 刷新后的回填。
       */
      const [drafts, setDrafts] = useState(() => new Map());
      // 标注（③）：一份（科目 + 节点）一格——`{items, version, present, pending, note}`。
      // 读走 payload 的 node.annotations，写走整份数组 + operationId + expectedVersion（见
      // createAnnotationWriter）；`present:false` 是老 payload（宿主还没有这一格）的起点。
      const [annotations, setAnnotations] = useState(() => new Map());

      /* 草稿的本地状态以 ref 为准（**同步**更新）：防抖计时器、blur、写回执三条路都会在同一
         个 tick 里读写同一格；只靠 setState 的函数式更新，ref 会慢一拍，重复 flush 就多写了
         一次。`applyDrafts` 先改 ref 再上屏，读到的永远是这一笔之后的状态。 */
      const draftsRef = useRef(drafts);
      const draftTimers = useRef(new Map());
      const applyDrafts = useCallback((mutate) => {
        const next = mutate(draftsRef.current);
        draftsRef.current = next;
        setDrafts(next);
        return next;
      }, []);
      useEffect(() => () => {
        draftTimers.current.forEach((timer) => clearTimeout(timer));
        draftTimers.current.clear();
      }, []);

      const subjects = (library.data && library.data.subjects) || [];
      const workspace = notesBridge && library.status !== 'error' && typeof library.data?.workspace === 'string' && !library.data.offline
        ? library.data.workspace : '';
      const [restoredWorkspace, setRestoredWorkspace] = useState('');
      const viewMemory = workspace && notesViewMemory.get(workspace);
      // 新工作区的 GET 可能迟到。没认领该工作区前，不写默认值，不把旧工作区的 Board 当成新实例。
      (React.useLayoutEffect || useEffect)(() => {
        if (!workspace || workspace === restoredWorkspace) return;
        let entry = notesViewMemory.get(workspace);
        if (!entry) {
          entry = { main: null, board: {} };
          notesViewMemory.set(workspace, entry);
        }
        const saved = entry.main;
        const savedSubject = subjects.find(item => item.slug === saved?.slug);
        const savedNode = savedSubject?.nodes.find(item => item.id === saved?.nodeId);
        setSlug(savedSubject?.slug || subjects[0]?.slug || '');
        setNodeId(savedNode?.id || '');
        setView(saved?.view === 'lesson' && savedNode ? 'lesson' : saved?.view !== 'home' && savedSubject ? 'subject' : 'home');
        setSurface(saved?.surface === 'notes' ? 'notes' : 'learning');
        setNotesMounted(Boolean(saved?.notesMounted || saved?.surface === 'notes'));
        setRestoredWorkspace(workspace);
      }, [workspace, restoredWorkspace, subjects]);
      (React.useLayoutEffect || useEffect)(() => {
        if (workspace && workspace === restoredWorkspace && viewMemory) {
          viewMemory.main = { surface, view, slug, nodeId, notesMounted };
        }
      }, [workspace, restoredWorkspace, viewMemory, surface, view, slug, nodeId, notesMounted]);
      const subject = subjects.find((s) => s.slug === slug) || null;
      const node = subject ? (subject.nodes.find((n) => n.id === nodeId) || null) : null;
      const lesson = useMemo(() => (node && node.lesson_md ? parseLesson(node.lesson_md) : null), [node]);
      // 笔记只有组合产物才有：旧用法（离线导出 / 老宿主 / 纯 lib/client.js）没有这三件，
      // 就不出现任何新入口，学习页与从前一字不差。
      const notesReady = !!(notesBridge
        && typeof notesBridge.createNotesWorkspace === 'function'
        && typeof notesBridge.LearningNotesTree === 'function'
        && typeof notesBridge.LearningNotesPanel === 'function');
      // 一份外部 store 跟着这个 main 活：不是模块级单例，两个 main 不会互相串选中/正文。
      const notesWorkspace = useMemo(() => (notesReady ? notesBridge.createNotesWorkspace() : null), []);
      useEffect(() => () => {
        if (notesWorkspace && typeof notesWorkspace.detach === 'function') notesWorkspace.detach();
      }, [notesWorkspace]);
      // 笔记的「这一课」三元组：workspace 是绝对路径字符串，subject 是 slug（不是对象），
      // node 是节点 id。与无界课程引用保存的形状完全一致，跳转才不用二次翻译。
      const notesScope = useMemo(() => (notesReady && library.data && subject
        ? { workspace: library.data.workspace, subject: subject.slug, title: subject.name }
        : null), [notesReady, library.data, subject]);
      const ensureNotes = useCallback(() => setNotesMounted(true), []);
      const notesContext = useMemo(() => (notesWorkspace && notesScope
        ? { bridge: notesWorkspace, scope: notesScope, ensureNotes }
        : null), [notesWorkspace, notesScope, ensureNotes]);
      // 没有课件正文也允许进三栏：右栏的笔记不依赖 lesson。纯旧用法没有笔记，
      // 仍旧走原来的 MissingLesson 单栏页（不凭空把左右栏塞给学生）。
      const reading = view === 'lesson' && subject && node && !!(lesson || notesContext);

      useEffect(() => {
        if (!workspace && !slug && subjects[0]) setSlug(subjects[0].slug);
      }, [subjects, slug, workspace]);

      const onSearchKey = useCallback((event) => {
        if (surface !== 'learning' || event.defaultPrevented) return;
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
          event.preventDefault();
          if (inRightbar) event.stopPropagation();
          setPaletteOpen((open) => !open);
        } else if (event.key === 'Escape' && paletteOpen) {
          if (inRightbar) event.stopPropagation();
          setPaletteOpen(false);
        }
      }, [surface, inRightbar, paletteOpen]);
      useEffect(() => {
        // 主面板保留全局搜索；右栏与会话并列，焦点在右栏学习面内才处理快捷键。
        if (inRightbar) return;
        window.addEventListener('keydown', onSearchKey);
        return () => window.removeEventListener('keydown', onSearchKey);
      }, [inRightbar, onSearchKey]);

      /* 写队列：一份（科目 + 节点）一条，串行发。它是 useRef 里的单体——重挂/重渲染都不重排队，
         不然「点了两下」会被拆成两条互不知情的队列，第二笔必然带着过期版本号被拒。 */
      const writer = useRef(null);
      if (writer.current === null) {
        writer.current = createAttemptWriter({
          send: sendAttempt,
          // 写成了：回执里那份就是盘上的真相，直接覆盖这一题（`seq` 还是它自己的，所以回执
          // 盖得住自己那一条、盖不住比它更新的本地作答）
          onApplied: (job, body, note) => {
            if (job.kind === 'draft') {
              // 草稿成功只结算它自己：**不 reload**（重读回来的历史与上次结果跟草稿无关，
              // 反而会在输入框正被敲的时候触发一次合并）。
              const saved = body && body.attempts && body.attempts['草稿']
                ? body.attempts['草稿'][job.questionId] : null;
              applyDrafts((prev) => settleDraft(prev, job, saved));
              return;
            }
            const incoming = attemptsFromReceipt(job.node, body.attempts);
            setAttempts((prev) => mergeNodeAttempts(settleAttempt(prev, job, note), job.node, incoming, job.seq));
            reload();   // 顺带重读一次 payload（合并轮询：在飞时只记一笔，回来补读）
          },
          onRefused: (job, body, retrying) => {
            if (job.kind === 'draft') {
              if (retrying) return;   // 409 会自动带新版本重来一次
              // 草稿失败**不在题目上挂提示**：学生每两秒看到一次告警比丢字更糟。静默退避重试。
              applyDrafts((prev) => settleDraft(prev, job, null));
              // settleDraft 已经把这笔的 retry 加了 1，这里直接用（再加一次会少重试一轮）
              const before = draftsRef.current.get(job.stateKey);
              const retry = before && before.retry ? before.retry : 0;
              if (retry > 3) return;
              const timer = draftTimers.current.get(job.stateKey);
              if (timer) clearTimeout(timer);
              draftTimers.current.set(job.stateKey, setTimeout(() => {
                draftTimers.current.delete(job.stateKey);
                flushDraft(job.stateKey);
              }, 1500 * retry));
              return;
            }
            if (retrying) return;   // 还会自动重来一次：提示跟着成功那一路回去（见 deliver 的 keptNote）
            setAttempts((prev) => settleAttempt(prev, job, refusalNote(body, false)));
            reload();   // 冲突就是「盘上变了」的信号：重读一次，页面上其余部分也跟上
          },
        });
      }

      /* 标注的写队列（③）：与作答那份同一条思路（串行 + 幂等键 + 版本号围栏），但它整份数组写回。
         成功用回执里的 items + version 覆盖本地；409 的终态用回执里的 annotations + version 重读
         并把话说给学生（`annotationRefusalNote`）。 */
      const annotationWriter = useRef(null);
      if (annotationWriter.current === null) {
        annotationWriter.current = createAnnotationWriter({
          send: sendAnnotations,
          onApplied: (job, body) => {
            const receipt = annotationsFromReceipt(job.node, body);
            setAnnotations((prev) => {
              const next = new Map(prev);
              const before = prev.get(job.node) || emptyAnnotations();
              next.set(job.node, {
                items: receipt.items,
                version: receipt.version || before.version,
                present: true,
                pending: Math.max(0, (before.pending || 0) - 1),
                note: '',
              });
              return next;
            });
            reload();   // 顺带重读一次 payload（读在飞时只记一笔，回来补读）
          },
          onRefused: (job, body, retrying) => {
            if (retrying) return;   // 还会按新版本自动重来一次：提示跟着成功那一路回去
            const receipt = annotationsFromReceipt(job.node, body);
            const hasReceipt = !!(body && body.annotations && typeof body.annotations === 'object');
            setAnnotations((prev) => {
              const next = new Map(prev);
              const before = prev.get(job.node) || emptyAnnotations();
              next.set(job.node, {
                items: hasReceipt ? receipt.items : before.items,   // 409：拒绝并重读回来的那份
                version: hasReceipt ? (receipt.version || before.version) : before.version,
                present: hasReceipt ? true : before.present,
                pending: Math.max(0, (before.pending || 0) - 1),
                note: annotationRefusalNote(body),
              });
              return next;
            });
            reload();
          },
        });
      }

      /**
       * 学生创建 / 编辑 / 删除一条标注：**先上屏、再排队落盘**（与作答同一条乐观路径）。
       * 参数是这一页的**下一份完整数组**——创建是 concat、编辑是 map、删除是 filter，
       * 三种动作在写队列眼里都是同一件事：整份写回。
       */
      const writeAnnotations = useCallback((targetNode, nextItems) => {
        if (!targetNode || !Array.isArray(nextItems)) return;
        const key = slug + '/' + targetNode.id;
        const before = annotations.get(targetNode.id) || emptyAnnotations();
        setAnnotations((prev) => {
          const next = new Map(prev);
          const now = prev.get(targetNode.id) || emptyAnnotations();
          next.set(targetNode.id, {
            items: nextItems,
            version: now.version,
            present: true,
            pending: (now.pending || 0) + 1,
            note: now.note,
          });
          return next;
        });
        annotationWriter.current.push({
          lineKey: key,
          subject: slug,
          node: targetNode.id,
          items: nextItems,
          expectedVersion: before.version,
          operationId: newId('op-'),
        });
      }, [annotations, slug]);

      /**
       * 学生按了一下选项（或点了自评）：**先上屏、再排队落盘**。
       *
       * 乐观更新是有意的——作答的往返不该挡住界面；但 `pending` 与 `seq` 必须同时写上：
       * 前者让这次作答在落盘之前拒绝任何读数覆盖它，后者让它在落盘之后仍比旧读数新。
       */
      const record = useCallback((key, patch) => {
        const seq = (attemptClock.seq += 1);
        setAttempts((prev) => {
          const before = prev.get(key);
          const next = new Map(prev);
          next.set(key, Object.assign(
            { at: '刚刚', chosen: null, correct: false, self: undefined, reason: undefined },
            before,
            patch,
            // 新的一次作答：上一次的提示（冲突/失败）到此为止，pending 累加（可能连点两下）
            { seq, pending: (before && before.pending ? before.pending : 0) + 1, note: undefined },
          ));
          return next;
        });
        writer.current.push(attemptJob({
          subject: slug,
          node: String(key).split('|')[0],   // stateKey = <节点id>|<锚点>|<题号>
          stateKey: key,
          patch,
          seq,
          // 兜底用 payload 里那个版本号；正常情况下队列自己记着上一次回执给的版本（更准）
          expectedVersion: node && node.attempts ? node.attempts.version : '',
        }));
      }, [slug, node && node.id, node && node.attempts && node.attempts.version]);

      /**
       * 把某一题的草稿立刻写下去（防抖到点、失焦、退避重试都走这里）。
       *
       * 写入是**幂等重放安全**的：同一个 operationId 重试只回放上次回执；文本变了就换新
       * operationId（attemptJob 每次新建）。失败由 onRefused 静默退避，不往题目上挂 note。
       */
      const flushDraft = useCallback((key) => {
        const entry = draftsRef.current.get(key);
        if (!entry || !entry.dirty) return;
        // 上一笔还在飞：这一拍不写，但**必须重新排下一拍**。否则「防抖到点时正好在飞」这条
        // 路会把计时器丢掉——学生接着打的字要等 blur 才落盘（切 tab / 关页就没了）。
        if ((entry.pending || 0) > 0) {
          const waiting = draftTimers.current.get(key);
          if (waiting) clearTimeout(waiting);
          draftTimers.current.set(key, setTimeout(() => {
            draftTimers.current.delete(key);
            flushDraft(key);
          }, DRAFT_SAVE_MS));
          return;
        }
        const at = nowIso();
        const text = entry.text;
        const seq = (attemptClock.seq += 1);
        applyDrafts((prev) => {
          const before = prev.get(key);
          if (!before) return prev;
          const next = new Map(prev);
          next.set(key, Object.assign({}, before, { seq, pending: (before.pending || 0) + 1 }));
          return next;
        });
        writer.current.push(attemptJob({
          subject: slug,
          node: String(key).split('|')[0],
          stateKey: key,
          patch: {},
          seq,
          expectedVersion: node && node.attempts ? node.attempts.version : '',
          draft: { text, at },
        }));
      }, [applyDrafts, slug, node && node.id, node && node.attempts && node.attempts.version]);

      /** 学生每敲一下：先落本地（受控值立刻回显），再排一次防抖写盘。 */
      const recordDraft = useCallback((key, value) => {
        const text = capAnswerText(value);
        const seq = (attemptClock.seq += 1);
        applyDrafts((prev) => {
          const before = prev.get(key);
          const next = new Map(prev);
          next.set(key, {
            text,
            at: before ? before.at : '',
            seq,
            pending: before ? before.pending : 0,
            dirty: true,
            retry: 0,
          });
          return next;
        });
        const timer = draftTimers.current.get(key);
        if (timer) clearTimeout(timer);
        draftTimers.current.set(key, setTimeout(() => {
          draftTimers.current.delete(key);
          flushDraft(key);
        }, DRAFT_SAVE_MS));
      }, [applyDrafts, flushDraft]);

      /* ── 实验代跑（#77）：学生按「跑一次」→ Host 半 → 事实回到这一题上 ──────────
         一条路走完：POST /api/studymate/lab-run（命令从题目里来，边界在 Host 半判）→ 回执里
         要么是事实（已经落进作答数据），要么是任务句柄（跑得久）→ 重读 payload 把落盘那一份
         并进本地（走的是与作答同一条栅栏，见 mergeNodeAttempts）。

         为什么不在 Host 半自动跑、也不在打开课件时跑：那是**学生本机上的执行**，只能由学生
         按下去。这条纪律与「命令只能从题目里来」是同一件事的两面。 */
      const [labRuns, setLabRuns] = useState(() => new Map());

      /** 把某一道题的代跑状态改一格（不动别的题、也不动作答复本）。 */
      const patchLab = useCallback((key, patch) => {
        setLabRuns((prev) => {
          const next = new Map(prev);
          next.set(key, Object.assign({ state: 'running', taskId: '', progress: '', result: null }, prev.get(key), patch));
          return next;
        });
      }, []);

      /** 一次代跑的回执 → 这一题的状态。回执形状与原生工具逐字相同（同一份实现）。 */
      const applyLabOutcome = useCallback((key, body) => {
        if (!body || typeof body !== 'object') {
          patchLab(key, { state: 'failed', note: '连不上面板那条路由。', result: null });
          return;
        }
        if (body['状态'] === '跑完了') {
          patchLab(key, { state: 'done', result: body['跑'], taskId: body['任务'] ? body['任务'].id : '', progress: '', note: body['说明'] });
          reload();   // 落盘那份并进本地（栅栏在 mergeNodeAttempts 里）
          return;
        }
        if (body['状态'] === '还在跑') {
          patchLab(key, {
            state: 'running',
            taskId: body['任务'] ? body['任务'].id : '',
            progress: (body['任务'] && body['任务'].progress && body['任务'].progress.line) || '',
            result: null,
            note: body['说明'] || '',
          });
          return;
        }
        // 拒：Host 半说清了为什么与下一步，原样摊开给学生看（不加工成判决）
        patchLab(key, { state: 'refused', result: body['拒'] || null, note: '', taskId: '' });
      }, [patchLab, reload]);

      const runLab = useCallback((questionId) => {
        const key = attemptStateKey(node ? node.id : '', questionId);
        patchLab(key, { state: 'running', taskId: '', progress: '', result: null, note: '' });
        fetch(LAB_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ subject: slug, node: node ? node.id : '', question: questionId }),
        }).then(async (response) => ({ status: response.status, body: await response.json().catch(() => null) }))
          .then((result) => applyLabOutcome(key, result.body))
          .catch((error) => patchLab(key, {
            state: 'failed', result: null,
            note: '连不上代跑那条路由：' + String((error && error.message) || error),
          }));
      }, [slug, node && node.id, patchLab, applyLabOutcome]);

      /* 跑得久时问一次任务板子（GET /api/studymate/tasks）：把进度行摊在按钮下面。
         只在这一页还有「跑着」的任务时才问，跑完就停——不做轮询常驻、不加重页面负担。 */
      useEffect(() => {
        const live = [...labRuns.values()].filter((one) => one.state === 'running' && one.taskId);
        if (!live.length) return undefined;
        let stopped = false;
        const tick = () => {
          fetch(TASKS_ENDPOINT, { headers: { accept: 'application/json' } })
            .then((response) => (response.ok ? response.json() : null))
            .then((board) => {
              if (stopped || !board || !Array.isArray(board.tasks)) return;
              setLabRuns((prev) => {
                const next = new Map(prev);
                let touched = false;
                next.forEach((one, key) => {
                  if (one.state !== 'running' || !one.taskId) return;
                  const found = board.tasks.find((task) => task.id === one.taskId);
                  if (!found) return;
                  const line = (found.progress && found.progress.line) || '';
                  if (line === one.progress) return;
                  next.set(key, Object.assign({}, one, { progress: line }));
                  touched = true;
                });
                return touched ? next : prev;
              });
              // 只在**板子上真见过**这个任务、而它现在已经不在「排队/运行/取消中」里时重读一次
              // payload——那说明它刚结束，事实已经落盘了。板子上一条都没有（还没跑到、或者
              // 宿主那条路由没挂）时什么都不做：读不到不是「它结束了」，凭这个反复重读会把
              // 页面拖成轮询机（曾是这样）。
              const settled = live.some((one) => {
                const found = board.tasks.find((task) => task.id === one.taskId);
                return !!found && !['排队', '运行', '取消中'].includes(found.status);
              });
              if (settled) reload();
            })
            .catch(() => { /* 板子读不到不影响这一页；下一次 tick 再试 */ });
        };
        const timer = setInterval(tick, 1500);
        tick();
        return () => { stopped = true; clearInterval(timer); };
      }, [labRuns, reload]);

      // 进课件页（以及每次重读 payload）时把盘上的作答**并进**本地：payload 的
      // node.attempts.questions 是 attempts/<NNNN>-<节点id>.json 的「题」那一层，键就是这里的
      // stateKey（<节点id>|<锚点>|<题号>）。合并走栅栏（mergeNodeAttempts）——读数在飞的时候
      // 学生可能刚又答了一题，那一笔不许被这份旧读数盖掉。状态只服务当场回顾（「上次你选了 B」），
      // 不做汇总视图、不排期、不算复习队列（目标态规格 §5.3）。
      useEffect(() => {
        if (!node || !node.attempts) return;
        // 队列里没有在飞的写入、且这个版本号不是我们早就走过的那份时才采纳（见 acceptVersion）
        writer.current.acceptVersion(slug + '/' + node.id, node.attempts.version);
        setAttempts((prev) => mergeNodeAttempts(prev, node.id, attemptsFromPayload(node), library.readSeq));
        // 草稿同样有「旧读数盖住在写的字」的问题：本地 dirty / pending / 更新的 seq 挡住盘上那份
        applyDrafts((prev) => mergeNodeDrafts(prev, node.id, draftsFromPayload(node), library.readSeq));
      }, [node && node.id, node && node.attempts && node.attempts.version]);

      // 进出课件页（以及每次重读 payload）时读盘上的标注：`node.annotations` 是 Host 半给的
      // `{present, version, items}`。采纳与否交给写队列的版本围栏（acceptPayload）：还有在飞的写入、
      // 或这份版本我们早就走过（过期读数）时不采纳——那会把刚写完的结果盖回旧的。
      useEffect(() => {
        if (!node) return;
        const key = slug + '/' + node.id;
        const payload = annotationsFromPayload(node);
        if (!annotationWriter.current.acceptPayload(key, payload)) return;
        setAnnotations((prev) => {
          const before = prev.get(node.id) || emptyAnnotations();
          if (before.present === payload.present && before.version === payload.version
            && sameJsonValue(before.items, payload.items)) return prev;
          const next = new Map(prev);
          next.set(node.id, {
            items: payload.items,
            version: payload.version,
            present: payload.present,
            pending: 0,
            note: before.note,
          });
          return next;
        });
      }, [slug, node && node.id, node && node.annotations && node.annotations.version]);

      // 上屏后回到顶部——**只有单栏那两级**（主页 / 科目主页）：三级是「每一级一屏」，
      // 从课件退回科目主页还停在正文中间会很怪。课件页**不走这里**：它有独立的滚动区，
      // 归 `useReadingPosition` 管，切视图回来要回到原位（#76）。
      // 只在层级真的换了才归零：数据静默重读（`view`/`slug`/`nodeId` 没变）不该把位置打回顶部。
      const scroller = useRef(null);
      const whereRef = useRef(null);
      useEffect(() => {
        const where = view + '\u0000' + slug + '\u0000' + nodeId;
        if (whereRef.current === where) return;
        whereRef.current = where;
        if (scroller.current) scroller.current.scrollTop = 0;
      }, [view, slug, nodeId]);

      const goHome = () => setView('home');
      const goSubject = (next) => { setSlug(next.slug); setNodeId(''); setView('subject'); };
      const goLesson = (nextSubject, id) => { setSlug(nextSubject.slug); setNodeId(id); setView('lesson'); };
      // 无界笔记里的课程引用 → 学习端。**先精确解析**（workspace + 科目 slug + 节点 id），
      // 解析不到就什么都不做（Back/笔记那边显示失效提示），绝不按标题猜一课；解析到就
      // 走与左栏节点树同一条 goLesson，不重建笔记 Board。
      const onNavigateCourse = (ref) => {
        const hit = findCourse(library.data, ref);
        if (!hit) return false;
        goLesson(hit.subject, hit.node.id);
        setSurface('learning');
        return true;
      };
      // 笔记里那张只读课程卡：找不到 → 明确的失效提示；没有课件正文 → 明确的空状态。
      // 都返回 legacy React 元素，不把课件正文复制进笔记数据。
      const renderCourse = (ref) => {
        const hit = findCourse(library.data, ref);
        if (!hit) return h(CourseRefMissing, { refValue: ref });
        return h(CoursePreview, {
          key: hit.subject.slug + '/' + hit.node.id,
          workspace: library.data.workspace,
          subject: hit.subject,
          node: hit.node,
          refValue: ref,
          onNavigate: onNavigateCourse,
        });
      };
      // 面包屑第一项（学习工作台）与无 notes 时的品牌，都回学习主页——主页本身没被删，
      // 只是不再占一个叫「主页」的并列顶栏按钮。
      const goWorkspace = () => { setSurface('learning'); goHome(); };
      const toggleSurface = () => {
        if (!notesBridge) return;
        setPaletteOpen(false);
        setSurface((current) => (current === 'notes' ? 'learning' : 'notes'));
        setNotesMounted(true);
      };

      if (library.status === 'loading') {
        return h('div.smb-root', null, h('div.smb-empty', null, rt('loading_workspace')));
      }
      if (library.status === 'error') {
        return h('div.smb-root', null,
          h('div.smb-empty', null,
            h('div', { style: { fontWeight: 600, marginBottom: 6, color: 'var(--smb-text)' } }, rt('workspace_error')),
            h('div', null, library.error),
            h('button.smb-btn', { style: { marginTop: 12 }, onClick: () => load(false) }, rt('retry'))));
      }
      // 导出产物是**只读快照**（⑤）：离线页没有 Host 半，写请求一律 403。标记由导出页在
      // `window.__STUDYMATE_EXPORT__.library` 快照上打（`offline: true`，见 lib/export/page.ts），
      // 阅读端只认 payload 里这一格，不读任何宿主内部全局。只读时高亮与标注列表照常渲染，
      // 编辑 / 删除 / 重指 / 引用提问入口全部不出现，也不发起写请求。
      const readOnly = !!(library.data && library.data.offline);

      return h('div.smb-root', {
        'data-motion': motion, 'data-surface': surface, 'data-readonly': readOnly ? '1' : null, 'data-font': font,
        onKeyDown: inRightbar ? onSearchKey : undefined,
      },
        h(TopBar, {
          view, subject, node, surface,
          onToggleSurface: toggleSurface,
          onWorkspace: goWorkspace,
          onHome: goHome,
          onSubject: goSubject,
          onSearch: () => setPaletteOpen(true),
          motion,
          onMotion: pickMotion,
          font,
          onFont: pickFont,
        }),
        // 同一个 main 的两个面。非活动面只是隐藏（visibility + inert），**不卸载**：
        // 学习的滚动位置由布局保住，笔记的 ReactFlow 尺寸一直都在、视口不会被重建；
        // inert 同时拿掉隐藏面的焦点、快捷键与点击，笔记不会在后台吃键。
        h('div.smb-surfaces', null,
          h('div.smb-surface', {
            'data-proto': 'learning-surface',
            ref: learningSurface,
            'data-hidden': surface === 'learning' ? null : '1',
            'aria-hidden': surface === 'learning' ? null : 'true',
          },
          // 壳分层级（规格 §4.1）：主页与科目主页**单栏**（这条 .smb-scroll 就是唯一滚动区），
          // 课件阅读页**三栏**，左右栏由 LessonPage 自己管、默认收起——所以它不套 .smb-scroll。
          reading
            ? h(LessonPage, {
              subject, node, lesson: lesson || EMPTY_LESSON, attempts, record,
              drafts, recordDraft, onDraftBlur: flushDraft,
              labRuns, onLabRun: runLab,
              onLesson: goLesson, onQuote: queueQuote, quotes,
              onQuoteClear: clearQuote,
              widths: paneWidths, onResizePane: resizePane, hostKit,
              annotations: annotations.get(node.id) || EMPTY_ANNOTATIONS,
              onAnnotationsWrite: writeAnnotations,
              readOnly,
              notesContext, onSubject: goSubject, onOpenLessonNote: onNavigateCourse, missing: !lesson,
            })
            : h('div.smb-scroll', { ref: scroller },
              view === 'lesson' && subject && node
                ? h(MissingLesson, { subject, node, onSubject: goSubject })
                : view === 'subject' && subject
                  ? h(SubjectPage, { subject, onLesson: goLesson, onRefresh: reload })
                  : subjects.length
                    ? h(HomePage, {
                      subjects,
                      unreadable: (library.data && library.data.unreadable) || [],
                      onSubject: goSubject,
                      onLesson: goLesson,
                      onRetry: () => load(false),
                    })
                    // #222 的空态：没有科目时学习这一面给整页说明，但顶栏仍在——
                    // 学生照样能切到无界笔记（集中库不依赖学习科目）。
                    : h('div.smb-wrap', null, h(EmptyLibrary, {
                      unreadable: (library.data && library.data.unreadable) || [],
                      workspace: library.data && library.data.workspace,
                      onRetry: () => load(false),
                    }))),
          paletteOpen ? h(SearchPalette, {
            subjects,
            onClose: () => setPaletteOpen(false),
            onPick: (hit) => {
              setPaletteOpen(false);
              if (hit.node && hit.subject) goLesson(hit.subject, hit.node.id);
              else if (hit.subject) goSubject(hit.subject);
            },
          }) : null),
          notesBridge && notesMounted && (!workspace || restoredWorkspace === workspace)
            ? h('div.smb-surface.smb-surface--notes', {
              key: workspace || 'notes-surface',
              'data-proto': 'notes-surface',
              ref: notesSurface,
              'data-hidden': surface === 'notes' ? null : '1',
              'aria-hidden': surface === 'notes' ? null : 'true',
            },
            h(notesBridge.NativeMainPanel, {
              active: surface === 'notes',
              SessionProvider,
              renderSlot,
              renderFactorySlot,
              chatSlot: notesChatSlot(inRightbar),
              scopedShortcuts: inRightbar,
              getMotionScale,
              // 笔记的 store 只跟着当前阅读端实例；Board 仍是唯一的落盘 owner，
              // 学习侧只通过这份 bridge 共享选中与正文。
              workspaceBridge: notesWorkspace,
              viewMemory: viewMemory?.board,
              courseLibrary: library.data,
              onNavigateCourse,
              renderCourse,
            }))
            : null));
    }

    function Fold({ title, count, open, onToggle, children }) {
      return h('div', { className: 'smb-fold' },
        h('button', { className: 'smb-fold__head', onClick: onToggle },
          title, h('span', { className: 'smb-fold__count' }, String(count))),
        open ? h('div', { className: 'smb-fold__body' }, children) : null);
    }

    /* 四个附件折叠块（术语表 / 参考资源 / 学习记录 / 误解记录）**都要有空态**：
       空目录不是错误，但展开一片空白等于什么都没说——#78 的验收就卡在这条上，
       而术语表曾是四个块里唯一漏掉空态的（其余三块的空文案见 ReferenceFoldBody /
       RecordsBody / MisconceptionBody）。 */
    function GlossaryBody({ groups }) {
      const filled = (groups || []).filter((group) => (group.terms || []).length > 0);
      if (filled.length === 0) return h('div', { className: 'smb-meta' }, '这个科目的 GLOSSARY.md 里还没有词条。');
      return filled.map((group, gi) => h('div', { key: gi },
        h('div', { className: 'smb-left__title' }, h('b', null, group.title)),
        group.terms.map((term, ti) => h('div', { className: 'smb-term', key: ti },
          h('b', null, term.term),
          h('p', null, term.def),
          term.avoid ? h('i', null, '别叫：' + term.avoid) : null))));
    }

    /* 误解记录：字段定型见 schemas/misconceptions.schema.json（topic / source / evidence / status / at）。
       旧文件里的 question / answer_summary / misunderstanding 仍读得进——归一在
       lib/core/misconceptions.ts 做，这里只兜一层「新字段没有就退回旧字段」，别让老档案空着。
       `items` 兜一层空数组：payload 里少这一项时该走空态，而不是报「读不到」吓人。 */
    function MisconceptionBody({ items }) {
      if (!(items || []).length) return h('div', { className: 'smb-meta' }, '还没有误解记录。');
      return items.map((item, i) => h('div', { className: 'smb-mis', key: i },
        h('b', null, item.topic,
          h('span', { className: 'smb-chip' }, item.status || '未处理'),
          item.source ? h('span', { className: 'smb-chip' }, item.source) : null,
          item.legacy && item.legacy.importance === 'high' ? h('span', { className: 'smb-chip' }, '要紧') : null),
        h('p', null, item.evidence || (item.legacy && item.legacy.question) || ''),
        h('em', null, '当时怎么解的：'
          + ((item.legacy && (item.legacy.answer_summary || item.legacy.misunderstanding)) || '（没留下）')),
        item.at ? h('time', null, item.at) : null));
    }

    function RecordsBody({ records }) {
      if (!(records || []).length) return h('div', { className: 'smb-meta' }, '还没有学习记录。');
      return records.map((record, i) => h('div', { className: 'smb-rec', key: i },
        h('time', null, record.date || '—'), h('div', null, record.title)));
    }

    /* ── 路线图：按前置依赖分层的卡片 ───────────────────────────────────── */

    function Roadmap({ subject, onNode }) {
      if (!subject) return null;
      /* 一个节点都没有的科目：画出来会是一片空白（图例 + 空的表），
         学生看不出是「还没建课」还是「页面坏了」。所以在这儿就把话说清楚——空态是
         这一块**自己的**输出，不是留白。今天 `lib/library.ts` 会把零节点的科目整个
         跳过（建课建到一半的目录不进 payload），这条因此是兜底：hand-fed 的 payload
         （导出副本、别的调用方）同样不该画出空地图。 */
      if (!subject.nodes.length) {
        return h('div.smb-empty', null, subject.name + ' 还没有节点——先把这个科目的大纲写出来。');
      }
      const byLevel = [];
      for (const node of subject.nodes) {
        if (!byLevel[node.level]) byLevel[node.level] = [];
        byLevel[node.level].push(node);
      }
      // 图表的文字替代（规格 §4.4）：容器一句 aria-label 说清「这是什么」，
      // 细节交给下面视觉隐藏的 RoadmapTable——读屏用户拿得到前置关系，不只是听到「图」。
      const label = '路线图：' + subject.name + '，' + byLevel.length + ' 层、' + subject.nodes.length
        + ' 个节点；按前置依赖分层，从上往下读。';

      return h('div', { className: 'smb-map', role: 'group', 'aria-label': label },
        h('div', { className: 'smb-map__legend' },
          h('span', null, h('i', { className: 'smb-dot smb-dot--未开始' }), '未开始'),
          h('span', null, h('i', { className: 'smb-dot smb-dot--学习中' }), '学习中'),
          h('span', null, h('i', { className: 'smb-dot smb-dot--已学完' }), '已学完'),
          h('span', { className: 'smb-meta' }, '点卡片进课件。')),
        h('div', { className: 'smb-map__cols' },
          byLevel.map((nodes, level) => (nodes
            ? h(RoadmapLevel, { key: level, level, nodes, subject, onNode })
            : null))),
        h(RoadmapTable, { subject, label }));
    }

    /** 路线图的无障碍兜底：视觉隐藏的 <table>（`.smb-vh` 是屏幕阅读器专用，视觉上看不见）。 */
    function RoadmapTable({ subject, label }) {
      return h('table', { className: 'smb-vh' },
        h('caption', null, label),
        h('thead', null, h('tr', null,
          h('th', { scope: 'col' }, '节点'),
          h('th', { scope: 'col' }, '层'),
          h('th', { scope: 'col' }, '前置'),
          h('th', { scope: 'col' }, '状态'))),
        h('tbody', null, subject.nodes.map((node) => h('tr', { key: node.id },
          h('th', { scope: 'row' }, node.title),
          h('td', null, String((node.level || 0) + 1)),
          h('td', null, node.prerequisites.length
            ? node.prerequisites
              .map((id) => ((subject.nodes.find((one) => one.id === id) || {}).title || id))
              .join('、')
            : '无'),
          h('td', null, node.tier)))));
    }

    /** 一层依赖：层名 + 这一层的卡片。 */
    function RoadmapLevel({ level, nodes, subject, onNode }) {
      return h('div', { className: 'smb-map__level' },
        h('div', { className: 'smb-map__levelname' }, '第 ' + (level + 1) + ' 层'),
        h('div', { className: 'smb-map__cards' },
          nodes.map((node) => h(RoadmapCard, { key: node.id, node, subject, onNode }))));
    }

    function RoadmapCard({ node, subject, onNode }) {
      const prerequisiteTitles = node.prerequisites
        .map((id) => (subject.nodes.find((n) => n.id === id) || {}).title)
        .filter(Boolean);
      const kindClass = node.kind === '实验' ? '实验' : node.kind === '实操' ? '实操' : '概念';
      return h('button', {
        className: 'smb-card smb-card--' + kindClass,
        'data-node': node.id,
        'data-proto': 'open-node',
        onClick: () => onNode(node.id),
      },
        h('div', { className: 'smb-card__top' },
          h('span', { className: 'smb-node__no' }, node.number || '—'),
          h('span', { className: 'smb-dot smb-dot--' + node.tier }),
          h('span', { className: 'smb-chip smb-chip--kind' }, node.kind),
          h('span', { className: 'smb-spacer' }),
          h('span', { className: 'smb-chip smb-chip--' + node.tier }, node.tier)),
        h('div', { className: 'smb-card__title' }, node.title),
        h('div', { className: 'smb-card__goal' }, inlineNodes(node.objective, 'co' + node.id)),
        h('div', { className: 'smb-card__foot' },
          h('span', null, prerequisiteTitles.length ? '前置：' + prerequisiteTitles.join(' · ') : '无前置'),
          h('span', { className: 'smb-spacer' }),
          h('span', null, node.lesson_md ? '有课件' : '无课件')));
    }


    /** 主观题的三个分支：开放题（参考答案 + 判分要点）、预测验证（先写预测再跑）、交付物（造出来 + 证据）。
        `criteria`（判分要点）是**共享字段**（#175，判据在 `lib/core/rules.ts` 的 `SHARED_QUESTION_FIELDS`）：
        四种题型都能带，所以每个分支都在同一处带上它——非开放题没写就少这一块，不占一个只有标题的空档。 */
    /** 作答时间 → 界面那行小字。ISO 解析失败就原样显示（旧数据里的「刚刚」也照旧）。 */
    function answerTimeLabel(value) {
      const raw = String(value || '').trim();
      if (!raw || raw === '刚刚') return raw;
      const at = new Date(raw);
      if (Number.isNaN(at.getTime())) return raw;
      const pad = (n) => (n < 10 ? '0' + n : String(n));
      return pad(at.getMonth() + 1) + '-' + pad(at.getDate()) + ' '
        + pad(at.getHours()) + ':' + pad(at.getMinutes());
    }

    /** 两个时间戳哪个更新（`刚刚` 永远最新）：草稿的「时」与上次结果的「时」取较晚者展示。 */
    function newestAnswerStamp(first, second) {
      const rank = (value) => {
        const raw = String(value || '');
        if (!raw) return -Infinity;
        if (raw === '刚刚') return Infinity;
        const at = Date.parse(raw);
        return Number.isNaN(at) ? 0 : at;
      };
      return rank(first) >= rank(second) ? first : second;
    }

    /** 「带进答疑」（#213）：把题干与我的作答冻成一条引用。纯函数，套件直接断言这一份文本。 */
    function answerQuoteFor(item, kind, text, lesson) {
      const stem = questionStem(item);
      const head = stem.missing ? '（题干缺失）' : stem.text.trim();
      const answer = capAnswerText(text).trim();
      const label = kind === '预测验证' ? '我的预测' : '我的作答';
      return {
        text: head + '\n' + label + '：' + answer,
        anchor: { lesson: String(lesson || ''), section: '', sectionTitle: '' },
      };
    }

    function SubjectiveBody({
      item, kind, open, setOpen, self, onSelf, lab,
      value = '', onInput = null, onBlur = null, lastAt = '', onAsk = null, savedPrediction = '',
    }) {
      const isPredict = kind === '预测验证';
      const isDeliverable = kind === '交付物';
      const isOpen = kind === '开放题';
      // 三种主观分支之外（含推断不出的 null）按未知题型处理：不给参考字段、不谎称开放题（#362）。
      const unknown = !isPredict && !isDeliverable && !isOpen;
      // 各题型自己的专属参考字段；未知题型留空——旧口径不替它猜一块「参考答案」。
      const own = isPredict
        ? [['预测', '先写下预测（别先跑）'], ['比对', '跑完之后：实测是什么、与预测差在哪']]
        : isDeliverable
          ? [['交付物', '要造出什么'], ['证据', '可运行证据：测试 / 断言 / 期望输出']]
          : isOpen
            ? [['answer', '参考答案']]
            : [];
      const hasCriteria = String((item && item.criteria) || '').trim() !== '';
      const fields = hasCriteria ? [...own, ['criteria', '判分要点']] : own;
      const hasRefs = fields.length > 0;
      const labels = { 预测: '预测', 比对: '跑完的比对', 交付物: '交付物', 证据: '可运行证据', answer: '参考答案', criteria: '判分要点' };
      const hint = isPredict
        ? '先写下预测，再跑起来对照（Host 半代跑）'
        : isDeliverable
          ? '造出来并留下可运行证据（Host 半代跑）'
          : isOpen
            ? '开放题不自动判分'
            : '这道题的题型认不出来：先写下你的作答，参考内容暂缺';
      const reveal = isOpen ? '展开参考答案与判分要点' : '展开参考内容';
      const placeholder = isOpen ? '先自己写一遍，再展开参考答案对照。' : '先自己写一遍，再展开对照。';
      const text = typeof value === 'string' ? value : '';
      const at = answerTimeLabel(lastAt);
      const selfRow = h('div', { className: 'smb-btnrow' },
        h('span', { className: 'smb-meta' }, '自评：'),
        ['答对了', '答了一半', '没答上'].map((label, i) => h('button', {
          className: 'smb-btn', key: label,
          onClick: () => { onSelf(label); },
        }, label)),
        self ? h('span', { className: 'smb-chip smb-chip--学习中' }, '已记：' + self) : null);
      return h('div', null,
        // 受控输入（#213）：值住在 StudyMateApp 的 drafts 里，切 tab / 展开参考 / 刷新都从
        // 同一份状态回填。**不能用 defaultValue**——面板重新挂载时 DOM 会重建，那正是要修的 bug。
        h('textarea', {
          className: 'smb-ta', rows: 4,
          value: text,
          'data-proto': 'subjective-answer',
          placeholder,
          onChange: (event) => { if (onInput) onInput(event.target.value); },
          // 失焦立刻写一次（防抖那段「关页丢最后一段」不兜，但 blur 这一下能兜住）
          onBlur: () => { if (onBlur) onBlur(); },
        }),
        // 没有任何可展开参考字段时不放「展开」按钮，也不留一个空按钮行；答疑入口与提示语照常。
        h('div', { className: 'smb-btnrow' },
          hasRefs ? h('button', { className: 'smb-btn', disabled: open, onClick: () => setOpen(true) }, reveal) : null,
          onAsk ? h('button', {
            className: 'smb-btn', 'data-proto': 'ask-with-answer',
            disabled: text.trim() === '',
            title: text.trim() === '' ? '先写点东西，再把题干与作答带进答疑' : '把题干与你的作答带进答疑（发不发由你决定）',
            onClick: () => onAsk(),
          }, '带进答疑') : null,
          h('span', { className: 'smb-meta' }, hint)),
        h('div', { className: 'smb-answer-meta' },
          at ? h('span', { className: 'smb-meta', 'data-proto': 'answer-time' }, '上次作答：' + at) : null,
          h('span', { className: 'smb-meta' }, text.trim() === '' ? '还没写' : '已写 ' + Array.from(text).length + ' 字')),
        savedPrediction && isPredict
          ? h('div', { className: 'smb-note smb-note--hint', 'data-proto': 'saved-prediction' },
            '你当时写的预测：' + savedPrediction)
          : null,
        open && hasRefs ? h('div', null,
          fields.map(([field, label]) => h('div', { className: 'smb-ref', key: field }, h('h4', null, label),
            field === '预测'
              ? h('div', { className: 'smb-meta' }, '课件里写的预测（不是你上面写的）')
              : null,
            mathParagraphs(item[field], field))),
          lab || null,
          selfRow) : null,
        // 未知题型没有参考面板可展开：自评行仍留在作答区下方，学生可以记自评；落盘走普通作答
        // 分支（Question 的 onSelf 只在 kind === '预测验证' 时写 prediction，null 自然写 text）。
        unknown ? selfRow : null);
    }

    /**
     * 一次代跑的结果→ 界面上那几行**事实**（#77）。
     *
     * 为什么单独抽成函数：套件要能对着它断言「只显示事实」——同一份输入进来，出来的字符串里
     * 不许有「通过 / 不通过 / 正确 / 错误」这类判决词（规格 §7.3：三轨里没有一轨叫 agent）。
     * 退出码是**数字原样**，不是「成功/失败」；结局只说这次怎么结束的。
     */
    function labFactsOf(run) {
      if (!run || typeof run !== 'object') return null;
      const exit = run['退出码'];
      const out = {
        command: String(run['命令'] || ''),
        outcome: String(run['结局'] || ''),
        exit: (typeof exit === 'number') ? String(exit) : '无（被信号杀掉）',
        signal: String(run['信号'] || ''),
        ms: (typeof run['毫秒'] === 'number') ? run['毫秒'] : null,
        stdout: String(run['stdout'] || ''),
        stderr: String(run['stderr'] || ''),
        outBytes: (run['字节'] && typeof run['字节'].stdout === 'number') ? run['字节'].stdout : null,
        errBytes: (run['字节'] && typeof run['字节'].stderr === 'number') ? run['字节'].stderr : null,
        outCut: !!(run['截断'] && run['截断'].stdout),
        errCut: !!(run['截断'] && run['截断'].stderr),
        failed: String(run['起不来'] || ''),
      };
      return out.command ? out : null;
    }

    /** 一条流（stdout / stderr）：字节数 + **截断了就说截断了**（与 Host 半同一口径）。 */
    function LabStream({ name, text, bytes, cut }) {
      const empty = text === '';
      const size = bytes === null ? '' : '（' + bytes + ' 字节' + (cut ? '，超上限已截断：头尾都留、中间省略' : '') + '）';
      return h('div.smb-lab__stream', null,
        h('h5', null, name + size),
        h('pre', { 'data-empty': empty ? 'true' : null }, empty ? '（空）' : text));
    }

    /**
     * 交付物题（#77）：**学生按下去才跑**（不自动跑），跑完把事实摊开。
     *
     * 三件刻意的事：
     *   · 入口只有一个按钮，且按钮上写的就是「跑一次」——不点不跑。自动跑会让「打开课件」
     *     变成一次学生本机上的执行，那是不能悄悄发生的事。
     *   · 显示的全是事实：命令、结局、退出码、两条流（截断了就说截断了）。**没有判决词**。
     *   · 跑得久的时候把进度行与「可以取消」摊在明面上：任务板子在 Host 半（GET /api/studymate/tasks），
     *     这里只把它的那一行读回来显示；取消要有身份，走总控的工具那条路（这条路由不提供取消）。
     */
    function LabRun({ item, questionId, lab, previousLab, onLabRun }) {
      const running = lab && lab.state === 'running';
      const waiting = lab && lab.state === 'waiting';
      const note = lab && lab.note ? lab.note : null;
      // 事实有两个来源，**盘上那一份优先**：
      //   · `previousLab` = `上次结果.跑`（从 attempts/ 读回来的，刷新页面之后它还在）；
      //   · `lab.result`  = 会话里刚跑完那一次（回执里带回来的，落盘之前先上屏）。
      // 两者指向同一次运行时内容逐字相同；分开的原因是刷新之后前者还在、后者没了——
      // 「上次跑出什么」与「上次选了 B」同级，都该活过刷新（目标态规格 §5.3）。
      const fromDisk = labFactsOf(previousLab);
      const facts = fromDisk || (lab && lab.state === 'done' ? labFactsOf(lab.result) : null);
      const refusal = lab && lab.state === 'refused' ? lab.result : null;
      return h('div', { className: 'smb-lab', 'data-proto': 'lab-run' },
        h('div', { className: 'smb-btnrow' },
          h('button', {
            className: 'smb-btn', 'data-proto': 'lab-run-button',
            disabled: !!(running || waiting),
            onClick: () => { if (!running && !waiting) onLabRun(questionId); },
          }, facts ? '再跑一次' : '跑一次'),
          h('span', { className: 'smb-meta' }, '在 lab 目录里跑题目里声明的那条命令')),
        facts ? h('div', null,
          h('code', { className: 'smb-lab__cmd' }, facts.command),
          h('p', { className: 'smb-lab__fact' },
            '结局：' + facts.outcome
            + '｜退出码：' + facts.exit
            + (facts.signal ? '｜信号：' + facts.signal : '')
            + '｜用时 ' + (facts.ms === null ? '—' : facts.ms) + ' 毫秒'),
          facts.failed ? h('p', { className: 'smb-lab__fact' }, '没起来：' + facts.failed) : null,
          h(LabStream, { name: '标准输出', text: facts.stdout, bytes: facts.outBytes, cut: facts.outCut }),
          h(LabStream, { name: '标准错误', text: facts.stderr, bytes: facts.errBytes, cut: facts.errCut }),
          h('p', { className: 'smb-lab__hint' }, '以上是这次运行的原始记录（含非零退出码与报错原文）。'
            + '通过与否不在这一层——你自己看输出，自评由你在下面选。'),
          h('p', { className: 'smb-lab__hint' }, '已记进作答数据（本题库文件不动）')) : null,
        refusal ? h('div', { className: 'smb-note', role: 'status' },
          h('b', null, '这次没跑'),
          h('div', null, refusal['为什么'] || ''),
          h('div', { className: 'smb-meta' }, refusal['下一步'] || '')) : null,
        running || waiting ? h('p', { className: 'smb-lab__fact', role: 'status' },
          (waiting ? '正在起任务…' : '正在跑…')
          + (lab.taskId ? '（' + lab.taskId + '）' : '')
          + (lab.progress ? '｜' + lab.progress : '')
          + '｜跑得久可以先干别的；要停它就跟总控说取消这个任务（' + (lab.taskId || '任务') + '）。') : null,
        note ? h('p', { className: 'smb-lab__hint' }, note) : null);
    }

    /* ═══════════════════════════════════════════════════════════════════════
       错误边界（#174 ②）：坏一道题只坏它自己

       挂在两处：每道题一格（一道题的渲染崩了只丢它自己），面板根上一格（别处塌了至少
       留一张看得懂的兜底 + 一颗「重试」）。**上一片只堵住了「题干缺失」这一种数据形状**；
       同样是坏数据，`opts` 写成字符串（`.map` 不在）之类的错误仍然会把整棵树带走。

       「点学习能重挂」这件事就靠根上这一格：异常被边界接住，宿主根本看不到
       `slot entry crashed`，面板不会从 DOM 上消失，也就没有「挂不回来」这回事。
       React 的边界只能是类组件（`getDerivedStateFromError` 是唯一的接法）。
       ═══════════════════════════════════════════════════════════════════════ */

    function boundaryNote(error, options) {
      const spec = options || {};
      const detail = (error && error.message) || String(error);
      return h('div', {
        className: 'smb-note smb-note--warn smb-boundary',
        'data-proto': spec.proto || 'ui-crash', 'data-boundary': 'render', role: 'status',
      },
        h('b', null, spec.title || '这一块没渲染出来'),
        h('span', null, spec.detail || '这一块的数据或排版出了问题，同一屏的其它部分不受影响。'),
        spec.where ? h('span', { className: 'smb-meta' }, spec.where) : null,
        h('span', { className: 'smb-boundary__why' }, detail),
        spec.onRetry
          ? h('button', {
            className: 'smb-boundary__retry', type: 'button',
            'data-proto': (spec.proto || 'ui') + '-retry', onClick: spec.onRetry,
          }, '重试')
          : null);
    }

    class RenderBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) { return { error }; }

      componentDidCatch(error) {
        // 故意不写 console.error：宿主的 harness 会把页面的控制台错误算成「场景问题」，
        // 而「被边界接住」本来就不是页面问题。留痕由兜底卡片本身承担——它把
        // `error.message` 原样印在卡片上（学生、开发者都看得见），宿主也再不会看到崩溃。
        this.failure = error;
      }

      render() {
        if (!this.state.error) return this.props.children;
        return boundaryNote(this.state.error, {
          title: this.props.title,
          detail: this.props.detail,
          where: this.props.where,
          proto: (this.props.proto || 'ui') + '-crash',
          onRetry: () => this.setState({ error: null }),
        });
      }
    }

    /* -- STUDY_QUESTION_KERNEL_START -- */

    /**
     * 题干读得到读不到（#174）。
     *
     * 只回答一件事：`q` 是不是一段非空文本。渲染那边据此决定逐行排版还是给一颗占位。
     * **不能**让 `undefined.split('\n')` 在渲染里抛——宿主把这一下记成
     * `slot entry crashed in 'main'`，整个阅读端（正文 + 左右栏）一起从 DOM 消失，而且之后
     * 点「学习」也重挂不回来，只能整页刷新。一道坏数据换一整个面板，代价完全不对等。
     */
    function questionStem(item) {
      const text = item && typeof item.q === 'string' ? item.q : '';
      return { text, missing: text.trim() === '' };
    }

    /**
     * 这道题在索引里叫什么（#174 ③）。
     *
     * 原来 `buildIndex` 直接 `it('题目', item.q)`，而 `push` 里 `if (!hit.text) return`——缺 `q`
     * 的题就这样无声无息地不在索引里：学生搜题干里明明有的词，一条「题目」都搜不到，以为
     * 题库里没这道题。缺了也**要进索引**：
     *   · 字段名写成 `stem` 的那种，内容其实还在，用它并标出字段名不对（能搜到，也看得出该改哪）；
     *   · 连内容都没有的，用选项拼一段 + 第几题，至少让「有这道题、数据不全」这件事搜得到。
     * `return` 里的 `label` 会显示在搜索结果上；`text` 会被 `oneLine(stripMd(...))` 规整。
     */
    function questionIndexText(item, position) {
      const stem = questionStem(item);
      const where = position ? '第 ' + position + ' 题' : '这道题';
      if (!stem.missing) return { text: stem.text, label: null };
      const stray = item && typeof item.stem === 'string' ? item.stem.trim() : '';
      if (stray) return { text: stray, label: '缺题干（字段名写成了 stem）· ' + where };
      const opts = Array.isArray(item && item.opts)
        ? item.opts.filter((one) => typeof one === 'string' && one.trim() !== '')
        : [];
      if (opts.length) return { text: '缺题干：' + opts.join(' / '), label: '缺题干 · ' + where };
      return { text: '缺题干 · ' + where, label: '题目数据不全' };
    }

    /* -- STUDY_QUESTION_KERNEL_END -- */

    function Question({
      item, index, node, subject, stateKey, chosen, self, attempts, record,
      drafts, recordDraft, onDraftBlur, onAskAnswer, onChoose, onSelf, lab, onLabRun,
    }) {
      const [open, setOpen] = useState(false);
      const previous = attempts.get(stateKey);
      const draftEntry = drafts ? drafts.get(stateKey) : undefined;
      // 草稿条目在、文本为空 = 学生把这一版清空了。这是「显式空」，不是「没有草稿」：
      // 不能回落到历史快照的文本，否则删空最后一个字，上次提交的答案又会被填回输入框。
      // 空条目的「时」只是清空那一刻，不参与展示；`上次作答` 仍取历史快照的时刻。
      const draftText = draftEntry && draftEntry.text.trim() !== '' ? draftEntry.text : '';
      // 草稿优先于历史快照：草稿是学生正在写的这一段；只有根本没有草稿条目时才回落。
      const answerText = draftEntry
        ? draftText
        : (previous && typeof previous.text === 'string' ? previous.text : '');
      const answerAt = newestAnswerStamp(draftText ? draftEntry.at : '', previous ? previous.at : '');
      const writeDraft = typeof recordDraft === 'function' ? recordDraft : () => {};
      const flushDraft = typeof onDraftBlur === 'function' ? onDraftBlur : () => {};
      // 上一次代跑的事实（`上次结果.跑`）：读盘来的与刚跑完的那一次都落在这一格上，
      // 所以交付物题刷新一次之后那一段还在（见 LabRun 的注释）。
      const previousLab = previous ? previous.lab : undefined;
      const kind = questionKind(item);
      const objective = kind === '客观题';
      // 题干缺了就渲染占位（#174）：正文标记、作答、判分都照常，不让一道坏题带走整个面板
      const stem = questionStem(item);
      // 「上次你选了 B」：作答数据从 attempts/ 读进来（payload 的 node.attempts，写回走 POST
      // /api/studymate/attempts），状态只服务当场回顾——不做汇总视图、不排期（目标态规格 §5.3）。
      const previousText = previous
        ? (typeof previous.chosen === 'number'
          ? '上次选了 ' + letter(previous.chosen) + '，' + (previous.correct ? '对了' : '错了')
          : (previous.self ? '上次自评：' + previous.self : '上次答过'))
        : null;
      // 这一题自己的落盘状态：正在写 / 写成了 / 没写进去（冲突与失败那两句话挂在这里，学生看得见）
      const note = previous && previous.note ? previous.note : null;
      const diskText = note && note.bad
        ? '这次没写进作答数据（本题库文件不动）'
        : (previous && previous.pending ? '正在写进作答数据…' : '已记进作答数据（本题库文件不动）');

      return h('div', { className: 'smb-q' },
        h('div', { className: 'smb-q__ask' },
          h('span', { className: 'smb-q__no' }, 'Q' + (index + 1)),
          // 题型徽标（#93 条目 17）：`smb-q__kind` 是它自己的钩子（贴字的对齐、以及套件与
          // 对比度取样点都指它）。原来这里没有类名，套件里那条「右栏·题型徽标」的取样点
          // 命中的其实是顶部那条里的节点类型 chip。
          kind ? h('span', { className: 'smb-chip smb-q__kind' }, kind) : null,
          h('div', { className: 'smb-q__text' },
            // 题干读不到时给一颗看得见的占位，而不是让 `undefined.split` 把整个 slot 带走
            // （#174）。带上节点号与题号：学生、老师都能顺着它回工作区把字段补上。
            // 读得到才排版，排版走 `mathParagraphs`（#272：` ``` ` 围栏与 `\$` 不参与公式配对）。
            stem.missing
              ? h('div', {
                className: 'smb-note smb-note--warn smb-q__missing',
                'data-proto': 'question-missing', 'data-missing': 'q', role: 'status',
              },
                h('b', null, '这道题的数据缺了题干'),
                h('span', null, '题库里这道题的 q 是空的（或者写成了别的字段名）。正文标记与作答都照常，补上题干后重新加载这一篇即可。'),
                h('span', { className: 'smb-q__missing__where' },
                  '节点 ' + ((node && node.id) || '未知') + ' · 第 ' + (index + 1) + ' 题'))
              : mathParagraphs(item.q, 'q'),
            previousText ? h('span', { className: 'smb-review' }, previousText) : null,
            note ? h('div', { className: 'smb-q__note', 'data-tone': note.bad ? 'warn' : 'info', role: 'status' }, note.text) : null)),
        objective
          ? h('div', { className: 'smb-q__opts' }, (item.opts || []).map((opt, i) => {
            let state = null;
            if (chosen === i) state = i === item.ans ? 'right' : 'wrong';
            else if (chosen != null && i === item.ans) state = 'answer';
            return h('button', {
              className: 'smb-opt', key: i, 'data-state': state, 'data-proto': 'option',
              onClick: () => {
                onChoose(i);
                record(stateKey, { chosen: i, correct: i === item.ans });
              },
            }, h('span', { className: 'smb-opt__l' }, letter(i)), h('span', null, mathNodes(opt, 'opt' + i)));
          }))
          : h(SubjectiveBody, {
            item, kind, open, setOpen, self,
            value: answerText,
            onInput: (next) => writeDraft(stateKey, next),
            onBlur: () => flushDraft(stateKey),
            lastAt: answerAt,
            savedPrediction: previous && typeof previous.prediction === 'string' ? previous.prediction : '',
            onAsk: typeof onAskAnswer === 'function' && answerText.trim() !== ''
              ? () => onAskAnswer(item, kind, answerText)
              : null,
            // 交付物题多一块：#77 的代跑入口与事实块（只有这一种题型有命令可跑）
            lab: kind === '交付物'
              ? h(LabRun, { item, questionId: attemptQuestionId(stateKey), lab, previousLab, onLabRun })
              : null,
            onSelf: (label) => {
              const right = label === '答对了';
              onSelf(label);
              // 离散动作才把文本快照进历史：预测验证写 `预测`（题库本来就把这个字段定义成
              // 学生写的），开放题 / 交付物写 `作答`。草稿那条路永远不 push 历史。
              record(stateKey, kind === '预测验证'
                ? { chosen: null, correct: right, self: label, prediction: answerText }
                : { chosen: null, correct: right, self: label, text: answerText });
            },
          }),

        objective && chosen != null ? h('div', { className: 'smb-why', 'data-right': String(chosen === item.ans) },
          h('b', null, chosen === item.ans ? '对了' : '不对，答案是 ' + letter(item.ans)),
          h('p', null, mathNodes(item.why, 'why')),
          h('div', { className: 'smb-meta' }, diskText)) : null);
    }

    /* ═══════════════════════════════════════════════════════════════════════
       作答落盘：写队列 + 合并轮询 + 陈旧响应围栏

       一条作答的完整路径（目标态规格 §4.3、§7.3；ADR-0007）：
         点选项 → 本地乐观更新（pending+1）→ 写队列 → POST /api/studymate/attempts
         → Host 半写 attempts/<NNNN>-<节点id>.json → 回执带回落盘那份 → 覆盖本地那一条。
       刷新页面时走的是另一条：GET /library 的 node.attempts.questions → 合并进本地。

       三件东西合起来才叫「围栏」，缺一条都不成立：

       1. **写队列**（createAttemptWriter）：一条队列管一个「科目+节点」，FIFO，同一时刻只有
          一次写在飞。必须串行——每次写入的 `expectedVersion` 得是**上一次回执里的版本号**，
          并发发出去的第二笔必然带过期版本，被 Host 409 拒绝；那不但白跑一趟，还会把「别人
          改过」与「自己撞自己」搅在一起，学生看到一条假的冲突。
       2. **合并轮询**（useLibrary 的单飞 + mergeNodeAttempts）：重读请求在飞时不排队，
          只记一个「回来之后再补读一次」；读数回来是**并进**本地，不是整体替换。
       3. **栅栏**（mergeNodeAttempts 的两行判据）：本地那条比这次读数新（seq 更大）、或者
          还有没落的写入（pending），一律不许被覆盖。于是「先发出的读、后到达的响应」永远
          盖不掉学生刚做的作答——它连门都进不来，而不是靠「后到的赢」这种运气。

       版本冲突（409 version-conflict）**不是丢数据**：Host 拒绝写入并带回当前内容与版本号，
       这里拿回执里那份就地重读（不必再跑一趟），按新版本原样重来一次，同时把冲突如实告诉
       学生（`note` 挂在那一题上，学生看得见）。
       ═══════════════════════════════════════════════════════════════════════ */

    /** 版本冲突自动重来的次数上限：第二次还撞就交给学生，别在后台无声地循环。 */
    const WRITE_RETRY_MAX = 1;

    /** 草稿防抖：停手约一秒才写一次。打字期间一个键一写会把写队列变成打字机。 */
    const DRAFT_SAVE_MS = 900;

    /**
     * 本地动作时钟：每按一次选项 +1。
     *
     * 它是**栅栏的刻度**，所以必须活得比组件久一点（读数在飞、组件重挂都可能跨过它），
     * 放在闭包里而不是 useState 里。这次会话挂载时从 0 开始：刷新页面后本地作答全空，
     * 任何一次读数都该盖得住（seq 0）。
     */
    const attemptClock = { seq: 0 };
    const attemptSeqNow = () => attemptClock.seq;

    /** 题 id（`<锚点文本>#<题号>`，attempts/ 文件里的键）→ 界面的 stateKey。 */
    function attemptStateKey(nodeId, id) {
      const parts = String(id).split('#');
      const qi = parts.pop();
      return nodeId + '|' + parts.join('#') + '|' + qi;
    }

    /**
     * stateKey（`<节点id>|<锚点文本>|<题号>`）→ 题 id。**与 attemptStateKey 互为逆运算**：
     * 两边写法一旦不一致，写进去的作答就读不回来（一个题号也不能差）。
     */
    function attemptQuestionId(stateKey) {
      const parts = String(stateKey).split('|');
      const qi = parts.pop();
      parts.shift();   // 第一个字段是节点 id，不属于题 id
      return parts.join('|') + '#' + qi;
    }

    /**
     * 盘上的一条「上次结果」→ 本地那条作答。
     * `seq: 0` = 不是这次会话答的（任何读数都能覆盖它）；`pending: 0` = 没有在飞的写入。
     */
    function attemptFromDisk(last) {
      const entry = {
        at: (last && last['时']) || '',
        chosen: last && typeof last['选'] === 'number' ? last['选'] : null,
        correct: !!(last && last['对'] === true),
        self: last && last['自评'],
        reason: last && last['错因'],
        // #77：交付物题的一次**代跑事实**（命令 / 退出码 / stdout / stderr）。它跟着作答数据
        // 一起回来，所以刷新页面之后那一段还在（「上次跑出什么」与「上次选了 B」同级）。
        lab: (last && typeof last['跑'] === 'object' && last['跑'] !== null) ? last['跑'] : undefined,
        seq: 0,
        pending: 0,
      };
      // 主观题的历史快照：**有才加键**，旧数据读出来还是旧形状（套件按 deepEqual 钉着它）
      if (last && typeof last['作答'] === 'string' && last['作答'] !== '') entry.text = last['作答'];
      if (last && typeof last['预测'] === 'string' && last['预测'] !== '') entry.prediction = last['预测'];
      return entry;
    }

    /** 「题 id → 一条作答」的那张表 → stateKey → 本地作答。payload 与写回执共用这一份转换。 */
    function attemptsToLocal(nodeId, questions) {
      const out = new Map();
      for (const [id, one] of Object.entries(questions || {})) {
        out.set(attemptStateKey(nodeId, id), attemptFromDisk(one && one['上次结果']));
      }
      return out;
    }

    /** payload 里的一个节点（`node.attempts.questions`）→ stateKey → 本地作答。 */
    function attemptsFromPayload(node) {
      return attemptsToLocal(node.id, node.attempts && node.attempts.questions);
    }

    /** 写回执里的 `attempts`（`{ 题: {...} }`）→ stateKey → 本地作答。 */
    function attemptsFromReceipt(nodeId, attempts) {
      return attemptsToLocal(nodeId, attempts && attempts['题']);
    }

    /* ── 主观题草稿：状态，不是作答事件 ──────────────────────────────────
     *
     * 打字产生的文本**不进 attempts Map**（那是「作答历史 + 上次结果」的地盘）：它另起一份
     * drafts 状态，只服务「切 tab / 刷新之后输入框里的字还在」。落盘走同一条写队列，但每次
     * 只发 `{草稿:{文本,时}}`；Host 半只更新顶层 `草稿[题 id]`，不 push 历史、不动上次结果。
     * 只有自评 / 代跑这类离散动作才把文本快照进历史条目。
     */

    /** 与 schemas/attempts.schema.json 的 maxLength 同一数：写入侧截断而不是拒绝。 */
    const ANSWER_TEXT_MAX = 8192;

    function capAnswerText(value) {
      const text = String(value == null ? '' : value);
      // 与服务端 capText 同口径：按**码点**判定与截断。按 UTF-16 长度判定会把 5000 个 emoji
      // 当成 10000 个字符（虽然截断本身没错，但判定先把短文本误判成超长）。
      const points = Array.from(text);
      return points.length <= ANSWER_TEXT_MAX ? text : points.slice(0, ANSWER_TEXT_MAX).join('');
    }

    /** payload 里的顶层 `草稿` → stateKey → 本地草稿（旧 payload 没有这一份就空）。 */
    function draftsFromPayload(node) {
      const out = new Map();
      const raw = node && node.attempts && node.attempts.drafts;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
      for (const [id, one] of Object.entries(raw)) {
        if (!one || typeof one !== 'object' || typeof one['文本'] !== 'string') continue;
        // 空草稿是**墓碑**：保留这个键，读侧才知道「学生显式清空了」，不能回落到历史文本。
        // 只含空白的文本按空串收，与输入框「没字」同一口径；非空文本原样保留（缩进有意义）。
        const text = one['文本'].trim() === '' ? '' : one['文本'];
        out.set(attemptStateKey(node.id, id), {
          text,
          at: typeof one['时'] === 'string' ? one['时'] : '',
          seq: 0,
          pending: 0,
          dirty: false,
          retry: 0,
        });
      }
      return out;
    }

    /**
     * 草稿的栅栏：与 mergeNodeAttempts 同形，但多一条 `dirty`。
     *
     * 「刚打完、防抖还没触发」的那段字在盘上根本不存在，只靠 seq 挡不住——所以本地只要还有
     * **没落盘的修改**（dirty），盘上读回来的草稿就不许覆盖输入框。否则两个标签页开同一节课，
     * B 点一次自评触发 reload，A 正在写的字就被盘上那份旧草稿吞了。
     */
    function mergeNodeDrafts(local, nodeId, incoming, allowSeq) {
      const prefix = nodeId + '|';
      const next = new Map(local);
      const mine = new Map();
      next.forEach((entry, key) => {
        if (key.indexOf(prefix) === 0) { mine.set(key, entry); next.delete(key); }
      });
      incoming.forEach((entry, key) => {
        const before = mine.get(key);
        if (before && (before.dirty || before.pending > 0 || before.seq > allowSeq)) { next.set(key, before); return; }
        const merged = Object.assign({}, entry, { seq: before ? before.seq : 0 });
        next.set(key, merged);
      });
      mine.forEach((entry, key) => {
        if (next.has(key)) return;
        if (entry.dirty || entry.pending > 0 || entry.seq > allowSeq) next.set(key, entry);
      });
      return next;
    }

    /** 一次草稿写入有结果：在飞计数减一；成功以回执的 `时` 为准，失败保持 dirty 等退避重试。 */
    function settleDraft(prev, job, saved) {
      const entry = prev.get(job.stateKey);
      if (!entry) return prev;
      const next = new Map(prev);
      const text = entry.text;
      const at = saved && typeof saved['时'] === 'string' && saved['时'] !== '' ? saved['时'] : entry.at;
      const settled = Object.assign({}, entry, {
        at,
        pending: Math.max(0, (entry.pending || 0) - 1),
        dirty: saved ? text !== job.draftText : true,
      });
      settled.retry = saved ? 0 : (entry.retry || 0) + 1;
      next.set(job.stateKey, settled);
      return next;
    }

    /**
     * 栅栏：把一份**盘上读来的**作答（incoming）并进本地（local），只动这个节点的键。
     *
     * 两行判据，就是「旧响应不许覆盖新作答」的全部：
     *   · 本地那条的 `seq > allowSeq` —— 它比这次读数**新**（读数开始之后才答的）；
     *   · 本地那条的 `pending > 0` —— 它还有没落的写入，盘上那份含不含它还两说。
     * 命中任一条就原样留着；否则以盘上那份为准（文件是真相）。盘上确实没有、本地也不是新的
     * （别人把作答文件重写了）就按盘上的算——那是真的没了，不是被旧响应盖掉的。
     *
     * `allowSeq` = 这次读数**开始**时的动作序号。写回执传它自己的 seq：回执本身就是对那次写入
     * 的回答，所以允许覆盖它自己那一条。
     */
    function mergeNodeAttempts(local, nodeId, incoming, allowSeq) {
      const prefix = nodeId + '|';
      const next = new Map(local);
      const mine = new Map();
      next.forEach((entry, key) => {
        if (key.indexOf(prefix) === 0) { mine.set(key, entry); next.delete(key); }
      });
      incoming.forEach((entry, key) => {
        const before = mine.get(key);
        if (before && (before.seq > allowSeq || before.pending > 0)) { next.set(key, before); return; }
        const merged = Object.assign({}, entry, { seq: before ? before.seq : 0 });
        // 冲突/失败那句提示要穿得过一次合并活下来：学生得一直看到它，直到他再动一次这道题
        if (before && before.note) merged.note = before.note;
        next.set(key, merged);
      });
      mine.forEach((entry, key) => {
        if (next.has(key)) return;
        if (entry.seq > allowSeq || entry.pending > 0) next.set(key, entry);
      });
      return next;
    }

    /**
     * 一次写入有结果了（写成了 / 被拒了 / 网络断了都算）：把这一条的在飞计数减一，
     * 并决定留不留那句提示。**三条出路都要走到这里**——否则 pending 永远减不掉，
     * 那一条从此再也接受不了任何读数（栅栏会把它永久钉住）。
     */
    function settleAttempt(prev, job, note) {
      const entry = prev.get(job.stateKey);
      if (!entry) return prev;
      const settled = Object.assign({}, entry, { pending: Math.max(0, (entry.pending || 0) - 1) });
      if (note) settled.note = note; else delete settled.note;
      const next = new Map(prev);
      next.set(job.stateKey, settled);
      return next;
    }

    /** 界面里的一次作答 → 一次写队列任务（纯函数：套件直接断言它，不靠读代码猜形状）。 */
    function attemptJob({ subject, node, stateKey, patch, seq, expectedVersion, draft }) {
      // 草稿与作答走**同一个队列**，但请求体只带其中一支：混在一起 Host 就没法判定
      // 「这算不算一次作答」——草稿不能 push 历史、不能动上次结果。
      const data = draft
        ? { 草稿: { 文本: draft.text, 时: draft.at } }
        : { 选: patch.chosen, 对: patch.correct, 自评: patch.self, 错因: patch.reason };
      if (!draft) {
        // 主观题的文本快照：预测验证写 `预测`（题库本来就把这个字段定义成学生写的），
        // 开放题 / 交付物写 `作答`。没文本就不加键，旧套件的 deepEqual 不用改。
        if (typeof patch.text === 'string' && patch.text !== '') data.作答 = patch.text;
        if (typeof patch.prediction === 'string' && patch.prediction !== '') data.预测 = patch.prediction;
      }
      return {
        kind: draft ? 'draft' : 'attempt',
        lineKey: subject + '/' + node,
        subject,
        node,
        stateKey,
        questionId: attemptQuestionId(stateKey),
        // 界面的词（chosen / correct / self / reason）→ 作答数据的字段（选 / 对 / 自评 / 错因）
        patch: data,
        seq,
        expectedVersion: expectedVersion || '',
        // 草稿重试时拿它判断「期间学生又改了没有」：文本一样才允许按成功收尾
        draftText: draft ? draft.text : undefined,
        // 幂等键：一次点击一个。重试沿用同一个——Host 那侧的重放逻辑据此不写第二遍。
        operationId: 'op-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10),
      };
    }

    /** 写不进去时给学生看的话：**原样**带 Host 的判词，别只丢一个状态码。 */
    function refusalNote(body, retrying) {
      const said = routeMessage(body) || '写不进去';
      if (body && routeCode(body) === 'version-conflict') {
        return retrying
          ? { bad: false, text: '别处刚改过这份作答数据，已按最新版本重记了一次。' }
          : { bad: true, text: '别处刚改过这份作答数据，这次没写进去（已重读最新内容）。再点一次即可。' };
      }
      if (body && routeCode(body) === 'operation-id-conflict') {
        return { bad: true, text: '这次提交的编号与上次不同：没写进去，重新点一次即可。' };
      }
      return { bad: true, text: '没写进作答数据：' + said };
    }

    /**
     * 真正发出去的那一次 POST。返回 `{ status, body }`（**不抛**：网络断了也要变成一句给学生的话，
     * 而不是一个没人接的 promise）。
     */
    function sendAttempt(payload) {
      return fetch(ATTEMPTS_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).then(async (response) => ({
        status: response.status,
        body: await response.json().catch(() => null),
      })).catch((error) => ({ status: 0, body: { ok: false, error: { code: 'network', message: String((error && error.message) || error) } } }));
    }

    /**
     * 写队列。见本节开头第 1 条；三个回调把结果交回界面：
     *   `onApplied(job, body, note)`     写成了：回执里那份就是盘上的真相
     *   `onRefused(job, body, retrying)` 被拒（含网络断了）：Host 的判词原样交给学生
     */
    function createAttemptWriter(hooks) {
      const lines = new Map();

      function lineOf(key) {
        let found = lines.get(key);
        if (!found) {
          // seen = 这条队列见过的全部版本号（payload 与每次回执）。它不是缓存，是**栅栏的判据**：
          // 版本号是内容哈希，没有大小之分，所以「哪份更新」只能靠「我走没走过它」来判。
          found = { key, jobs: [], flying: false, version: '', seen: new Set() };
          lines.set(key, found);
        }
        return found;
      }

      function pump(line) {
        if (line.flying) return;
        const job = line.jobs.shift();
        if (!job) return;
        line.flying = true;
        deliver(line, job, line.version || job.expectedVersion, 0, null);
      }

      /**
       * 发一笔并处理四种结局。`keptNote` 是这次尝试一路上攒下的提示（比如「刚才撞了一次版本」）：
       * 它要跟着成功一起交回界面——不然学生只会看到提示闪一下就没了，等于没说。
       *
       * 四种结局都有人接：写成了、被 409 拒（可重来一次）、被其它错误拒、网络断了
       * （sendAttempt 已经把异常收成 `{status: 0, message}`，所以这里只有一条出路）。
       */
      function deliver(line, job, expectedVersion, attempt, keptNote) {
        hooks.send({
          subject: job.subject,
          node: job.node,
          questions: { [job.questionId]: job.patch },
          operationId: job.operationId,
          expectedVersion,
        }).then((result) => {
          const body = result.body || {};
          // 拒绝也会带回当前版本号（那就是「拒绝并重读」的重读结果），照样采纳
          if (typeof body.version === 'string' && body.version) {
            line.version = body.version;
            line.seen.add(body.version);
          }
          if (result.status === 200 && body.ok) {
            line.flying = false;
            hooks.onApplied(job, body, keptNote);
            pump(line);
            return;
          }
          if (result.status === 409 && routeCode(body) === 'version-conflict' && attempt < WRITE_RETRY_MAX) {
            // 别的写入者刚改过：Host 拒了这次写入（**盘上没变**），并把当前内容与版本号一起带回来。
            // 这就是「拒绝并重读」——拿回执里那份重读，按新版本重来一次；同时如实告诉学生。
            const note = refusalNote(body, true);
            hooks.onRefused(job, body, true);
            deliver(line, job, body.version, attempt + 1, note);
            return;
          }
          line.flying = false;
          hooks.onRefused(job, body, false);
          pump(line);
        });
      }

      return {
        /**
         * 采纳 payload 重读到的版本号。三条不采纳的理由：
         *   · 还有在飞的写入 —— 那一笔的栅栏由回执负责，别插队；
         *   · 空版本号 —— 读不到就是读不到，别把栅栏拆了；
         *   · **这个版本号我们早就走过**（`seen` 里有、又不是当前那个）—— 它是一份过期读数。
         *     最后这条挡的是「答完 → 去别的节点转一圈 → 回来」：payload 还是页面加载时那份旧的，
         *     捡回来就会让下一次作答白撞一次 409。
         */
        acceptVersion(key, version) {
          const line = lineOf(key);
          if (line.flying || line.jobs.length) return;
          if (typeof version !== 'string' || !version) return;
          if (version !== line.version && line.seen.has(version)) return;
          line.version = version;
          line.seen.add(version);
        },
        push(job) {
          const line = lineOf(job.lineKey);
          // 这一笔要带的版本号也记进 seen：它是我们「走过」的版本，回执会带我们往前走
          if (job.expectedVersion) line.seen.add(job.expectedVersion);
          line.jobs.push(job);
          pump(line);
        },
        /** 这个「科目/节点」还有几笔没落（界面不必知道，留给套件与排障用）。 */
        pending(key) {
          const line = lines.get(key);
          return line ? line.jobs.length + (line.flying ? 1 : 0) : 0;
        },
      };
    }

    /* ═══════════════════════════════════════════════════════════════════════
       #75：动效四档 + 首次引导定位几何（+ 给测试的纯函数外露）

       两件事都要求「可单测」，所以写成不碰 DOM 的纯函数，集中放在这里，别散落：
         · 动效四档 auto / full / reduced / off（规格 §4.4，对齐 F7）；
           CSS 里 .smb-root[data-motion=…] 只改 --smb-motion 一个值，
           数值与下面的 MOTION_MS 一一对应，test_client_pure.mjs 会对着断言。
         · 首次引导的定位几何（规格 §4.4，对齐 F6）——纯数学、零依赖。
           UI 本票不做，只要几何函数与单测（ticket #75 的 What to build 就这些）。
       ═══════════════════════════════════════════════════════════════════════ */

    const MOTION_KEY = 'studymate.motion.v1';
    const MOTION_LEVELS = ['auto', 'full', 'reduced', 'off'];
    /** 与 CSS 里 .smb-root[data-motion=…] 的 --smb-motion 取值一一对应（改一处就得改两处）。 */
    const MOTION_MS = { full: 140, reduced: 70, off: 0 };

    /**
     * 动效档 → 实际毫秒数。`auto` 跟随系统：系统说「减少动效」就退到 reduced。
     * 为什么 auto 不是退到 off：off 会让「点题目标记滑出右栏」这类定位变化突然出现，
     * 反而更难跟；「减少动效」要的是少晃，不是没有反馈。
     */
    function motionFor(level, prefersReduced) {
      const picked = MOTION_LEVELS.includes(level) ? level : 'auto';
      const effective = picked === 'auto' ? (prefersReduced ? 'reduced' : 'full') : picked;
      return { level: picked, effective, ms: MOTION_MS[effective] };
    }

    function readMotion() {
      try {
        const raw = window.localStorage.getItem(MOTION_KEY);
        return MOTION_LEVELS.includes(raw) ? raw : 'auto';
      } catch (error) { return 'auto'; }   // 无痕模式读不到就用 auto，不影响本次会话
    }

    /** 动效档住在浏览器本地偏好里，与栏宽同级（规格 §4.4「与主题、动效档同属浏览器本地偏好」）。 */
    function useMotion() {
      const [level, setLevel] = useState(readMotion);
      const pick = useCallback((next) => {
        const value = MOTION_LEVELS.includes(next) ? next : 'auto';
        setLevel(value);
        try { window.localStorage.setItem(MOTION_KEY, value); } catch (error) { /* 存不下就算了 */ }
      }, []);
      return [level, pick];
    }

    const MOTION_LABELS = { auto: 'motion_auto', full: 'motion_full', reduced: 'motion_reduced', off: 'motion_off' };

    /** 顶栏右端的动效档选择器。用原生 select：键盘、读屏、窄屏都自带。 */
    function MotionPicker({ level, onPick }) {
      return h('label', { className: 'smb-motionpick', title: rt('motion_hint') },
        h('span', { className: 'smb-vh' }, rt('motion')),
        h('select', {
          className: 'smb-select', value: level,
          onChange: (event) => onPick(event.target.value),
        }, MOTION_LEVELS.map((one) => h('option', { key: one, value: one }, rt(MOTION_LABELS[one])))));
    }

    /* 字号四档（规格 §4.4：与主题、动效档同属浏览器本地偏好）。与动效同一套做法——
       档位只换一组 CSS 自定义属性，别处不许再各写一份字号。 */
    const FONT_KEY = 'studymate.font.v1';
    const FONT_LEVELS = ['standard', 'medium', 'large', 'xlarge'];
    /** 四档的正文像素；其余五档由 fontTokens() 按 token 块里的比例取整得出。 */
    const FONT_BODY = { standard: 13, medium: 15, large: 17, xlarge: 20 };
    /** token 块（CSS 里 `.smb-root` 第一段）的六个字号——`standard` 档就是它，不是另抄一份。 */
    const FONT_BASE = {
      '--smb-fs-body': 13, '--smb-fs-lead': 15, '--smb-fs-h2': 17,
      '--smb-fs-hero': 18, '--smb-fs-h1': 25, '--smb-fs-code': 12,
    };

    /**
     * 档位 → 六个字号。整梯等比放大再取整：档与档之间的相对关系不变，
     * 也就不会出现「正文顶掉 lead」那种同屏两种正文大小。
     * 与 CSS 里 `.smb-root[data-font=…]` 一一对应（test_client_pure.mjs 逐条断言）。
     */
    function fontTokens(level) {
      const body = FONT_BODY[FONT_LEVELS.includes(level) ? level : 'standard'];
      const out = {};
      for (const name of Object.keys(FONT_BASE)) {
        out[name] = Math.round(FONT_BASE[name] * body / FONT_BASE['--smb-fs-body']) + 'px';
      }
      return out;
    }

    function readFont() {
      try {
        const raw = window.localStorage.getItem(FONT_KEY);
        return FONT_LEVELS.includes(raw) ? raw : 'standard';
      } catch (error) { return 'standard'; }   // 无痕模式读不到就用标准档，不影响本次会话
    }

    /** 字号档同属浏览器本地偏好，与栏宽、动效档同级（规格 §4.4）。 */
    function useFont() {
      const [level, setLevel] = useState(readFont);
      const pick = useCallback((next) => {
        const value = FONT_LEVELS.includes(next) ? next : 'standard';
        setLevel(value);
        try { window.localStorage.setItem(FONT_KEY, value); } catch (error) { /* 存不下就算了 */ }
      }, []);
      return [level, pick];
    }

    const FONT_LABELS = {
      standard: 'font_standard', medium: 'font_medium', large: 'font_large', xlarge: 'font_xlarge',
    };

    /** 顶栏右端的字号档选择器，紧挨动效档。同样是原生 select。 */
    function FontPicker({ level, onPick }) {
      return h('label', { className: 'smb-fontpick', title: rt('font_hint') },
        h('span', { className: 'smb-vh' }, rt('font')),
        h('select', {
          className: 'smb-select', value: level,
          onChange: (event) => onPick(event.target.value),
        }, FONT_LEVELS.map((one) => h('option', { key: one, value: one }, rt(FONT_LABELS[one])))));
    }

    /**
     * 首次引导的定位几何（目标态规格 §4.4，对齐 F6）：纯数学、零依赖、可单测。
     *
     * 规则按优先级：
     *   1. **优先方位**：气泡放在 preferred 那一侧（默认 bottom），只要放得下；
     *   2. **按剩余空间换边**：优先方位放不下 → 试对侧 → 再试剩下两侧；
     *   3. **窄容器停靠底部**：四侧都放不下、但容器里塞得下气泡 → 贴容器底边；
     *   4. **目标占满时退到内角**：连塞都塞不下（容器比气泡还窄/矮，或目标铺满）→
     *      退到离目标中心最远的那个内角。
     * 任何一条分支的位置都夹在 bounds 的 margin 里——**在窄侧边栏里不越界**。
     *
     * @param {object} input
     * @param {{left:number,top:number,width:number,height:number}} input.target 要高亮的目标
     * @param {{left:number,top:number,width:number,height:number}} input.bounds 可用范围（视口 / 侧栏）
     * @param {{width:number,height:number}} input.size                          气泡尺寸
     * @param {'top'|'bottom'|'left'|'right'} [input.preferred='bottom']         优先方位
     * @param {number} [input.gap=8]      气泡与目标的间距
     * @param {number} [input.margin=8]   气泡与容器边缘的最小留白
     * @returns {{side:string,left:number,top:number,width:number,height:number}} side ∈ 四方位 + docked/corner
     */
    function coachPlacement({ target, bounds, size, preferred = 'bottom', gap = 8, margin = 8 } = {}) {
      const sides = ['top', 'bottom', 'left', 'right'];
      const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };
      const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));

      const inner = {
        left: bounds.left + margin,
        top: bounds.top + margin,
        right: bounds.left + bounds.width - margin,
        bottom: bounds.top + bounds.height - margin,
      };
      const room = { width: Math.max(0, inner.right - inner.left), height: Math.max(0, inner.bottom - inner.top) };
      // 「放得下」按**期望**尺寸算：气泡比容器还大时，四侧与停靠都不成立，落到第 4 条退内角
      const wanted = { width: size.width, height: size.height };
      const roomy = wanted.width <= room.width && wanted.height <= room.height;

      const box = {
        left: target.left, top: target.top,
        right: target.left + target.width, bottom: target.top + target.height,
        cx: target.left + target.width / 2, cy: target.top + target.height / 2,
      };

      // 放得下 = 气泡完整落进容器（不是「目标旁边还剩多少」——容器本身也得够）
      const fits = (side) => {
        if (!roomy) return false;
        if (side === 'top' || side === 'bottom') return room.height >= wanted.height + gap;
        return room.width >= wanted.width + gap;
      };
      const order = [preferred, opposite[preferred], ...sides].filter((side, i, all) =>
        sides.includes(side) && all.indexOf(side) === i);

      for (const side of order) {
        if (!fits(side)) continue;
        if (side === 'bottom' || side === 'top') {
          const left = clamp(box.cx - wanted.width / 2, inner.left, inner.right - wanted.width);
          const top = side === 'bottom' ? box.bottom + gap : box.top - gap - wanted.height;
          if (top < inner.top || top + wanted.height > inner.bottom) continue;
          return { side, left, top, width: wanted.width, height: wanted.height };
        }
        const top = clamp(box.cy - wanted.height / 2, inner.top, inner.bottom - wanted.height);
        const left = side === 'right' ? box.right + gap : box.left - gap - wanted.width;
        if (left < inner.left || left + wanted.width > inner.right) continue;
        return { side, left, top, width: wanted.width, height: wanted.height };
      }

      // 3. 停靠底部：四侧都放不下，但容器里塞得下 → 贴底边，横向仍尽量对准目标
      if (roomy) {
        return {
          side: 'docked', width: wanted.width, height: wanted.height,
          left: clamp(box.cx - wanted.width / 2, inner.left, inner.right - wanted.width),
          top: inner.bottom - wanted.height,
        };
      }

      // 4. 退到内角：容器比气泡还小 → 挑离目标中心最远的内角（右下 / 左下 / 右上 / 左上）。
      // 容器不够放时至少贴住左/上内边——气泡从左上开始读，切尾巴好过切开头。
      const width = Math.min(wanted.width, room.width);
      const height = Math.min(wanted.height, room.height);
      const far = { x: box.cx < inner.left + room.width / 2 ? 'right' : 'left', y: box.cy < inner.top + room.height / 2 ? 'bottom' : 'top' };
      return {
        side: 'corner', width, height,
        left: far.x === 'right' ? Math.max(inner.left, inner.right - width) : inner.left,
        top: far.y === 'bottom' ? Math.max(inner.top, inner.bottom - height) : inner.top,
      };
    }

    /* 纯函数外露：**只给测试用**。这个文件零构建、没有 export，工厂里的纯函数外面拿不到，
       而规格要求「首次引导的定位几何可单测」「动效四档可切」。所以显式留一个开关：
       window.__STUDYMATE_TEST__ 为真时把这两个纯函数挂到 window.__STUDYMATE_PURE__ 上。
       真 DSH 里没人设这个开关，等于不挂（scripts/tests/test_client_pure.mjs 会设）。 */
    if (typeof window !== 'undefined' && window.__STUDYMATE_TEST__) {
      window.__STUDYMATE_PURE__ = {
        coachPlacement, motionFor, MOTION_LEVELS, MOTION_MS,
        // #89 字号四档：档位 → 六个字号，套件拿它逐条对 CSS 里的 data-font 块
        fontTokens, FONT_LEVELS, FONT_BODY,
        // #88 三栏几何：分配与「装不下就降级」是代数，不是像素——套件在 Node 里按
        // ADR-0011 手算的例子与几条不变量钉它（scripts/tests/test_client_panes.mjs）
        planPanes, drawerWidth, clampPane, clampDrawer, PANE_LIMITS, MIN_CENTER, DRAWER_SLIT,
        // 把手落点：只加自己那一侧的窄轨。`rails` 是两条的和，喂 planPanes/clamp*；
        // 两者混用就是把手偏一条窄轨的那个 bug，这条读数把「按侧」钉住。
        handleAt,
      };
    }

    /* ── 左栏入口图标 ─────────────────────────────────────────────────────── */

    function StudyMateIcon({ size }) {
      const s = size || 18;
      return h('svg', { width: s, height: s, viewBox: '0 0 18 18', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M9 3.2 15.2 6 9 8.8 2.8 6 9 3.2Z', stroke: 'currentColor', strokeWidth: 1.3,
          strokeLinejoin: 'round', fill: 'none',
        }),
        h('path', { d: 'M4.6 7.6v3.6c0 .9 2 1.7 4.4 1.7s4.4-.8 4.4-1.7V7.6', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', fill: 'none' }));
    }

    /* ═══════════════════════════════════════════════════════════════════════
       注册
       ═══════════════════════════════════════════════════════════════════════ */

    /* 插件页（配置 + 状态）的样式单独一份：宿主只按 data-plugin 认领，注入是全局的，
       `.smd-` 前缀就是边界。与阅读端 CSS 分开还有一个实际原因：阅读端那两份门
       （字号阶梯、文本 token × 表面 AA）扫的是 `const CSS = …` 这一串，插件页不属于
       阅读端的排版体系，硬塞进去会让那两门把自己的判据套到宿主详情页上。

       规则语言整份对齐实例里已安装的 dsh-ops 0.5.0（`src/client/styles.ts`）：
         · 卡片 `.smd-card`：border .5 l2 / radius-lg / padding 14 / gap 10；
         · 卡片头：标题 13/600 secondary + hint 12/1.5 tertiary；有开关的组开关在右；
         · 卡片体 `.smd-card-body`：interactive-bg-hover 下沉面板 / padding 12 / radius-md；
         · 保存/重置在卡片之后，主按钮 13px、重置是 12px 文本动作；
         · 状态卡：标题 13/600 primary + 回读时间 12 tertiary + 右侧 28px 按钮；
           卡体 lead 13 + facts（max-content 标签列 / baseline / 14px 列距 / 13px）+ note 12；
         · 页面节奏交给宿主的 32px，不在这里写 section 外边距。 */
    const PAGE_CSS = `
.smd-settings { display:flex; flex-direction:column; gap:12px; min-width:0; color:var(--dsw-alias-label-primary); font:inherit; }
.smd-settings p { margin:0; line-height:1.55; overflow-wrap:anywhere; }
.smd-group { display:flex; flex-direction:column; min-width:0; }
.smd-card { border:.5px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg); padding:14px; gap:10px; }
.smd-card .smd-group-head { align-items:flex-start; }
.smd-group-head { display:flex; align-items:flex-start; gap:16px; min-width:0; }
.smd-group-head .smd-field-text { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:2px; }
.smd-group-title { margin:0 0 4px; font-size:13px; font-weight:600; line-height:20px; color:var(--dsw-alias-label-secondary); }
.smd-card .smd-group-title { margin:0; }
.smd-card-body { display:flex; flex-direction:column; min-width:0; padding:12px; border-radius:var(--dsw-radius-md); background:var(--dsw-alias-interactive-bg-hover); }
.smd-card-body > .smd-field { padding:10px 0; }
.smd-card-body > .smd-field:first-child { padding-top:0; }
.smd-card-body > .smd-field:last-child { padding-bottom:0; }
.smd-card-body .smd-field + .smd-field { border-top:.5px solid var(--dsw-alias-border-l2); }
.smd-field { display:flex; flex-direction:column; gap:6px; padding:12px 0; min-width:0; }
.smd-field-label { font-size:13px; font-weight:500; line-height:1.5; color:var(--dsw-alias-label-primary); }
.smd-field-hint { margin:0; font-size:12px; line-height:1.5; color:var(--dsw-alias-label-tertiary); }
.smd-field-error { margin:0; font-size:12px; line-height:18px; color:var(--dsw-alias-state-error-primary); }
.smd-field-text { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:4px; }
.smd-inline { display:flex; flex-wrap:wrap; align-items:center; gap:10px; min-width:0; }
.smd-input { box-sizing:border-box; flex:1 1 auto; min-width:0; height:34px; padding:0 12px; border:.5px solid var(--dsw-alias-border-l4); border-radius:var(--dsw-radius-md); background:var(--dsw-alias-bg-layer-3); color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; line-height:1.5; }
.smd-input:focus-visible { outline:none; border-color:var(--dsw-alias-state-business-primary); }
.smd-input:disabled { color:var(--dsw-alias-label-tertiary); cursor:default; }
.smd-input[aria-invalid=true] { border-color:var(--dsw-alias-state-error-primary); }
.smd-small { box-sizing:border-box; flex:none; height:28px; padding:0 10px; border:.5px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-sm); background:transparent; font:inherit; font-size:12px; line-height:18px; color:var(--dsw-alias-label-primary); cursor:pointer; }
.smd-small:disabled { opacity:.4; cursor:not-allowed; }
.smd-settings-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding-top:4px; }
.smd-primary { appearance:none; border:1px solid transparent; border-radius:var(--dsw-radius-md); padding:5px 14px; font:inherit; font-size:13px; line-height:1.5; cursor:pointer; background:var(--dsw-alias-label-primary); color:var(--dsw-alias-bg-layer-3); }
.smd-primary:disabled { opacity:.4; cursor:default; }
.smd-reset { border:none; background:none; padding:0; font:inherit; font-size:12px; line-height:1.5; color:var(--dsw-alias-label-secondary); cursor:pointer; }
.smd-reset:disabled { opacity:.4; cursor:default; }
.smd-note { margin:0; font-size:12px; line-height:1.6; color:var(--dsw-alias-label-tertiary); }
.smd-detail { display:flex; flex-direction:column; gap:12px; min-width:0; }
.smd-detail-head { display:flex; align-items:center; gap:10px; flex-wrap:wrap; min-width:0; }
.smd-detail-title { margin:0; flex:none; font-size:13px; font-weight:600; line-height:20px; color:var(--dsw-alias-label-primary); }
.smd-detail-metric { font-size:12px; line-height:18px; color:var(--dsw-alias-label-tertiary); }
.smd-detail-action { margin-left:auto; flex:none; }
.smd-status-card { display:flex; flex-direction:column; gap:10px; padding:14px; border:.5px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg); min-width:0; }
.smd-status-body { padding:12px; border-radius:var(--dsw-radius-md); background:var(--dsw-alias-interactive-bg-hover); min-width:0; }
.smd-status-lead { margin:0 0 12px; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:1.6; }
.smd-status-note { margin:12px 0 0; color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:1.6; }
.smd-facts { display:grid; gap:6px; margin:0; }
.smd-facts > div { display:grid; grid-template-columns:max-content minmax(0,1fr); align-items:baseline; column-gap:14px; }
.smd-facts dt { color:var(--dsw-alias-label-tertiary); font-size:13px; }
.smd-facts dd { margin:0; overflow-wrap:anywhere; font-size:13px; }
.smd-small:focus-visible, .smd-primary:focus-visible, .smd-reset:focus-visible, .smd-input:focus-visible { outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary)); outline-offset:1px; }
@media (max-width:440px) { .smd-facts > div { grid-template-columns:1fr; gap:2px; } }
`;

    injectStyles(CSS);
    injectStyles(PAGE_CSS, '@yunmiao/studymate/plugin-page.css');

    const PANEL_ID = 'studymate';
    const RIGHTBAR_NS = PAGE_NS + '/rightbar';
    const RIGHTBAR_BODY_SLOT = 'sidebar.right.pane.tab';

    function notesChatSlot(inRightbar) {
      if (notesBridge) return notesBridge.CHAT_SLOT + (inRightbar ? '.rightbar' : '');
    }

    function panelChildren(inRightbar) {
      const sessionSlot = { kind: 'single', scope: 'session' };
      // 声明至少一个 session 子槽，才能获得框架提供的 SessionProvider。
      // 同一个子槽键不能同时归两个宿主入口所有。
      const children = { ['studymate.ask.session' + (inRightbar ? '.rightbar' : '')]: sessionSlot };
      if (notesBridge) children[notesChatSlot(inRightbar)] = sessionSlot;
      return children;
    }

    /**
     * 面板根：外面再套一层渲染边界（#174 ②）。
     *
     * 这一层是「崩溃之后点学习也挂不回来」的解药：异常在本层被接住，宿主就看不到
     * `slot entry crashed`，slot 不会被摘掉——面板始终在，重进一次不用刷页。
     * 真 React 里边界只是 `props.children` 的一条透明路径，不多一层 DOM。
     */
    function StudyMateRoot(props) {
      useReaderLocale();
      return h(RenderBoundary, { proto: 'app', title: rt('render_error') }, h(StudyMateApp, props));
    }

    function StudyMateRightbar(props) {
      return h('div.smb-rightbar-host', null, h(StudyMateRoot, { ...props, inRightbar: true }));
    }

    function registerRightbar(ctx) {
      // 右栏是可选宿主能力，不把现有主面板或离线导出绑到这个服务上。
      if (typeof ctx.inject !== 'function') return;
      ctx.inject(['sidebarRightTabs', 'locale'], (scope) => {
        const tabs = hostService(scope, 'sidebarRightTabs');
        const locale = hostService(scope, 'locale');
        if (!tabs || !locale) return;
        const slots = hostService(scope, 'slots');
        scope.effect(() => locale.register(RIGHTBAR_NS, {
          zh: { title: '学习', description: '打开 Study-Mate 学习工作区' },
          en: { title: 'Study', description: 'Open the Study-Mate learning workspace' },
        }), 'StudyMate: right sidebar copy');
        const t = locale.bind(RIGHTBAR_NS);
        const title = () => t('title');
        scope.effect(() => slots.inject(RIGHTBAR_BODY_SLOT, () => slots.register({
          name: RIGHTBAR_BODY_SLOT, key: PAGE_NS, children: panelChildren(true),
        }, StudyMateRightbar)), 'StudyMate: right sidebar body');
        scope.effect(() => tabs.register({
          id: PAGE_NS, kind: PANEL_ID, title,
          guide: [{ id: 'open', order: 40, title, description: () => t('description'), icon: StudyMateIcon }],
        }), 'StudyMate: right sidebar entry');
      });
    }

    /**
     * 只给 Node 侧套件看的内部件钩子（`scripts/tests/fixtures/client_harness.mjs`）。
     *
     * 为什么要有它：这个文件零构建、原样发货，**不能**加 `export`——宿主按
     * `exports["./client"]` 把它当浏览器插件加载，加了 `export` 就变成 ESM，
     * `window.__ModuleLoader__.load(...)` 那一步的机制直接断掉、工厂永远不执行。
     * 于是「索引构建」这种纯逻辑就只能靠这份钩子出闭包：套件先往 `globalThis` 的
     * `__studymate_client_internals` 放一个**回调**，本文件再加载，工厂执行到这儿时
     * 把内部件交给它。用回调而不是直接赋一个值：钩子活着的时间越短越好，且套件能在
     * 拿走之后立刻把它删干净。
     *
     * 浏览器里没人设这个全局 → 下面这一步是空操作，发货形态与行为一字不变。
     * 往这里加东西的唯一理由：有个套件要断言它、而它又在闭包里。
     */
    /* ═══════════════════════════════════════════════════════════════════════
       插件页：学习工作区（原生配置 + 只读状态）

       两个官方槽位：
         · `plugins.row.config` —— 原生 config 表单（key = `<包名>#<行 id>`）。
           workspace 走宿主 `Config.workspace`（volatile），保存 / 冲突 / revision 全由
           `ConfigPageForm` 管；目录选择调官方 `uiWorkspace.pickDirectory()`，不自绘浏览框。
         · `plugins.detail.section` —— 状态卡。`plugins.detail.section` 在 bundle 页与每一行的配置页
           都会渲染，所以按参考插件（dsh-ops）的 `hasStatus` 口径：本包的 bundle 与**本行**都画，
           停用的 bundle/行不画；数据来自 `GET /api/studymate/status`，只回事实与计数；

       细节：`plugins.detail.section` 会挂在**每个**插件页上，所以先判 subject 形态再摸 pkg
       （`item` 没有 pkg）；两个组件都只在 locale 服务就绪后注册（老宿主没有插件页就没有它）。
       文案不写中文字面量：`t(key)` 的键在下面的 DICT_ZH / DICT_EN 里成对出现。
       ═══════════════════════════════════════════════════════════════════════ */

    const pageHost = { ctx: null, t: null };

    const DICT_ZH = {
      section_title: '学习工作区',
      refresh: '刷新',
      refreshing: '刷新中…',
      loading: '读取中…',
      updated_at: '已更新 {at}',
      refresh_failed: '读不到工作区状态：{reason}',
      status_read_failed: '读不到工作区状态',
      status_lead_unregistered: '学习模式没装上',
      status_registration_failed: '预设没注册上：{reason}',
      fact_workspace: '工作区',
      workspace_unset: '还没配置',
      status_lead_ready: '工作区可用：{n} 门科目',
      status_lead_empty: '工作区已配置，但还没有科目',
      status_lead_unconfigured: '还没配置学习工作区',
      subject_more: '还有 {n} 门',
      progress_line: '已学完 {done} / 共 {total} 节',
      unreadable_line: '有 {n} 门科目读不了（{first} 等）',
      hint_config: '在工作区这一行的「配置」里更换目录。',
      config_title: '学习工作区',
      config_desc: '选择科目数据所在的目录；留空则继续使用安装器写入的配置。',
      config_summary: '学习工作区',
      field_workspace: '目录',
      config_placeholder: '/绝对路径/到/学习工作区',
      choose: '选择…',
      choosing: '打开中…',
      picker_unavailable: '这个宿主没有可用的目录选择器，请直接填写路径',
      picker_failed: '没选到目录：{reason}',
      save: '保存',
      saving: '保存中…',
      save_rejected: '宿主拒绝了这次写入',
      save_failed: '保存不了：{reason}',
      reset: '恢复默认',
      saved: '已保存',
      current_value: '当前使用：{path}',
      current_default: '当前使用安装器写入的配置；在下面选一个目录即可覆盖。',
      form_unavailable: '当前宿主不提供配置表单。',
      writable_off: '当前配置只读。',
    };

    const DICT_EN = {
      section_title: 'Learning workspace',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      loading: 'Reading…',
      updated_at: 'Updated {at}',
      refresh_failed: 'Could not read the workspace status: {reason}',
      status_read_failed: 'Could not read the workspace status',
      status_lead_unregistered: 'Learning mode did not start',
      status_registration_failed: 'Presets were not registered: {reason}',
      fact_workspace: 'Workspace',
      workspace_unset: 'Not configured',
      status_lead_ready: 'Workspace ready: {n} subjects',
      status_lead_empty: 'Workspace configured; no subjects yet',
      status_lead_unconfigured: 'No learning workspace configured',
      subject_more: '{n} more',
      progress_line: '{done} of {total} lessons done',
      unreadable_line: '{n} subjects could not be read ({first} and others)',
      hint_config: 'Change the directory in this row’s Configure page.',
      config_title: 'Learning workspace',
      config_desc: 'Choose the directory that holds the subject data; leave it empty to keep the installer config.',
      config_summary: 'Learning workspace',
      field_workspace: 'Directory',
      config_placeholder: '/absolute/path/to/learning-workspace',
      choose: 'Choose…',
      choosing: 'Opening…',
      picker_unavailable: 'This host has no directory picker; type the path instead',
      picker_failed: 'No directory selected: {reason}',
      save: 'Save',
      saving: 'Saving…',
      save_rejected: 'The host refused the write',
      save_failed: 'Could not save: {reason}',
      reset: 'Reset',
      saved: 'Saved',
      current_value: 'Currently using: {path}',
      current_default: 'Currently using the installer config; choose a directory below to override it.',
      form_unavailable: 'This host does not provide a config form.',
      writable_off: 'The config is read-only.',
    };

    function pageT(props) {
      if (props && typeof props.t === 'function') return props.t;
      if (typeof pageHost.t === 'function') return pageHost.t;
      return (key) => key;
    }

    /** 一行：压平空白、按码位截断；只用于 title/回执这类展示位，不改数据。 */
    function pageText(value, max) {
      const text = String(value === null || value === undefined ? '' : value).replace(/\s+/gu, ' ').trim();
      return text.length > max ? text.slice(0, max - 1) + '…' : text;
    }

    function progressOf(subject, t) {
      const stats = subject && subject.stats && typeof subject.stats === 'object' && !Array.isArray(subject.stats)
        ? subject.stats : {};
      let total = 0;
      let done = 0;
      for (const [tier, count] of Object.entries(stats)) {
        if (typeof count !== 'number' || !Number.isFinite(count)) continue;
        total += count;
        if (tier === '已学完') done += count;
      }
      return t('progress_line', { done: String(done), total: String(total) });
    }

    /** 状态载荷 → 卡片要画的内容（纯函数，套件直接断言；不碰 DOM）。 */
    function statusView(data, t) {
      if (!data) return { state: 'loading', lead: '', facts: [], unreadable: null, unreadableTitle: '', note: '' };
      if (data.ok === false) {
        return { state: 'error', lead: t('status_read_failed'), facts: [], unreadable: null, unreadableTitle: '', note: '' };
      }
      // 预设没注册上（补丁解析不过、宿主接口缺失……，#317）：比「没有工作区」更靠前——工作区
      // 之所以是空的，往往就是启动这一下失败了；把插件入口 catch 到的原文摆出来，别让页面
      // 只说「还没配置」。旧载荷没有这个字段，按成功算。
      if (data.registration && data.registration.ok === false) {
        const reason = pageText(data.registration.error, 200);
        return {
          state: 'error',
          lead: t('status_lead_unregistered'),
          facts: [],
          unreadable: null,
          unreadableTitle: '',
          note: reason ? t('status_registration_failed', { reason }) : '',
        };
      }
      // 科目顺序：`updated_at` 字典序最大即最新（与 lib/library.ts 的 today 判据同源，
      // 那份注释说明为什么不是按时间先后解析——日期与时间戳混用）。最新的先列。
      const subjects = (Array.isArray(data.subjects) ? data.subjects : []).slice().sort((left, right) => {
        const a = String((left && left.updated_at) || '');
        const b = String((right && right.updated_at) || '');
        return a === b ? 0 : (a > b ? -1 : 1);
      });
      const lead = !data.configured ? t('status_lead_unconfigured')
        : !data.initialized ? t('status_lead_empty')
          : t('status_lead_ready', { n: String(subjects.length) });
      // 状态卡只留「工作区 + 每门科目」两类事实：来源/安装方式/监听/今天这些
      // 运维向字段在窄卡里各占一行，纯属占地方；lead 已经说了科目数。
      const facts = [
        { key: 'workspace', label: t('fact_workspace'), value: data.workspace || t('workspace_unset') },
      ];
      for (const subject of subjects.slice(0, 4)) {
        facts.push({
          key: 'subject:' + (subject.slug || subject.name),
          label: subject.name || subject.slug || '',
          value: progressOf(subject, t),
        });
      }
      const unreadableList = Array.isArray(data.unreadable) ? data.unreadable : [];
      const unreadable = unreadableList.length
        ? t('unreadable_line', { n: String(unreadableList.length), first: pageText(unreadableList[0].dir, 40) })
        : null;
      const more = subjects.length > 4 ? t('subject_more', { n: String(subjects.length - 4) }) : '';
      // 只有「还没配置 / 还没有科目」时才需要那句「去配置页选目录」；正常态不再占一行。
      const note = !data.configured || !data.initialized ? t('hint_config') : more;
      return {
        state: 'ready',
        lead,
        facts,
        unreadable,
        unreadableTitle: unreadableList.map(entry => `${entry.dir}: ${entry.error}`).join('\n'),
        note,
      };
    }

    /**
     * 状态卡的归属判据（与 dsh-ops 的 `hasStatus` 同构）：
     *   · 只认本包；
     *   · bundle 页与**本行**的配置页都画（配置在行页，状态卡跟着行页一起出现）；
     *   · 宿主把 bundle/行停用时，详情页不画状态卡（与参考插件一致）。
     * `item` 形态没有 pkg，先判 kind 再摸 pkg。
     */
    function WorkspaceSection(props) {
      const subject = props && props.subject;
      if (!subject || !subject.pkg || subject.pkg.name !== PAGE_NS) return null;
      if (subject.kind === 'bundle') {
        return subject.pkg.enabled === false ? null : h(WorkspaceSectionBody, props);
      }
      if (subject.kind === 'row') {
        if (!subject.row || subject.row.rowId !== PAGE_ROW_ID || subject.row.enabled === false) return null;
        return h(WorkspaceSectionBody, props);
      }
      return null;
    }

    function WorkspaceSectionBody(props) {
      const t = pageT(props);
      const [snap, setSnap] = useState({ phase: 'loading', data: null, error: null, at: '' });
      const load = () => {
        setSnap(previous => ({ ...previous, phase: previous.data ? 'refreshing' : 'loading', error: null }));
        fetch(STATUS_ENDPOINT, { headers: { accept: 'application/json' } })
          .then((response) => {
            if (!response.ok) throw new Error('HTTP ' + response.status);
            return response.json();
          })
          .then((data) => setSnap({ phase: 'ready', data, error: null, at: new Date().toLocaleTimeString() }))
          .catch((error) => setSnap(previous => ({
            phase: 'error', data: previous.data, at: previous.at, error: pageText(error && error.message || error, 80),
          })));
      };
      useEffect(() => { load(); }, []);
      const view = statusView(snap.data, t);
      const busy = snap.phase === 'loading' || snap.phase === 'refreshing';
      return h('section', { className: 'smd-detail', 'aria-label': t('section_title') },
        h('div', { className: 'smd-status-card' },
          h('div', { className: 'smd-detail-head' },
            h('h3', { className: 'smd-detail-title' }, t('section_title')),
            snap.phase === 'ready'
              ? h('span', { className: 'smd-detail-metric' }, t('updated_at', { at: snap.at }))
              : null,
            h('button', {
              type: 'button', className: 'smd-small smd-detail-action', disabled: busy, onClick: load,
            }, snap.phase === 'refreshing' ? t('refreshing') : t('refresh'))),
          snap.phase === 'error'
            ? h('p', { className: 'smd-field-error', role: 'status' }, t('refresh_failed', { reason: snap.error || '' }))
            : null,
          view.state === 'loading'
            ? h('p', { className: 'smd-note', role: 'status' }, t('loading'))
            : null,
          view.state === 'ready'
            ? h('div', { className: 'smd-status-body' },
              h('p', { className: 'smd-status-lead' }, view.lead),
              h('dl', { className: 'smd-facts' }, view.facts.map(fact => h('div', { key: fact.key },
                h('dt', null, fact.label), h('dd', { title: fact.value }, fact.value)))),
              view.unreadable
                ? h('p', { className: 'smd-field-error', title: view.unreadableTitle }, view.unreadable)
                : null,
              view.note ? h('p', { className: 'smd-status-note' }, view.note) : null)
            : null,
          view.state === 'error'
            ? h('div', { className: 'smd-status-body' },
              h('p', { className: 'smd-note', role: 'status' }, view.lead),
              view.note ? h('p', { className: 'smd-status-note' }, view.note) : null)
            : null));
    }

    /** 原生配置表单（宿主 settings 服务按行 id 给的那一份）。 */
    function configForm() {
      if (!pageHost.ctx) return null;
      const service = hostService(pageHost.ctx, 'configForms');
      if (!service || typeof service.get !== 'function') return null;
      try {
        const form = service.get(PAGE_ROW_ID);
        return form && typeof form.getSnapshot === 'function' ? form : null;
      } catch (error) {
        return null;
      }
    }

    function formSnapshot(form) {
      try {
        return form.getSnapshot();
      } catch (error) {
        return null;
      }
    }

    function uiWorkspaceService() {
      if (pageHost.uiWorkspace) return pageHost.uiWorkspace;
      return pageHost.ctx ? hostService(pageHost.ctx, 'uiWorkspace') : null;
    }

    /** DSH Desktop 的 preload 目录选择桥；普通 Web 上没有它。 */
    function systemDirectoryBridge() {
      try {
        const bridge = typeof globalThis === 'undefined' ? undefined : globalThis.__DSH_DIRECTORY_PICKER__;
        return bridge && typeof bridge.pick === 'function' ? bridge : null;
      } catch {
        return null;
      }
    }

    /** 有 Desktop 的系统选择器就开系统文件管理器；否则退回 ui-workspace 的宿主选择器。 */
    function canPickDirectory() {
      if (systemDirectoryBridge() !== null) return true;
      const service = uiWorkspaceService();
      return Boolean(service) && typeof service.pickDirectory === 'function';
    }

    async function pickDirectoryOnce() {
      const bridge = systemDirectoryBridge();
      if (bridge !== null) return bridge.pick();
      const service = uiWorkspaceService();
      if (service && typeof service.pickDirectory === 'function') return service.pickDirectory();
      throw new Error('no-directory-picker');
    }

    function WorkspaceConfigCard(props) {
      const t = pageT(props);
      if (props && props.view === 'summary') return h('span', null, t('config_summary'));
      // 优先用插件自己拿到的完整 ConfigForm（set/unset/subscribe）；页面 props 里那份是
      // `{state, mutate}` 的窄面，只够读——不能拿来 set。
      const form = configForm() || (props && props.form && typeof props.form.set === 'function' ? props.form : null);
      if (!form) return h('p', { className: 'smd-note', role: 'status' }, t('form_unavailable'));
      return h(WorkspaceConfigBody, { ...props, form, t });
    }

    function WorkspaceConfigBody(props) {
      const { form } = props;
      const t = pageT(props);
      const initial = formSnapshot(form) || { status: 'unavailable', value: undefined, writable: false };
      const [snap, setSnap] = useState(initial);
      const [draft, setDraft] = useState(
        initial.value && typeof initial.value.workspace === 'string' ? initial.value.workspace : '');
      const [note, setNote] = useState(null);
      const [busy, setBusy] = useState(false);
      const [picking, setPicking] = useState(false);
      useEffect(() => {
        const update = () => setSnap(formSnapshot(form) || { status: 'unavailable', value: undefined, writable: false });
        update();
        try {
          return form.subscribe(update);
        } catch (error) {
          return undefined;
        }
      }, []);
      const current = snap && snap.value && typeof snap.value.workspace === 'string' ? snap.value.workspace : '';
      const value = draft === null ? current : draft;
      const writable = !snap || snap.writable !== false;
      const canPick = canPickDirectory();
      const locked = busy || picking || !writable;

      async function choose() {
        if (busy || picking) return;
        if (!canPickDirectory()) {
          setNote({ kind: 'error', text: t('picker_unavailable') });
          return;
        }
        setPicking(true);
        setNote(null);
        try {
          const picked = await pickDirectoryOnce();
          if (typeof picked === 'string' && picked.trim()) setDraft(picked.trim());
        } catch (error) {
          const message = String(error && error.message || error);
          // 取消不是失败：Desktop 桥在用户点取消时可能抛一个带 cancel 的错；不弹红字。
          if (!/cancel|取消/iu.test(message)) {
            setNote({ kind: 'error', text: t('picker_failed', { reason: pageText(message, 80) }) });
          }
        } finally {
          setPicking(false);
        }
      }

      async function save() {
        if (busy || picking || !writable) return;
        const next = value.trim();
        setBusy(true);
        setNote(null);
        try {
          // 留空 = 继续用安装器写入的配置（`config_desc` 的承诺）：走 unset，
          // 别在 user 覆盖里留下一条空串——那会让「恢复默认」与「保存空值」变成两件事。
          const accepted = next ? await form.set('workspace', next) : await form.unset('workspace');
          if (accepted) {
            setDraft(null);
            setNote({ kind: 'ok', text: t('saved') });
          } else {
            setNote({ kind: 'error', text: t('save_failed', { reason: t('save_rejected') }) });
          }
        } catch (error) {
          setNote({ kind: 'error', text: t('save_failed', { reason: pageText(error && error.message || error, 80) }) });
        } finally {
          setBusy(false);
        }
      }

      async function reset() {
        if (busy || picking || !writable) return;
        setBusy(true);
        setNote(null);
        try {
          const accepted = await form.unset('workspace');
          setDraft(null);
          setNote({ kind: accepted ? 'ok' : 'error', text: accepted ? t('saved') : t('save_failed', { reason: t('save_rejected') }) });
        } catch (error) {
          setNote({ kind: 'error', text: t('save_failed', { reason: pageText(error && error.message || error, 80) }) });
        } finally {
          setBusy(false);
        }
      }

      return h('form', {
        className: 'smd-settings',
        onSubmit: (event) => { event.preventDefault(); void save(); },
      },
        h('section', { className: 'smd-group smd-card' },
          h('div', { className: 'smd-group-head' },
            h('div', { className: 'smd-field-text' },
              h('h4', { className: 'smd-group-title' }, t('config_title')),
              h('p', { className: 'smd-field-hint' }, t('config_desc')))),
          h('div', { className: 'smd-card-body' },
            h('div', { className: 'smd-field' },
              h('label', { className: 'smd-field-label', htmlFor: 'smd-workspace' }, t('field_workspace')),
              h('div', { className: 'smd-inline' },
                h('input', {
                  id: 'smd-workspace', className: 'smd-input', type: 'text', value,
                  placeholder: t('config_placeholder'), disabled: locked,
                  onChange: (event) => setDraft(event && event.target ? event.target.value : ''),
                }),
                h('button', {
                  type: 'button', className: 'smd-small', disabled: locked,
                  title: canPick ? t('choose') : t('picker_unavailable'),
                  onClick: choose,
                }, picking ? t('choosing') : t('choose'))),
              h('p', { className: 'smd-field-hint' }, current ? t('current_value', { path: current }) : t('current_default')),
              !writable ? h('p', { className: 'smd-field-hint' }, t('writable_off')) : null))),
        h('div', { className: 'smd-settings-actions' },
          h('button', {
            type: 'submit', className: 'smd-primary', disabled: locked,
          }, busy ? t('saving') : t('save')),
          h('button', {
            type: 'button', className: 'smd-reset', disabled: locked, onClick: reset,
          }, t('reset'))),
        note ? h('p', { className: note.kind === 'error' ? 'smd-field-error' : 'smd-note', role: 'status' }, note.text) : null);
    }

    /**
     * 注册插件页的两个槽位与 zh/en 字典。
     *
     * locale 服务按需两段式：没有它（或老宿主）就不注册这两个面，阅读端一个字节都不受影响。
     * 槽位注册带 `locale: PAGE_NS`，切语言时框架按 locale revision 重绘，文案跟着换。
     */
    function registerPluginPage(ctx) {
      const start = (lctx) => {
        const locale = (lctx && lctx.locale) || hostService(ctx, 'locale');
        if (!locale || typeof locale.register !== 'function' || typeof locale.bind !== 'function') return;
        pageHost.ctx = ctx;
        let disposeLocale;
        try {
          disposeLocale = locale.register(PAGE_NS, { zh: DICT_ZH, en: DICT_EN });
        } catch (error) {
          console.warn('[studymate] 插件页字典没注册上：' + String((error && error.message) || error));
          return;
        }
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => disposeLocale, 'studymate: 插件页字典');
        } catch (error) {
          // effect 挂不上也别把字典留在原地：dispose 一次，与上面同一种「这一个功能不可用」
          try { disposeLocale(); } catch (disposeError) { /* 忽略 */ }
          return;
        }
        pageHost.t = locale.bind(PAGE_NS);
        // ui-workspace 的服务是配置卡「选择…」的宿主目录选择器：两段式拿，拿不到也不算失败
        // （DSH Desktop 还有 preload 的系统文件管理器桥，见 pickDirectoryOnce）。
        if (typeof ctx.inject === 'function') {
          try {
            ctx.inject(['uiWorkspace'], (serviceCtx) => {
              pageHost.uiWorkspace = (serviceCtx && serviceCtx.uiWorkspace) || hostService(ctx, 'uiWorkspace') || null;
            });
          } catch {
            // 没有 uiWorkspace 的宿主：bridge 或手填路径
          }
        }
        try {
          ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({
            name: 'plugins.detail.section',
            id: PAGE_NS + '.workspace',
            order: 50,
            locale: PAGE_NS,
          }, WorkspaceSection));
          ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
            name: 'plugins.row.config',
            key: PAGE_ROW_KEY,
            locale: PAGE_NS,
          }, WorkspaceConfigCard));
        } catch (error) {
          console.warn('[studymate] 插件页槽位没注册上：' + String((error && error.message) || error));
        }
      };
      try {
        if (typeof ctx.inject === 'function') ctx.inject(['locale'], start);
        else start(ctx);
      } catch (error) {
        start(ctx);
      }
    }


    const TEST_HOOK = '__studymate_client_internals';
    if (typeof globalThis !== 'undefined' && globalThis[TEST_HOOK]) {
      globalThis[TEST_HOOK]({
        buildIndex, lessonFragments, blockFragments, stripMd, oneLine, parseLesson,
        // 标注锚点（③）：行号是「块从哪一行开始」的唯一出处，套件直接断普通块 / 嵌套块 / 围栏 /
        // 公式 / 表格 / 列表的绝对行号；内核那几个纯函数按 STUDY_ANNOTATE_KERNEL 标记切出来测，
        // 这里仍挂一份，方便浏览器之外的套件拿真解析结果喂它们。
        parseBlocks, makeDirective, Block,
        // CR-T4-001 / CR-T4-002：链接 scheme 白名单与 SVG 清洗判据（纯）；DOM 清洗路径在浏览器侧。
        safeHref, normalizeHref, svgTagAllowed, svgAttrAllowed, sanitizeSvgMarkup,
        INLINE, inlinePlainText, blockPlainText, blockHash, annotationRangeOf,
        flattenBlocks, resolveAnnotation, resolveRange, reassignRange,
        annotationQuoteFor, excerptOfRange, offsetInText, ANNOTATION_STATE_RANK,
        KIND_ORDER, KIND_LABEL, SearchPalette, hitWhere,
        // 插件页：状态投影、配置卡与两本字典（套件断言自过滤、空态、键集与换语言）
        PAGE_NS, PAGE_ROW_ID, PAGE_ROW_KEY, STATUS_ENDPOINT, DICT_ZH, DICT_EN, PAGE_CSS,
        WorkspaceSection, WorkspaceSectionBody, WorkspaceConfigCard, WorkspaceConfigBody,
        statusView, progressOf, pickDirectoryOnce,
        GlossaryBody, ReferenceFoldBody, RecordsBody, MisconceptionBody, Fold,
        // #222：读不出来的科目那张提示（主页与空态共用），套件直接断言它说得出是哪门、哪一行
        Unreadable, EmptyLibrary, HomePage, TopBar,
        READER_ZH, READER_EN,
        // 隐藏面的 inert 不交给 React（宿主 React 18 会丢未知识别属性）；套件直接喂假节点验两条路。
        setNativeInert,
        // 作答落盘的栅栏与写队列（#72）：套件直接断言这几件纯逻辑
        attemptClock, attemptStateKey, attemptQuestionId, attemptFromDisk,
        attemptsToLocal, attemptsFromPayload, attemptsFromReceipt,
        mergeNodeAttempts, settleAttempt, attemptJob, refusalNote, createAttemptWriter,
        // #213：主观题草稿（状态，不是作答事件）。套件断言「草稿不进历史/上次结果」的
        // 客户端半边：载荷解析、dirty 栅栏、草稿 job 的形状与回执结算。
        ANSWER_TEXT_MAX, DRAFT_SAVE_MS, capAnswerText, draftsFromPayload, mergeNodeDrafts,
        settleDraft, answerTimeLabel, newestAnswerStamp, answerQuoteFor,
        Question, QuestionList, QuizCard, SubjectiveBody, questionKind,
        // #174 ②：渲染边界本身与它的兜底卡片。套件断言「只坏一格」与「点重试不炸」
        RenderBoundary, boundaryNote,
        // #77：代跑事实块与「事实 → 界面」的那一份纯映射（套件据此断言界面只显示事实）
        LabRun, labFactsOf, LAB_ENDPOINT,
        // #79 / #105 / #107：问答面板本身与它请宿主半建会话的那条路由。面板不再自己调模型
        // ——旧路由与它那份上下文组装已随 #107 整体退役，客户端里连那个常量都不留。
        // 标题的拼法与识别、会话列表的认法都是纯的，套件直接断言它们。
        AskPanel, QA_SESSION_ENDPOINT,
        ASK_SESSION_PREFIX, ASK_SESSION_SEP, ASK_RETAIN_SOURCE,
        titleForAskSession, isAskSessionTitle, askSubjectLabel, askNodeLabel,
        askSessionRows, latestAskSessionId, askSessionLabel, hostServices,
        // #241：记忆表的两端。读写必须都不抛（无痕里 localStorage 会抛），套件直接断言它们
        // 与「记忆命中 → 不建」的那条挂载顺序。
        ASK_SESSIONS_KEY, readAskSessionMemory, writeAskSessionMemory,
        // #92：选区的捕获判据。「读到空不得清引用」这条不变式就住在 `captureQuote` 里（读不出
        // 合格的一段时返回上一份），套件拿假 DOM 把各种读空的方式逐个喂进去。`readQuote` /
        // `QUOTE_MIN` 仍是它的内部件（没有套件直接断言那两个数字与读法本身）；
        // Node 里没有真选区，真鼠标拖拽那一条在 browser/ask_quote_test.mjs。
        captureQuote, quoteSource, codeTermRanges, codeReferenceFor,
        // #106：引用 chip。`ref` 是字符串、没有反序列化入口，所以「原文 + 来源锚点」的编解码
        // 是一对纯函数；`serialize`/`clipboardText` 是它们的两个投影（提交那段文字的**唯一**出处）。
        // 注册形状（名字不与宿主的 reference / skill / command 撞）与「插进草稿 / 换掉 / 撤掉」
        // 那条调用序列也在这儿——套件用假门面（occurrences + draftRev CAS）逐条钉住。
        QUOTE_TRIGGER, QUOTE_SOURCE_NAME, QUOTE_REF_KIND, QUOTE_LABEL_MAX,
        encodeQuoteRef, decodeQuoteRef, quoteForModel, quoteForClipboard, shortQuote,
        referenceInsertFor, quoteReferenceSource, quoteSlots,
        inputFacadeFor, ourOccurrence, putQuoteInDraft, dropQuoteFromDraft,
        // 草稿的**两套投影**：`occurrences[].offset/length` 是剪贴板的，而 `insertReference` /
        // `insertText` 的 span 要 detect 的。下面这几个纯函数把剪贴板偏移折成 detect 偏移
        // （一颗 chip 恒占 1 个字）——套件据此断言「喂进去的是哪一套坐标」。
        QUOTE_CHIP_DETECT_LENGTH, detectLengthOf, detectOffsetOfClipboardOffset, chipDetectSpan, insertPointOf,
        // #74：数据获取与状态更新那一块——「未变即同引用」的合并函数，与订阅推送的那个 hook。
        // 断言同引用只能拿这两个（套件在 Node 里跑真的这一份，见 test_watch_client.mjs）。
        mergeLibraryData, useLibrary,
        // #91：公式那一块。MathSpan 在 Node 里渲不出排版结果（没有引擎、也不该有），
        // 套件要断言的是**降级态**与「题库字段真的走了同一个排版器」，所以给出组件与判据：
        MathSpan, mathNodes, mathParagraphs, mathSource, ensureMath, MATH_ENDPOINT,
        // #202：`::: related` 的 href 判据（纯）与它渲染出来的元素形状。判据表与「比不中就
        // 不给链接」都在 test_client_related.mjs 里钉；真浏览器里点一下那条在
        // browser/related_links_test.mjs。
        relatedTarget, relatedIsExternal, relatedItemNode, Block,
        // ③ 标注：载荷/回执形状、写队列、DOM 量法、界面组件。DOM 量法在 Node 里用假节点喂
        // （套件只断「口径对不上就拒绝」与偏移换算），真浏览器画高亮那一条在 browser/annotations_test.mjs。
        ANNOTATION_ENDPOINT, ANNOTATION_STATE_TEXT, ANNOTATION_MATH_SETTLED,
        emptyAnnotations, normalizeAnnotationItem, annotationsFromPayload, annotationsFromReceipt,
        annotationRefusalNote, createAnnotationWriter, sendAnnotations, newId, nowIso,
        blockDomText, readAnnotationSelection, measureAnnotationLayout, domRangeInBlock, pointOffsetInBlock,
        AnnotationPanel, AnnotationEditor, AnnotationPopover, useAnnotationLayout,
        // #270：学习端的笔记接线。判据（精确课程引用）是纯的；三块界面直接给组件，
        // 套件按「有没有 notesContext」两路断言，不依赖组合产物已经构建。
        courseRefOf, findCourse, courseRefText, CoursePreview, CourseRefMissing,
        EMPTY_LESSON, MissingLessonNotice, LessonNav, Inspector, LessonPage,
      });
    }

    /**
     * 从 `apply(ctx)` 上取一件宿主服务：`ctx.get(name)` 是规范姿势，`ctx[name]` 是兜底
     * （老宿主 / 桩）。取不到给 `null`——调用方按「这个宿主没有这一件」处理，不抛。
     */
    function hostService(ctx, name) {
      try {
        if (ctx && typeof ctx.get === 'function') {
          const got = ctx.get(name);
          if (got) return got;
        }
      } catch (error) { /* 服务不在或取值就抛：走兜底 */ }
      try { return (ctx && ctx[name]) || null; } catch (error) { return null; }
    }

    return {
      // 服务名（不是包名——包名那份在 package.json 的 dsh.client.inject 里）。
      // `sessions` 是面板 retain 那条答疑会话用的（#105）；`inputTriggers` 与 `conversation`
      // 是 #106 的引用 chip 要用的（来源注册 + 引用的插入走会话的输入门面）；
      // `uiWorkspace` 是 `conversation.content` 必填的 `onWorkspaceSelected` 的落点（#380）。
      inject: ['slots', 'sessions', 'inputTriggers', 'conversation', 'uiWorkspace'],
      apply(ctx) {
        // 宿主给的那几件只能在 apply 里拿（不是 props）：集中放进 hostServices，组件一律从那儿读。
        hostServices.sessions = hostService(ctx, 'sessions');
        hostServices.inputTriggers = hostService(ctx, 'inputTriggers');
        hostServices.conversation = hostService(ctx, 'conversation');
        hostServices.uiWorkspace = hostService(ctx, 'uiWorkspace');

        // 引用来源在**插件激活时**注册，用 `ctx.effect` 挂在插件 fiber 上（插件卸载 = 注销）。
        // 这一点是承重的：提交那一刻宿主按 name 找 owner 的 codec，找不到就抛
        // 「no serializer for reference source」并**拒绝整次发送、把草稿还给学生**。所以它
        // 绝不能跟面板的开关走（面板关掉、草稿里还留着 chip 的情况是常态）。
        // 注册不上（更老的宿主没有 inputTriggers）不算致命：面板照常能用，只是引用进不了草稿。
        const inputTriggers = hostServices.inputTriggers;
        if (inputTriggers && typeof inputTriggers.registerSource === 'function' && typeof ctx.effect === 'function') {
          try {
            ctx.effect(() => inputTriggers.registerSource(quoteReferenceSource()), 'studymate: @ 引用来源');
          } catch (error) {
            // 名字撞了、或这个宿主不吃这一套：别把整个阅读端拖死，留一句日志
            if (typeof console !== 'undefined' && console.error) {
              console.error('[studymate] 引用来源没注册上：' + String((error && error.message) || error));
            }
          }
        }

        // 保留左栏打开的全宽阅读端；右栏开始页通过宿主 tab registry 打开同一个阅读端。
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_ID, children: panelChildren(false),
        }, StudyMateRoot));
        // 侧栏那一行入口：点它由 sidebar 调 ctx.layout.selectPanel('studymate')
        ctx.slots.inject('sidebar.panellist', () => {
          let label;
          let dispose;
          const update = () => {
            const next = rt('learning');
            if (label === next) return;
            if (typeof dispose === 'function') dispose();
            label = next;
            dispose = ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 40, label }, StudyMateIcon);
          };
          update();
          const off = subscribeReaderLocale(update);
          return () => { off(); if (typeof dispose === 'function') dispose(); };
        });
        registerRightbar(ctx);
        registerReaderLocale(ctx);
        // 插件页（配置 + 状态）：locale 就绪才注册，缺了不影响阅读端。
        registerPluginPage(ctx);
      },
    };
  },
});
