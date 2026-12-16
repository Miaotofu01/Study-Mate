/* 右栏「问答」tab = 宿主的一条真会话（#105）+ 引用 chip（#106）：真浏览器 + 真 `lib/client.js`。
   ────────────────────────────────────────────────────────────────────────────────
   #92 那条套件原来守的是「选中正文 → 面板上那条引用 → 点输入框/打字/切 tab 之后还在」。
   #105 把面板从「一次一问一答的表单」改成**宿主的一条真会话**：面板不再有自己的输入框、不再
   自己发请求，正文交给宿主的 `conversation.content`（`variant:'embedded'`），会话由插件宿主半
   建、客户端只 retain。于是这一条套件改守新形态的几件事：

     · 打开问答就有一条会话：POST `/api/studymate/qa/session`（请求体带拼标题要的两个展示名，
       外加**课件指针**用的节点 id 与课件路径，见 #163），然后 `retain` 它——来源标签是
       `studymateAsk`（**不是** `mainView`），并且请求了 `conversation` facet（#380：DSH 从
       0.2.3 起按 facet 组装正文，少了它正文整块是空的）；
     · 面板嵌的是 `conversation.content`（连同 DSH 0.3 起必填的 `onWorkspaceSelected`），而且
       被 `SessionProvider` 包着、指着我们 retain 的那条；
     · 「新对话」建一条新的并换过去，上一条被 release；「上一段会话」只列答疑会话（标题前缀认）；
     · 切「题目」tab 再切回、以及**真刷新页面**之后，会话还在（不重复建）；
     · #324 内嵌布局与滚轮回归：开启真宿主弹性包裹桩（`__HOST_EMBED_LAYOUT`）时，会话区撑满右栏、
       内层拿到受限高度且鼠标滚轮驱动内层而非外层，「上一段会话」展开在长对话与矮视口下都不压扁、不裁掉输入框。

   外加 #106 那条链（引用 chip 是承重件：#92 只把选中的那段冻成一条数据，这里才让它跟着
   **下一条消息**走）：

     · 用真鼠标划正文，再点击「就这段问一句」 → 面板输入框上方出现一颗 chip（原文 + 来源小节），**而且它已经进了
       那条会话的草稿**——宿主没有提交钩子，草稿里没有它，消息就不会带上它；
     · 提交那一刻送出去的文字 = 我们注册的引用来源的 `codec.serialize(ref)`（探针照宿主那条
       调用走一遍：按 `occurrence.source` 找 owner，拿它序列化）；
     · 再次手动添加一段 → 旧的被**换掉**（草稿里始终只有一颗 chip），不是攒成两颗；
     · chip 点得开（看完整原文与来源）、删得掉（草稿里那颗同时撤掉），删掉之后照样能提问；
     · 太短的选区（误触）不产生 chip；点输入框、切 tab 都不会把 chip 弄丢。

   口径（别顺手改回去）：
     · 断言只到「哪条会话被 retain、送出去的是什么、面板里嵌的是不是那套、草稿里躺着几颗 chip」
       这一层，**不钉宿主正文渲染成什么样**——那由宿主自己保证，夹具只给一个带标记的替身。
     · 夹具页给的是**假的**宿主服务（会话列表 + retain + 一条建会话路由 + 一份假输入门面）。
       真宿主认不认这条调用序列只有在真 DSH 里证得了（spec #102 已接受这个口径）；这里验的是
       **阅读端送出了什么、往草稿里放了什么**。
     · 截图与 summary.json 落在 `.shots/ask-session/`。

   浏览器二进制由 harness 探测；找不到时明确跳过（退出码 3），不是静默绿。
*/
import fs from 'node:fs';
import { buildSync } from 'esbuild';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { readLibrary } from '../../../lib/library.ts';
import { extractCss } from '../fixtures/client-css.mjs';
import { openSession, finishSuite } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');

let failures = 0;
function check(label, ok, detail = '') {
  failures += ok ? 0 : 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || !detail ? '' : `  — ${detail}`}`);
}

/* ── 临时工作区：跑完即弃 ──────────────────────────────────────────────── */

const TEMPS = [];

/** 一份最小科目树。取景主角是「变量」那一课：两个小节，第一节里有一段够长的正文可以划。 */
function subjectFiles() {
  return {
    '.learning/subjects/demo/subject.yaml': [
      'slug: demo', 'name: 演示科目', 'goal: 在真浏览器里验问答会话', 'status: 学习中',
      'created_at: "2026-01-02T03:04:05+08:00"', '',
    ].join('\n'),
    '.learning/subjects/demo/curriculum.yaml': [
      'nodes:',
      '  - id: 变量', '    title: 变量', '    kind: 概念', '    objective: 说清变量是什么',
      '    status: 学习中', '',
    ].join('\n'),
    '.learning/subjects/demo/progress.yaml': [
      'updated_at: "2026-05-06T07:08:09+08:00"',
      'nodes:', '  变量:', '    status: 学习中', '',
    ].join('\n'),
    // 两个小节：引用要认出它落在哪一节（「来源：小节「绑定」」），所以第二小节是必要的；
    // 两节里都留一段够长的正文——「再划一段换掉旧的」那一步要在另一节里划。
    '.learning/subjects/demo/lessons/1-变量.md': [
      '# 变量', '',
      '## 绑定', '',
      '变量是名字指向值：写了 const a = 1 之后，a 这个名字就指向 1，改 a 不会改到别的绑定；'
      + '别名只是同一个值的两个名字，不是把值复制一份。', '',
      '## 小结', '',
      '绑定是名字与值的对应，不是把值装进盒子里；改名字指的是换了另一个值，值本身不会跟着变。', '',
    ].join('\n'),
    '.learning/subjects/demo/MISSION.md': '# 使命\n\n## Why\n\n因为要在浏览器里验。\n',
    '.learning/subjects/demo/GLOSSARY.md': '## 基础\n\n**绑定**: 名字指向值\n',
    '.learning/subjects/demo/RESOURCES.md': '# 资源\n\n- 《入门》\n',
    '.learning/subjects/demo/misconceptions.yaml': '[]\n',
  };
}

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sm-asksession-'));
  TEMPS.push(root);
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(path.join(workspace, '.learning'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.learning', 'MEMORY.yaml'), '# 共享记忆\n');
  for (const [rel, content] of Object.entries(subjectFiles())) {
    const file = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return { root, workspace };
}

/* ── 夹具页 ────────────────────────────────────────────────────────────── */

/** 宿主 token 的两块（亮/暗）原样铺开，让 --dsw-alias-* 在夹具里和真宿主一样能解。 */
function hostTokenCss() {
  const snapshot = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'fixtures', 'host-theme-tokens.json'), 'utf8'));
  const block = (table) => Object.entries(table).map(([name, value]) => `${name}:${value}`).join(';');
  return [
    `body{${block(snapshot.light)}}`,
    `body[data-ds-dark-theme]{${block(snapshot.dark)}}`,
    'body{background-color:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}',
  ].join('\n');
}

function buildFixture(dir, payload) {
  buildSync({
    absWorkingDir: ROOT, bundle: true, format: 'iife', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { contents: `import * as React from 'react'; import { createRoot } from 'react-dom/client';
      window.TestReact = Object.assign({}, React, { mount: (node, el) => createRoot(el).render(node) });`, resolveDir: ROOT },
    outfile: path.join(dir, 'real-react.js'),
  });
  const css = extractCss(fs.readFileSync(path.join(ROOT, 'lib', 'client.js'), 'utf8'));
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  const html = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>StudyMate 答疑会话 QA 夹具</title>
<style>
  html, body { margin: 0; height: 100%; }
  #root { height: 100%; }
  ${hostTokenCss()}
</style>
<style id="plugin-css">${css}</style>
<script src="${pathToFileURL(path.join(HERE, '..', 'fixtures', 'ask_draft_facade.js')).href}"></script>
<script>
  // 阅读端的宿主契约：window.__ModuleLoader__.load({id, factory})，factory 只 require('react')
  window.__StudymateSpec = null;
  window.__ModuleLoader__ = { load: function (spec) { window.__StudymateSpec = spec; } };
  window.__Payload = ${json};
  // 宿主客户端服务（#105 的假货）：会话列表 + retain/release + 建会话那条路由。
  // __HOST_SEED 由套件用 Page.addScriptToEvaluateOnNewDocument 提前塞进来，用来演「刷新之后
  // 那条会话还在磁盘上、列表里也还在」——种子在页面脚本之前就位，所以这里读得到。
  window.__HOST = {
    rows: (window.__HOST_SEED && window.__HOST_SEED.rows) || [],
    retains: [], releases: [], refreshes: 0,
    factoryCalls: [], providers: [], workspaceOpens: [],
    // #106：注册进来的引用来源（引用 chip 的 codec 就在这儿）与插件 fiber 上的 effect
    sources: [], sourceByName: {}, effects: [],
    seq: 0,
    snapshot: function () {
      var ids = [], byId = {};
      for (var i = 0; i < window.__HOST.rows.length; i++) { ids.push(window.__HOST.rows[i].id); byId[window.__HOST.rows[i].id] = window.__HOST.rows[i]; }
      return { ids: ids, byId: byId, phase: 'ready', projectionsBySession: {} };
    },
    addRow: function (row) { window.__HOST.rows.push(row); return row; },
    sessions: {
      list: { getSnapshot: function () { return window.__HOST.snapshot(); }, subscribe: function () { return function () {}; } },
      scope: function (id) { return { __session: id }; },
      retain: function (id, options) {
        window.__HOST.retains.push({ id: id, source: options && options.source, facets: options && options.facets });
        window.__DRAFT.session = id;
        return { sessionId: id, binding: { sessionId: id, ctx: { __session: id } }, ready: Promise.resolve({}),
          release: function () { window.__HOST.releases.push(id); } };
      },
      refresh: function () { window.__HOST.refreshes += 1; return Promise.resolve(); },
    },
    // #380：DSH 0.3 起 conversation.content 必填 onWorkspaceSelected，落点就是宿主的工作区服务。
    // 这里只记调用，真打开工作区是宿主的事。
    uiWorkspace: {
      openWorkspace: function (workspaceId, adopt) {
        window.__HOST.workspaceOpens.push({ workspaceId: workspaceId, adopt: adopt });
        return Promise.resolve();
      },
    },
  };
  // 假的宿主输入门面（#106）：那颗引用 chip 进的就是这里。**与 Node 套件共用同一份**
  // （scripts/tests/fixtures/ask_draft_facade.js，见那里的文件头）——它同时照宿主的**两套投影**：
  // occurrences[].offset/length 是剪贴板的（一颗 chip 占它的 clipboardText 那么长），
  // detectText 里同一颗 chip 只占一个占位符，insertReference / insertText 收到的 span
  // 按 **detect** 长度校验（越界就拒，照宿主 selectSpan 的行为）。
  window.__DRAFT = window.StudymateAskDraft.makeAskDraft();
  // 建会话那条路由的替身：记下请求体，回一条新会话，并把它放进列表（标题按同一套拼法）。
  window.__QA = {
    calls: [], reply: null,
    create: function (body) {
      window.__HOST.seq += 1;
      // 会话 id **整个套件跑程**唯一，不只本页唯一：#241 的记忆表（studymate.ask.sessions.v1）
      // 会把 id 带过页面边界，真宿主也绝不会重发用过的 id。每页都从 1 重数的话，「新对话」
      // 建出来的 id 会跟记忆表指着的那条撞车——setSessionId 认成「就是当前这条」，retain/
      // release 全都不动，看上去就像按钮没反应。localStorage 跨页存活，正好当这个计数器。
      var n = window.__HOST.seq;
      try {
        n = Number(window.localStorage.getItem('studymate.fixture.sessionSeq') || 0) + 1;
        window.localStorage.setItem('studymate.fixture.sessionSeq', String(n));
      } catch (error) { /* localStorage 不给用就退回本页序号（夹具自己兜底） */ }
      var id = 'qa-fixture-' + n;
      // 夹具镜像宿主那条路由的拼法（「答疑 · 科目 · 节点」，缺哪节少写哪节）
      var title = ['答疑', String(body.subject || '').trim(), String(body.node || '').trim()]
        .filter(function (part) { return part !== ''; }).join(' · ');
      window.__HOST.addRow({ id: id, title: title, displayTitle: title, updatedAt: Date.now(), blank: false, running: false, retainedBy: {} });
      // 新会话 = 新草稿（宿主是这样：草稿按会话分）
      window.__DRAFT.reset();
      return { available: true, ok: true, sessionId: id, title: title, renamed: true, memoryInjected: true };
    },
  };
  window.fetch = function (url, options) {
    var target = String(url);
    if (target.indexOf('/api/studymate/library') === 0) {
      return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(window.__Payload); } });
    }
    if (target.indexOf('/api/studymate/qa/session') === 0) {
      var body = {};
      try { body = JSON.parse((options && options.body) || '{}'); } catch (error) { body = {}; }
      window.__QA.calls.push({ url: target, method: (options && options.method) || 'GET', body: (options && options.body) || '' });
      if (window.__QA.reply) {
        var fixed = window.__QA.reply;
        return Promise.resolve({ ok: true, status: fixed.available === false ? 503 : 200, json: function () { return Promise.resolve(fixed); } });
      }
      var view = window.__QA.create(body);
      return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(view); } });
    }
    return Promise.resolve({
      ok: false, status: 404,
      json: function () { return Promise.resolve({ error: '夹具没有这条接口：' + target }); },
    });
  };
  // 变更推送（#74）：夹具页走 file://，那条请求只会被拦掉、变成一条「失败请求」。
  // lib/client.js 认这个早退（typeof EventSource !== 'function' 就不订阅）。
  window.EventSource = undefined;
</script>
</head>
<body>
<div id="root"></div>
<script src="${pathToFileURL(path.join(dir, 'real-react.js')).href}"></script>
<script src="${pathToFileURL(path.join(ROOT, 'lib', 'client.js')).href}"></script>
<script>
  (function () {
    var spec = window.__StudymateSpec;
    if (!spec) throw new Error('lib/client.js 没有向 window.__ModuleLoader__ 登记');
    var mod = spec.factory(function (name) { return name === 'react' ? window.TestReact : undefined; });
    var Main = null;
    var registrations = [];
    var sessions = window.__HOST.sessions;
    var uiWorkspace = window.__HOST.uiWorkspace;
    var inputTriggers = {
      registerSource: function (source) {
        window.__HOST.sources.push(source);
        window.__HOST.sourceByName[source.name] = source;
        return function () {
          var at = window.__HOST.sources.indexOf(source);
          if (at >= 0) window.__HOST.sources.splice(at, 1);
          delete window.__HOST.sourceByName[source.name];
        };
      },
    };
    var conversation = {
      input: {
        // 照宿主的判据：actx 必须是**我们 retain 的那条会话**的作用域（拿不到就抛，不是返回 undefined）
        for: function (actx) {
          if (!actx || !actx.__session || actx.__session !== window.__DRAFT.session) {
            throw new Error('conversation.input.for requires a retained Session scope');
          }
          return window.__DRAFT;
        },
      },
    };
    mod.apply({
      slots: {
        inject: function (seat, callback) { callback(); },
        register: function (options, component) {
          registrations.push({ name: options && options.name, children: options && options.children, component: component });
          if (options && options.name === 'main') Main = component;
        },
      },
      sessions: sessions,
      inputTriggers: inputTriggers,
      conversation: conversation,
      uiWorkspace: uiWorkspace,
      get: function (name) {
        if (name === 'sessions') return sessions;
        if (name === 'inputTriggers') return inputTriggers;
        if (name === 'conversation') return conversation;
        if (name === 'uiWorkspace') return uiWorkspace;
        return undefined;
      },
      effect: function (fn) { var dispose = fn(); window.__HOST.effects.push(dispose); return dispose; },
    });
    if (!Main) throw new Error('没有从 main 座位拿到组件');
    var mainSeat = registrations.filter(function (entry) { return entry.name === 'main'; })[0];
    window.__HOST.mainChildren = mainSeat ? mainSeat.children : null;

    // 框架交给这颗座位的标准件（#105 只用得到 SessionProvider / renderFactorySlot）。
    // SessionProvider 的替身把「罩着谁」记下来：真实宿主里 occurrence 的会话就是它给的。
    function SessionProvider(props) {
      var child = props.children;
      window.__HOST.providers.push({
        sessionId: props.session && props.session.sessionId,
        childName: child && child.props && child.props['data-name'],
        childVariant: child && child.props && child.props['data-variant'],
      });
      return window.__HOST_EMBED_LAYOUT
        ? window.TestReact.createElement('div', { 'data-proto': 'host-session-wrapper' }, child)
        : child;
    }
    function renderFactorySlot(name, props) {
      window.__HOST.factoryCalls.push({ name: name, props: props });
      if (!window.__HOST_EMBED_LAYOUT) {
        return window.TestReact.createElement('div',
          { 'data-proto': 'host-conversation', 'data-name': name, 'data-variant': props && props.variant },
          '宿主会话正文');
      }
      var turns = [];
      for (var i = 1; i <= 20; i += 1) {
        turns.push(window.TestReact.createElement('div', {
          key: 't' + i,
          'data-proto': 'host-turn',
          style: {
            minHeight: '110px', padding: '10px 12px', marginBottom: '10px',
            border: '1px solid var(--smb-line)', borderRadius: '8px',
          },
        }, '模拟第 ' + i + ' 轮问答内容，用于验证内嵌会话容器的受限高度与内部滚轮滚动。'));
      }
      var flow = window.TestReact.createElement('div', {
        'data-proto': 'host-chat-flow',
        style: { flex: '1 0 auto', minHeight: 'auto', padding: '4px 8px' },
      }, turns);
      var composer = window.TestReact.createElement('div', {
        'data-composer-seat': '',
        style: {
          position: 'sticky', bottom: '0px', flex: '0 0 auto', height: '96px',
          padding: '8px 10px', borderTop: '1px solid var(--smb-line)', background: 'var(--smb-panel)',
        },
      }, '模拟宿主输入框');
      var scrollBody = window.TestReact.createElement('div', {
        'data-conversation-scroll': '',
        style: { display: 'flex', flexDirection: 'column', flex: '1 1 0%', minHeight: '0px', overflowY: 'auto' },
      }, flow, composer);
      return window.TestReact.createElement('div', {
        'data-proto': 'host-conversation',
        'data-name': name,
        'data-variant': props && props.variant,
        style: { display: 'flex', flexDirection: 'column', flex: '1 1 0%', minHeight: '0px', overflow: 'hidden' },
      }, scrollBody);
    }
    window.TestReact.mount(window.TestReact.createElement(Main, {
      SessionProvider: SessionProvider,
      renderSlot: function () { return null; },
      renderFactorySlot: renderFactorySlot,
    }), document.getElementById('root'));
  }());
</script>
</body>
</html>
`;
  const file = path.join(dir, 'ask-session-fixture.html');
  fs.writeFileSync(file, html);
  return pathToFileURL(file).href;
}

/* ── 页面里的探针与几步操作 ────────────────────────────────────────────── */

const HELPERS = `
  const q = (sel) => document.querySelector(sel);
  const qa = (sel) => Array.from(document.querySelectorAll(sel));
  const text = (sel) => { const el = q(sel); return el ? el.textContent.trim() : null; };
`;

/** 面板上的会话面：哪条被 retain、嵌了什么、单子里有哪些条目。 */
const SESSION_PROBE = `(() => {
  ${HELPERS}
  const panel = q('.smb-askbody');
  return {
    panelOpen: !!panel,
    panelText: panel ? panel.innerText : null,
    creates: (window.__QA.calls || []).length,
    lastCreate: (window.__QA.calls || []).slice(-1)[0] || null,
    retains: (window.__HOST.retains || []).slice(),
    releases: (window.__HOST.releases || []).slice(),
    refreshes: window.__HOST.refreshes,
    factoryCalls: (window.__HOST.factoryCalls || []).map(function (call) {
      // 函数过不了 JSON：把「有没有给 onWorkspaceSelected」摊成可断言的值（#380）
      var props = {};
      for (var key in (call.props || {})) props[key] = call.props[key];
      props.onWorkspaceSelected = typeof (call.props && call.props.onWorkspaceSelected);
      return { name: call.name, props: props };
    }),
    workspaceOpens: (window.__HOST.workspaceOpens || []).slice(),
    providers: (window.__HOST.providers || []).slice(),
    mainChildren: window.__HOST.mainChildren,
    embedded: !!q('[data-proto="host-conversation"]'),
    embeddedVariant: q('[data-proto="host-conversation"]') ? q('[data-proto="host-conversation"]').getAttribute('data-variant') : null,
    historyItems: qa('[data-proto="qa-history-item"]').map((el) => ({ id: el.getAttribute('data-session'), text: el.textContent.trim() })),
    historyOpen: !!q('[data-proto="qa-history-list"]'),
    tabAsk: q('[data-proto="tab-ask"]') ? q('[data-proto="tab-ask"]').getAttribute('aria-selected') : null,
    quoteText: q('[data-proto="qa-quote"]') ? q('[data-proto="qa-quote"]').textContent.trim() : null,
    newButton: !!q('[data-proto="qa-new"]'),
    historyButton: !!q('[data-proto="qa-history"]'),
    liveSelection: String(window.getSelection()),
  };
})()`;

/**
 * 引用 chip 那一半（#106）：面板上那颗的样子 + **草稿里真实躺着的那颗**（假输入门面）
 * + 我们注册的引用来源按它自己的 codec 序列化出来的那段文字。
 *
 * 「提交时送出去的就是那段」在夹具里的判据就是这个：宿主提交时做的唯一一件事是按
 * `occurrence.source` 找 owner 的 `codec.serialize(ref)`——这里照同一条调用走一遍。
 */
const CHIP_PROBE = `(async () => {
  ${HELPERS}
  const draft = window.__DRAFT.state.getSnapshot();
  const chips = (draft.occurrences || []).map((one) => ({ source: one.source, ref: one.ref, label: one.label, offset: one.offset, length: one.length }));
  const serialized = [];
  for (const chip of chips) {
    const owner = window.__HOST.sourceByName[chip.source];
    serialized.push(owner && owner.codec ? await owner.codec.serialize(chip.ref, new AbortController().signal) : null);
  }
  return {
    sources: (window.__HOST.sources || []).map((one) => ({ trigger: one.trigger, name: one.name, hasCodec: !!(one.codec && one.codec.serialize) })),
    draftText: draft.draft,
    chips: chips,
    chipCount: chips.length,
    serialized: serialized,
    notices: window.__DRAFT.notices.slice(),
    panelChip: q('[data-proto="qa-quote"]') ? q('[data-proto="qa-quote"]').textContent.trim() : null,
    panelWhere: text('[data-proto="qa-quote"] .smb-askquote__where'),
    quoteOpen: q('[data-proto="qa-quote"]') ? q('[data-proto="qa-quote"]').getAttribute('data-open') : null,
    hasToggle: !!q('[data-proto="qa-quote-toggle"]'),
    hasDrop: !!q('[data-proto="qa-quote-clear"]'),
    fullText: q('[data-proto="qa-quote-full"]') ? q('[data-proto="qa-quote-full"]').textContent.trim() : null,
    floatChip: q('[data-proto="qa-chip"]') ? q('[data-proto="qa-chip"]').textContent.trim() : null,
    embedded: !!q('[data-proto="host-conversation"]'),
    effects: (window.__HOST.effects || []).length,
  };
})()`;

/** 一个元素的中心点（给「点输入框」那一步用真鼠标）。 */
function pointOf(selector, offsetY) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, ${Number(offsetY) || 24})) };
  })()`;
}

/**
 * 挑一段够长的正文段落，把它前 40 个字的位置量出来（给真鼠标拖拽用）。
 *
 * 量的是 `Range.getClientRects()`——文字**真正**画在哪，不是段落盒子的矩形；滚动用
 * `behavior:'instant'`：正文滚动区带 `scroll-behavior: smooth`，平滑滚动会让这里的 rect 与
 * 之后的鼠标动作对不上。`title` 给了就只在这一小节里挑（「再划一段换掉旧的」要另一节）；
 * 没给就在有段落的小节里挑第一个够长的——`# 变量` 那个标题自己也是一节、但没有段落。
 */
function selectTargetIn(title, take) {
  return `(() => {
    const art = document.querySelector('article.smb-doc');
    if (!art) return null;
    const blocks = Array.from(art.querySelectorAll('.smb-sec-block'));
    const wanted = ${JSON.stringify(title || '')};
    const scoped = wanted
      ? blocks.filter((el) => { const head = el.querySelector('h2'); return head && head.textContent.trim() === wanted; })
      : blocks;
    let pick = null;
    for (const one of scoped) {
      pick = Array.from(one.querySelectorAll('p')).find((p) => (p.textContent || '').trim().length >= 24);
      if (pick) break;
    }
    if (!pick) return null;
    const block = pick.closest('.smb-sec-block') || scoped[0];
    pick.scrollIntoView({ block: 'center', behavior: 'instant' });
    const walker = document.createTreeWalker(pick, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && node.nodeValue.trim().length < 12) node = walker.nextNode();
    if (!node) return null;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, Math.min(node.nodeValue.length, ${Number(take) || 40}));
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1);
    if (!rects.length) return null;
    const first = rects[0];
    const last = rects[rects.length - 1];
    return {
      text: range.toString(),
      section: block.id,
      sectionTitle: (block.querySelector('h2') || {}).textContent || '',
      from: { x: Math.round(first.left) + 1, y: Math.round(first.top + first.height / 2) },
      to: { x: Math.round(last.right) - 1, y: Math.round(last.top + last.height / 2) },
    };
  })()`;
}

const SELECT_TARGET = selectTargetIn('', 40);

const OPEN_SUBJECT = `(() => {
  const cards = Array.from(document.querySelectorAll('[data-proto="nav-subject"]'));
  (cards.find((el) => el.textContent.includes('演示科目')) || cards[0]).click();
})()`;

const OPEN_LESSON = `(() => {
  const cards = Array.from(document.querySelectorAll('[data-proto="open-node"]'));
  (cards.find((el) => el.textContent.includes('变量')) || cards[0]).click();
})()`;

/** 直接开右栏的「问答」（不划词那条路）。 */
const OPEN_ASK = `(() => { document.querySelector('[data-proto="toggle-ask"]').click(); })()`;
const OPEN_QUIZ = `(() => { document.querySelector('[data-proto="tab-quiz"]').click(); })()`;
const BACK_TO_ASK = `(() => { document.querySelector('[data-proto="tab-ask"]').click(); })()`;
const CLICK_NEW = `(() => { document.querySelector('[data-proto="qa-new"]').click(); })()`;
const OPEN_HISTORY = `(() => { document.querySelector('[data-proto="qa-history"]').click(); })()`;

/** 往夹具的会话列表里塞几行（演「上一段会话」与「刷新之后还在」）。 */
function seedRows(rows) {
  return `(() => { ${JSON.stringify(rows)}.forEach((row) => window.__HOST.addRow(row)); return window.__HOST.rows.length; })()`;
}

/** 点单子里某一条（按 id）。 */
function clickHistoryItem(id) {
  return `(() => {
    const item = document.querySelector('[data-proto="qa-history-item"][data-session=${JSON.stringify(id)}]');
    if (!item) throw new Error('单子里没有这条会话：' + ${JSON.stringify(id)});
    item.click();
    return true;
  })()`;
}

/* ── 真鼠标 ────────────────────────────────────────────────────────────── */

/** 点一下：按下 → 抬起。 */
async function clickAt(session, point) {
  await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
  await session.sleep(200);
}

/** 真拖拽划词：按下 → 分几步挪过去 → 抬起。几步是必要的，一步到位浏览器不认成划选。 */
async function dragSelect(session, target, release = target.to) {
  await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.from.x, y: target.from.y, button: 'left', buttons: 1, clickCount: 1 });
  const steps = 6;
  for (let i = 1; i <= steps; i++) {
    await session.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(target.from.x + (target.to.x - target.from.x) * (i / steps)),
      y: Math.round(target.from.y + (target.to.y - target.from.y) * (i / steps)),
      button: 'left', buttons: 1,
    });
    await session.sleep(25);
  }
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: release.x, y: release.y, button: 'left', buttons: 0, clickCount: 1 });
  await session.sleep(250);
}

/* ── 跑 ────────────────────────────────────────────────────────────────── */

const session = await openSession({ suite: 'ask-session', width: 1440, height: 960 });

/** 首页 → 科目页 → 课件页。每个场景都从头走一遍，场景之间不带上一步的状态。 */
async function openLesson(ctx) {
  await ctx.navigate(fixture, { settle: 1200 });
  for (let i = 0; i < 30 && !await ctx.evaluate(`!!document.querySelector('[data-proto="nav-subject"]')`); i++) await ctx.sleep(100);
  await ctx.evaluate(OPEN_SUBJECT);
  await ctx.sleep(300);
  await ctx.evaluate(OPEN_LESSON);
  await ctx.sleep(400);
}

/** 打开「问答」并等面板把会话认下来（建会话那条路是异步的）。 */
async function openAskTab(ctx) {
  await ctx.evaluate(OPEN_ASK);
  await ctx.sleep(600);
}

let fixture = null;
try {
  const { root, workspace } = makeWorkspace();
  const payload = readLibrary({ workspace });
  fixture = buildFixture(root, payload);
  console.log(`夹具：${fixture}`);
  console.log(`数据：${workspace}（跑完删）`);

  /* ── 一、打开问答：建一条会话、retain 它、面板里嵌的是宿主正文 ─────────── */
  await session.scene('ask-session-open', async (ctx) => {
    await openLesson(ctx);
    await openAskTab(ctx);
    const seen = await ctx.evaluate(SESSION_PROBE);

    check('[打开] 面板起来了，顶部有「新对话」与「上一段会话」',
      seen.panelOpen && seen.newButton && seen.historyButton,
      `open=${seen.panelOpen} new=${seen.newButton} history=${seen.historyButton}`);
    check('[打开] 一条现成的都没有，于是请宿主半建了一条（POST /api/studymate/qa/session）',
      seen.creates === 1 && !!seen.lastCreate && seen.lastCreate.url.indexOf('/api/studymate/qa/session') === 0,
      `creates=${seen.creates} last=${JSON.stringify(seen.lastCreate)}`);
    const body = seen.lastCreate ? JSON.parse(seen.lastCreate.body) : {};
    check('[打开] 请求体：两个展示名（拼标题）+ 课件指针（节点 id 与课件路径，面板不背会话）',
      JSON.stringify(Object.keys(body).sort()) === JSON.stringify(['lesson', 'node', 'nodeId', 'subject'])
      && body.subject === '演示科目' && body.node === '变量'
      && body.nodeId === '变量' && body.lesson === 'demo/1-变量.md',
      JSON.stringify(body));
    check('[打开] retain 了刚建的那条，来源标签是 studymateAsk（绝不能用 mainView），并请求 conversation facet',
      seen.retains.length === 1 && seen.retains[0].source === 'studymateAsk'
      && seen.retains[0].id === 'qa-fixture-1'
      && !!seen.retains[0].facets && seen.retains[0].facets.conversation === true,
      JSON.stringify(seen.retains));
    check('[打开] 嵌的是 conversation.content，入参 embedded / active / hero:false，并带 onWorkspaceSelected',
      seen.factoryCalls.length >= 1 && seen.factoryCalls[0].name === 'conversation.content'
      && seen.factoryCalls[0].props.variant === 'embedded' && seen.factoryCalls[0].props.phase === 'active'
      && seen.factoryCalls[0].props.hero === false
      && seen.factoryCalls[0].props.onWorkspaceSelected === 'function',
      JSON.stringify(seen.factoryCalls));
    // #380：handler 转了、参数原样、宿主服务真的收到——不是「有个函数就算」。
    // 函数过不了 CDP 的 JSON 序列化，所以在页面里就把判据摊成布尔值带回来。
    const routed = await ctx.evaluate(`(() => {
      const adopt = function () {};
      return window.__HOST.factoryCalls[0].props.onWorkspaceSelected('ws-demo', adopt)
        .then(() => window.__HOST.workspaceOpens.map((open) => ({
          workspaceId: open.workspaceId,
          adoptIsFunction: typeof open.adopt === 'function',
        })));
    })()`);
    check('[打开] onWorkspaceSelected 原样转给宿主的 uiWorkspace.openWorkspace',
      routed.length === 1 && routed[0].workspaceId === 'ws-demo' && routed[0].adoptIsFunction === true,
      JSON.stringify(routed));
    check('[打开] 宿主正文被 SessionProvider 包着，指着我们 retain 的那条',
      seen.providers.length >= 1 && seen.providers[0].sessionId === 'qa-fixture-1'
      && seen.providers[0].childName === 'conversation.content'
      && seen.providers[0].childVariant === 'embedded',
      JSON.stringify(seen.providers));
    check('[打开] 宿主正文那一格真的渲染进了 DOM',
      seen.embedded && seen.embeddedVariant === 'embedded',
      `embedded=${seen.embedded} variant=${seen.embeddedVariant}`);
    check('[打开] main 座位声明了非 root 的子座位（不然框架不会给 SessionProvider）',
      !!seen.mainChildren && !!seen.mainChildren['studymate.ask.session']
      && seen.mainChildren['studymate.ask.session'].scope === 'session',
      JSON.stringify(seen.mainChildren));

    return { creates: seen.creates, retains: seen.retains, providers: seen.providers, body };
  });

  /* ── 二、划一段 → chip 进草稿；点输入框 / 切 tab 都不丢；点得开、删得掉 ────── */
  await session.scene('ask-session-keep', async (ctx) => {
    await openLesson(ctx);
    const target = await ctx.evaluate(SELECT_TARGET);
    check('[保持] 取到了要划的那一段正文', !!target && target.text.trim().length >= 8, JSON.stringify(target));
    if (target) await dragSelect(session, target);
    await ctx.evaluate(`document.querySelector('[data-proto="qa-chip"]').click()`);
    await ctx.sleep(600);
    const opened = await ctx.evaluate(SESSION_PROBE);
    check('[保持] 从正文发问打开的面板带着那条引用（原文 + 来源小节）',
      !!opened.quoteText && opened.quoteText.includes('绑定'),
      JSON.stringify(opened.quoteText));

    /* #106：chip 那一半的正面判据——注册的来源、草稿里那颗、以及**提交时会送出去的文字** */
    const first = await ctx.evaluate(CHIP_PROBE);
    check('[chip] 引用来源在插件激活时就注册着（trigger @、名字不撞宿主、codec 在册）',
      first.sources.length === 1 && first.sources[0].trigger === '@'
      && first.sources[0].name === 'studymate' && first.sources[0].hasCodec,
      JSON.stringify(first.sources));
    check('[chip] 划中的那段真的进了那条会话的草稿（宿主没有提交钩子，这一步不能省）',
      first.chipCount === 1 && first.chips[0].source === 'studymate',
      `chips=${JSON.stringify(first.chips)}`);
    check('[chip] 提交时送出去的就是那段原文 + 来源锚点（走 codec.serialize）',
      !!first.serialized[0] && first.serialized[0].includes(target.text.trim())
      && first.serialized[0].includes('小节「绑定」') && first.serialized[0].includes('1-变量.md'),
      JSON.stringify(first.serialized));
    check('[chip] 面板上那颗写着原文与来源小节，点开看全文与删掉的入口都在',
      !!first.panelChip && first.panelChip.includes('绑定') && !!first.panelWhere
      && first.panelWhere.includes('小节「绑定」') && first.hasToggle && first.hasDrop,
      `chip=${JSON.stringify(first.panelChip)} where=${JSON.stringify(first.panelWhere)}`);

    // 点开看原文：完整那一段出来（chip 上一行是省略形态）
    await ctx.evaluate(`document.querySelector('[data-proto="qa-quote-toggle"]').click()`);
    await ctx.sleep(200);
    const unfolded = await ctx.evaluate(CHIP_PROBE);
    check('[chip] 点开 chip 看到完整原文与来源小节',
      unfolded.quoteOpen === '1' && !!unfolded.fullText && unfolded.fullText.includes(target.text.trim()),
      `open=${unfolded.quoteOpen} full=${JSON.stringify(unfolded.fullText)}`);

    // 「点输入框」：宿主正文那一格点一下（文档选区被折叠成空），引用不该被抹掉
    const spot = await ctx.evaluate(pointOf('[data-proto="host-conversation"]', 20));
    check('[保持] 取到了宿主正文那一格的位置（点它 = 点输入框）', !!spot, JSON.stringify(spot));
    if (spot) await clickAt(session, spot);
    const afterClick = await ctx.evaluate(CHIP_PROBE);
    check('[chip] 点输入框之后 chip 还在（草稿里也还是那一颗，没多出第二颗）',
      !!afterClick.panelChip && afterClick.chipCount === 1
      && afterClick.chips[0].ref === first.chips[0].ref,
      `chip=${JSON.stringify(afterClick.panelChip)} chips=${JSON.stringify(afterClick.chips)}`);

    // 切到「题目」再切回「问答」：面板会被卸载重挂——会话、chip 与草稿里那一颗都该还在
    await ctx.evaluate(OPEN_QUIZ);
    await ctx.sleep(300);
    const onQuiz = await ctx.evaluate(SESSION_PROBE);
    check('[保持] 切到「题目」后面板换了一面', onQuiz.panelOpen === false, String(onQuiz.panelOpen));
    await ctx.evaluate(BACK_TO_ASK);
    await ctx.sleep(600);
    const back = await ctx.evaluate(SESSION_PROBE);
    check('[保持] 切回来之后会话还是那一条（没有再建一条）',
      back.panelOpen && back.creates === opened.creates && back.retains.length >= 1
      && back.retains[back.retains.length - 1].id === 'qa-fixture-1',
      `creates=${back.creates} retains=${JSON.stringify(back.retains)}`);
    check('[保持] 切回来之后引用也还在',
      back.quoteText === opened.quoteText && !!back.quoteText,
      `before=${JSON.stringify(unfolded.panelChip)} after=${JSON.stringify(back.quoteText)}`);
    const kept = await ctx.evaluate(CHIP_PROBE);
    check('[chip] 切回来草稿里还是那一颗（重挂不许把同一段插成两颗）',
      kept.chipCount === 1 && kept.chips[0].ref === first.chips[0].ref,
      JSON.stringify(kept.chips));

    return { quote: opened.quoteText, keeps: back.retains.length, creates: back.creates, ref: first.chips[0].ref };
  });

  /* ── 二之二、明确添加第二段，保留两段引用 ──────────── */
  await session.scene('ask-chip-append', async (ctx) => {
    await openLesson(ctx);
    const first = await ctx.evaluate(selectTargetIn('绑定', 40));
    check('[追加] 取到了第一段（绑定）', !!first && first.text.trim().length >= 8, JSON.stringify(first));
    if (first) await dragSelect(session, first);
    await ctx.evaluate(`document.querySelector('[data-proto="qa-chip"]').click()`);
    await ctx.sleep(600);
    const before = await ctx.evaluate(CHIP_PROBE);
    check('[追加] 第一段已经进了草稿', before.chipCount === 1, JSON.stringify(before.chips));

    const second = await ctx.evaluate(selectTargetIn('小结', 40));
    check('[追加] 取到了第二段（小结，另一节）',
      !!second && second.text.trim().length >= 8 && second.sectionTitle.trim() === '小结',
      JSON.stringify(second));
    if (second) await dragSelect(session, second);
    const ordinary = await ctx.evaluate(CHIP_PROBE);
    check('[追加] 普通划选保持已有引用', ordinary.chips[0].ref === before.chips[0].ref);
    await ctx.evaluate(`document.querySelector('[data-proto="qa-chip"]').click()`);
    await ctx.sleep(400);
    const after = await ctx.evaluate(CHIP_PROBE);

    const visible = await ctx.evaluate(`document.querySelectorAll('[data-proto="qa-quote"]').length`);
    check('[追加] 选择的两段都在面板和宿主草稿', visible === 2 && after.chipCount === 2
      && after.chips[0].ref === before.chips[0].ref, JSON.stringify(after.chips));
    check('[追加] 两段各自保留原文和来源小节',
      after.serialized[0]?.includes(first.text.trim()) && after.serialized[0]?.includes('小节「绑定」')
      && after.serialized[1]?.includes(second.text.trim()) && after.serialized[1]?.includes('小节「小结」'),
      JSON.stringify(after.serialized));

    await ctx.evaluate(OPEN_QUIZ);
    await ctx.evaluate(BACK_TO_ASK);
    await ctx.sleep(300);
    const remounted = await ctx.evaluate(CHIP_PROBE);
    check('[追加] 切换标签后两段继续保留，各出现一次',
      remounted.chips.map((chip) => chip.ref).join() === after.chips.map((chip) => chip.ref).join());
    await ctx.evaluate(`document.querySelector('[data-proto="qa-quote-clear"]').click()`);
    await ctx.sleep(200);
    const remaining = await ctx.evaluate(CHIP_PROBE);
    check('[追加] 删除一段时另一段仍在', remaining.chipCount === 1
      && remaining.chips[0].ref === after.chips[1].ref);
    return { serialized: after.serialized };
  });

  /* ── 二之三、删掉 chip：草稿里那颗也撤掉，照样能直接提问 ──────────────────── */
  await session.scene('ask-chip-drop', async (ctx) => {
    await openLesson(ctx);
    const target = await ctx.evaluate(SELECT_TARGET);
    if (target) await dragSelect(session, target);
    await ctx.evaluate(`document.querySelector('[data-proto="qa-chip"]').click()`);
    await ctx.sleep(600);
    const before = await ctx.evaluate(CHIP_PROBE);
    check('[删掉] 划一段之后草稿里有一颗', before.chipCount === 1, JSON.stringify(before.chips));

    await ctx.evaluate(`document.querySelector('[data-proto="qa-quote-clear"]').click()`);
    await ctx.sleep(300);
    const after = await ctx.evaluate(CHIP_PROBE);
    check('[删掉] chip 从面板上没了，草稿里那颗也撤掉了',
      after.panelChip === null && after.chipCount === 0 && !after.draftText.includes(target.text.trim()),
      `panel=${JSON.stringify(after.panelChip)} chips=${JSON.stringify(after.chips)} draft=${JSON.stringify(after.draftText)}`);
    check('[删掉] 删掉之后照样能直接提问（面板与宿主输入框都还在）',
      after.embedded && !after.hasDrop, `embedded=${after.embedded} drop=${after.hasDrop}`);

    return { draft: after.draftText, chips: after.chipCount };
  });

  /* ── 二之四、太短的选区（误触）不产生 chip ──────────────────────────────── */
  await session.scene('ask-chip-short', async (ctx) => {
    await openLesson(ctx);
    await openAskTab(ctx);                       // 面板先开着：太短也不该冒出一颗
    const target = await ctx.evaluate(selectTargetIn('绑定', 2));
    check('[太短] 取到了一个两字的选区', !!target && [...target.text.trim()].length <= 3, JSON.stringify(target));
    if (target) await dragSelect(session, target);
    const seen = await ctx.evaluate(CHIP_PROBE);
    check('[太短] 两字的误触不产生 chip（面板上没有、草稿里也没有）',
      seen.panelChip === null && seen.chipCount === 0,
      `panel=${JSON.stringify(seen.panelChip)} chips=${JSON.stringify(seen.chips)}`);
    check('[太短] 误选时隐藏提问入口', seen.floatChip === null, String(seen.floatChip));

    return { chips: seen.chipCount };
  });

  /* ── 三、「新对话」建新的并换过去；「上一段会话」只列答疑会话 ────────────── */
  await session.scene('ask-session-switch', async (ctx) => {
    await openLesson(ctx);
    // 先把这页的棋局立起来，再开面板。记忆表指着「上一页留下」的那条（场景一建、#241 记下的
    // qa-fixture-1）：面板一挂先问记忆表，不会在这页再建一条；而真宿主里那条会话还活在列表
    // 里（会话落磁盘，不随页面消失），所以把它也种进列表——updated_at 压到最旧，让「新对话」
    // 建出来的那条排最前。另种两条别的：一条答疑（较早）、一条学习会话（更新）——单子里只有
    // 前者该出现。记忆表与种子会话对应的计数器也一起立起来：这条场景自给自足，不依赖前面
    // 场景留在 localStorage 里的余烬（哪天键名换了，列表里那条照样把面板引到 qa-fixture-1；
    // 计数器置成 '1'，点「新对话」才会稳稳产出 qa-fixture-2）。
    await ctx.evaluate(seedRows([
      { id: 'qa-fixture-1', title: '答疑 · 演示科目 · 变量', displayTitle: '不计旧', updatedAt: 50, blank: false, running: false, retainedBy: {} },
      { id: 'qa-older', title: '答疑 · 演示科目 · 变量', displayTitle: '不计较', updatedAt: 100, blank: false, running: false, retainedBy: {} },
      { id: 'learn-1', title: '学习 · 演示科目 · 变量', displayTitle: '学习 · 演示科目 · 变量', updatedAt: 999, blank: false, running: false, retainedBy: {} },
    ]));
    await ctx.evaluate(`(() => {
      try {
        localStorage.setItem('studymate.ask.sessions.v1',
          JSON.stringify({ '答疑 · 演示科目 · 变量': 'qa-fixture-1' }));
        localStorage.setItem('studymate.fixture.sessionSeq', '1');
      } catch (error) { /* 存不下退回标题认 */ }
    })()`);
    await openAskTab(ctx);
    const first = await ctx.evaluate(SESSION_PROBE);

    await ctx.evaluate(CLICK_NEW);
    await ctx.sleep(600);
    const second = await ctx.evaluate(SESSION_PROBE);
    check('[切换] 「新对话」建了一条新的会话并 retain 它',
      second.creates === first.creates + 1
      && second.retains[second.retains.length - 1].id === 'qa-fixture-2',
      `creates=${second.creates} retains=${JSON.stringify(second.retains)}`);
    check('[切换] 上一条会话被 release（不 release 它永远不退休）',
      second.releases.includes('qa-fixture-1'),
      JSON.stringify(second.releases));
    check('[切换] 嵌的换成了新那一条',
      second.providers[second.providers.length - 1].sessionId === 'qa-fixture-2',
      JSON.stringify(second.providers));

    await ctx.evaluate(OPEN_HISTORY);
    await ctx.sleep(300);
    const listed = await ctx.evaluate(SESSION_PROBE);
    const ids = listed.historyItems.map((item) => item.id);
    check('[切换] 「上一段会话」单子里只有答疑会话，最近的在前',
      listed.historyOpen && ids.length === 3 && ids[0] === 'qa-fixture-2'
      && ids.indexOf('qa-older') > 0 && ids.indexOf('learn-1') < 0,
      JSON.stringify(listed.historyItems));

    await ctx.evaluate(clickHistoryItem('qa-older'));
    await ctx.sleep(500);
    const picked = await ctx.evaluate(SESSION_PROBE);
    check('[切换] 点一条上一段会话就换过去（也 retain 它）',
      picked.retains[picked.retains.length - 1].id === 'qa-older'
      && picked.providers[picked.providers.length - 1].sessionId === 'qa-older',
      JSON.stringify(picked.retains));
    check('[切换] 换过去的会话照样没再建新的',
      picked.creates === second.creates, `creates=${picked.creates}`);

    return { ids, picked: picked.retains[picked.retains.length - 1] };
  });
} catch (error) {
  check('答疑会话套件跑完（浏览器起来、夹具能开）', false, String(error));
  await session.scene('ask-session-error', async (ctx) => { ctx.note('harness', String(error)); });
}

/* ── 四、真刷新：会话在磁盘上，回来还是那一条 ──────────────────────────────
   用 `Page.addScriptToEvaluateOnNewDocument` 提前把「列表里有一条答疑会话」塞进去：它就是
   「上一次打开留下的那条会话」。真刷新之后面板该认得出它，而不是又建一条。
   面板认它有两条路（#241 的记忆表 → 标题前缀认快照）；这条场景专验第二条，记忆表在
   场景里清掉，不然它先命中、标题那条路永远验不着。 */
try {
  await session.inject(`window.__HOST_SEED = { rows: [
    { id: 'qa-persisted', title: '答疑 · 演示科目 · 变量', displayTitle: '不计题', updatedAt: 5, blank: false, running: false, retainedBy: {} },
    { id: 'learn-1', title: '学习 · 演示科目 · 变量', displayTitle: '学习 · 演示科目 · 变量', updatedAt: 9, blank: false, running: false, retainedBy: {} }
  ] };`);
  await session.scene('ask-session-reload', async (ctx) => {
    await openLesson(ctx);
    // #241 的记忆表比标题投影更早命中，不清掉它这条永远走不到「标题前缀认」那半——上一段
    // 场景点过的会话还躺在记忆里，面板会照记忆 retain，压根不看这份种子列表。清掉演的是
    // 「换了浏览器，本地没记忆，宿主磁盘上会话还在」——正是标题前缀那条机制存在的场景。
    // 要赶在面板挂出来之前清：面板一挂就读。
    await ctx.evaluate(`(() => { try { localStorage.removeItem('studymate.ask.sessions.v1'); } catch (error) { /* 没有就算了 */ } })()`);
    await openAskTab(ctx);
    const seen = await ctx.evaluate(SESSION_PROBE);
    check('[刷新] 页面重开之后认出了最近那条答疑会话，没有再建一条',
      seen.creates === 0, `creates=${seen.creates} ${JSON.stringify(seen.lastCreate)}`);
    check('[刷新] retain 的就是那条落盘的会话（标题前缀认，不用另存 id 清单）',
      seen.retains.length === 1 && seen.retains[0].id === 'qa-persisted'
      && seen.retains[0].source === 'studymateAsk',
      JSON.stringify(seen.retains));
    check('[刷新] 嵌的还是宿主正文，指着那条会话',
      seen.embedded && seen.providers[seen.providers.length - 1].sessionId === 'qa-persisted',
      JSON.stringify(seen.providers));
    return { creates: seen.creates, retains: seen.retains };
  });
} catch (error) {
  check('刷新那一条跑完了', false, String(error));
}

/* ── 五、#324 内嵌布局与滚轮回归（真弹性嵌套 + 溢出滚动 + 历史单子 + 矮视口） ── */
try {
  const scrollRows = Array.from({ length: 10 }, (_, idx) => ({
    id: 'qa-scroll-' + (idx + 1),
    title: '答疑 · 演示科目 · 变量',
    displayTitle: '答疑 · 演示科目 · 变量 #' + (idx + 1),
    updatedAt: 100 - idx,
    blank: false,
    running: false,
    retainedBy: {},
  }));
  await session.inject(`
    window.__HOST_EMBED_LAYOUT = true;
    window.__HOST_SEED = { rows: ${JSON.stringify(scrollRows)} };
  `);
  await session.scene('ask-embedded-scroll-layout', async (ctx) => {
    await openLesson(ctx);
    await ctx.evaluate(`(() => {
      try {
        localStorage.setItem('studymate.ask.sessions.v1',
          JSON.stringify({ '答疑 · 演示科目 · 变量': 'qa-scroll-1' }));
      } catch (error) { /* 忽略 */ }
    })()`);
    await openAskTab(ctx);
    await ctx.sleep(400);

    const layoutProbe = `(() => {
      const body = document.querySelector('.smb-right__body');
      const sess = document.querySelector('.smb-asksession');
      const scroll = document.querySelector('[data-conversation-scroll]');
      const seat = document.querySelector('[data-composer-seat]');
      const menu = document.querySelector('.smb-askmenu');
      const item = document.querySelector('.smb-askmenu__item');
      const br = body ? body.getBoundingClientRect() : null;
      const sr = sess ? sess.getBoundingClientRect() : null;
      const cr = scroll ? scroll.getBoundingClientRect() : null;
      const seatR = seat ? seat.getBoundingClientRect() : null;
      const padBottom = body ? parseFloat(getComputedStyle(body).paddingBottom || '0') : 0;
      return {
        rightBodyClientH: body ? body.clientHeight : 0,
        rightBodyScrollH: body ? body.scrollHeight : 0,
        rightBodyScrollTop: body ? body.scrollTop : 0,
        rightBodyBottom: br ? br.bottom : 0,
        padBottom,
        sessionBottom: sr ? sr.bottom : 0,
        sessionHeight: sr ? sr.height : 0,
        convScrollClientH: scroll ? scroll.clientHeight : 0,
        convScrollScrollH: scroll ? scroll.scrollHeight : 0,
        convScrollTop: scroll ? scroll.scrollTop : 0,
        wheelX: cr ? Math.round(cr.left + cr.width / 2) : 0,
        wheelY: cr && seatR ? Math.round((Math.max(br ? br.top : 0, cr.top) + Math.min(seatR.top, br ? br.bottom : seatR.top)) / 2) : 0,
        seatTop: seatR ? seatR.top : 0,
        seatBottom: seatR ? seatR.bottom : 0,
        menuClientH: menu ? menu.clientHeight : 0,
        menuScrollH: menu ? menu.scrollHeight : 0,
        menuItemH: item ? item.getBoundingClientRect().height : 0,
      };
    })()`;

    const initial = await ctx.evaluate(layoutProbe);
    const gap = Math.abs((initial.rightBodyBottom - initial.padBottom) - initial.sessionBottom);
    check('[嵌入布局] 会话区撑满右栏（下方无多余留白）且输入框落在右栏可视区内',
      initial.sessionHeight > 300 && gap <= 2
      && initial.seatBottom <= initial.rightBodyBottom + 1 && initial.seatTop >= 0,
      JSON.stringify({ gap, sessionHeight: initial.sessionHeight, seatBottom: initial.seatBottom, rightBodyBottom: initial.rightBodyBottom }));
    check('[嵌入布局] 内层滚动容器拿到受限高度（可滚）、外层不再跟着溢出',
      initial.convScrollScrollH > initial.convScrollClientH + 200
      && initial.rightBodyScrollH <= initial.rightBodyClientH + 1,
      JSON.stringify({ conv: [initial.convScrollClientH, initial.convScrollScrollH], body: [initial.rightBodyClientH, initial.rightBodyScrollH] }));

    for (let i = 0; i < 3; i += 1) {
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: initial.wheelX, y: initial.wheelY, deltaX: 0, deltaY: 360,
      });
      await ctx.sleep(80);
    }
    await ctx.sleep(150);
    const afterWheel = await ctx.evaluate(layoutProbe);
    check('[嵌入布局] 鼠标滚轮落在对话正文时驱动内层滚动，外层保持不动',
      afterWheel.convScrollTop > 0 && afterWheel.rightBodyScrollTop === 0,
      JSON.stringify({ convScrollTop: afterWheel.convScrollTop, rightBodyScrollTop: afterWheel.rightBodyScrollTop }));

    await ctx.evaluate(OPEN_HISTORY);
    await ctx.sleep(300);
    const withMenu = await ctx.evaluate(layoutProbe);
    check('[嵌入布局] 长对话下展开「上一段会话」不被压扁且菜单自身可滚',
      withMenu.menuItemH > 0
      && withMenu.menuClientH >= withMenu.menuItemH * 3 - 2
      && withMenu.menuScrollH > withMenu.menuClientH,
      JSON.stringify({ menuClientH: withMenu.menuClientH, menuScrollH: withMenu.menuScrollH, menuItemH: withMenu.menuItemH }));

    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 560, deviceScaleFactor: 1, mobile: false,
    });
    await ctx.sleep(350);
    const shortViewport = await ctx.evaluate(layoutProbe);
    check('[嵌入布局] 矮视口（1440×560）展开 10 条菜单时仍多行可读且输入框不被裁出右栏',
      shortViewport.menuItemH > 0
      && shortViewport.menuClientH >= shortViewport.menuItemH * 2 - 2
      && shortViewport.seatBottom <= shortViewport.rightBodyBottom + 1,
      JSON.stringify({
        menuClientH: shortViewport.menuClientH, menuItemH: shortViewport.menuItemH,
        seatBottom: shortViewport.seatBottom, rightBodyBottom: shortViewport.rightBodyBottom,
      }));

    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 960, deviceScaleFactor: 1, mobile: false,
    });
    await ctx.sleep(250);
    await ctx.evaluate(`document.querySelector('[data-proto="tab-quiz"]').click()`);
    await ctx.sleep(250);
    const quizTab = await ctx.evaluate(`(() => {
      const rb = document.querySelector('.smb-right__body');
      const cs = rb ? getComputedStyle(rb) : null;
      return { hasAskBody: !!document.querySelector('.smb-askbody'), overflowY: cs ? cs.overflowY : null };
    })()`);
    check('[嵌入布局] 切回「题目」tab 后右栏正文恢复原生滚动，不受 :has 规则影响',
      !quizTab.hasAskBody && quizTab.overflowY === 'auto',
      JSON.stringify(quizTab));

    return { initial, afterWheel, withMenu, shortViewport, quizTab };
  });
} catch (error) {
  check('内嵌布局与滚轮回归场景跑完了', false, String(error));
}

// 新交互用真实 React 验：原有 mini-react 会整树重建，不能验证选区保持。
try {
  const { root, workspace } = makeWorkspace();
  const lessonPath = path.join(workspace, '.learning/subjects/demo/lessons/1-变量.md');
  const original = fs.readFileSync(lessonPath, 'utf8');
  const code = Array.from({ length: 125 }, (_, i) => i === 111
    ? 'client.query_points({ limit: 2 });' : 'const value' + i + ' = ' + i + ';');
  fs.writeFileSync(lessonPath, original + '\n```js\n' + code.join('\n')
    + '\n```\n\n`query_points` 接收查询参数，`missing_method` 不在代码中，重复对照 `query_points`。\n'
    + '\n- 列表里调用 `query_points`\n\n| 方法 | 说明 |\n| --- | --- |\n| `query_points` | 查询 |\n');
  fixture = buildFixture(root, readLibrary({ workspace }));

  await session.scene('manual-quote-real-react', async (ctx) => {
    await openLesson(ctx);
    check('[手动引用] 没有选区时不显示提问入口', (await ctx.evaluate(CHIP_PROBE)).floatChip === null);
    const target = await ctx.evaluate(SELECT_TARGET);
    const release = await ctx.evaluate(`(() => {
      const doc = document.querySelector('.smb-doc');
      const r = doc.getBoundingClientRect();
      const y = ${target.to.y};
      const x = Math.floor(r.left - 6);
      return { x, y, outside: !doc.contains(document.elementFromPoint(x, y)) };
    })()`);
    check('[手动引用] 模拟在正文外松手', release.outside, JSON.stringify(release));
    await dragSelect(session, target, release);
    const plain = await ctx.evaluate(CHIP_PROBE);
    const selection = await ctx.evaluate('String(window.getSelection())');
    check('[手动引用] 拖到正文外松手仍显示入口，普通划选不建会话、原文仍可复制',
      plain.chipCount === 0 && !plain.panelChip && plain.floatChip === '就这段问一句'
      && selection.trim().length >= 4 && await ctx.evaluate('window.__QA.calls.length') === 0);
    const nativeMenu = await ctx.evaluate(`document.querySelector('article.smb-doc').dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    check('[手动引用] 系统右键菜单可用', nativeMenu);
    const edge = await ctx.evaluate(`(() => { const r = document.querySelector('[data-proto="qa-chip"]').getBoundingClientRect();
      return { x: Math.round(r.left + 6), y: Math.round(r.top + r.height / 2) }; })()`);
    await clickAt(session, edge);
    await ctx.sleep(650);
    const added = await ctx.evaluate(CHIP_PROBE);
    check('[手动引用] 明确添加才打开问答并导入所选原文',
      added.chipCount === 1 && added.serialized[0].includes(selection.trim()), JSON.stringify(added));
    await ctx.evaluate(`(() => { const at = window.__DRAFT.detect.length;
      if (!window.__DRAFT.insertText('我手写的问题', {start: at, end: at, draftRev: window.__DRAFT.rev})) throw new Error('夹具没有成功输入问题'); })()`);
    const before = await ctx.evaluate(CHIP_PROBE);
    const other = await ctx.evaluate(selectTargetIn('小结', 30));
    await dragSelect(session, other);
    const after = await ctx.evaluate(CHIP_PROBE);
    check('[手动引用] 问答已打开时复制其他正文也不替换引用或草稿',
      after.chips[0].ref === before.chips[0].ref && after.draftText === before.draftText);
    await ctx.evaluate(`window.getSelection().removeAllRanges()`);
    await ctx.sleep(150);
    const cleared = await ctx.evaluate(CHIP_PROBE);
    check('[手动引用] 清除选区后隐藏入口，保留原引用', cleared.floatChip === null && cleared.chips[0].ref === before.chips[0].ref);
    const again = await ctx.evaluate(selectTargetIn('小结', 30));
    await dragSelect(session, again);
    const focused = await ctx.evaluate(`(() => {
      const button = document.querySelector('[data-proto="qa-chip"]');
      button.focus({ preventScroll: true });
      return document.activeElement === button;
    })()`);
    check('[手动引用] 划选入口支持键盘焦点', focused);
    await session.send('Input.dispatchKeyEvent', {type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32});
    await session.send('Input.dispatchKeyEvent', {type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
    await ctx.sleep(250);
    const appended = await ctx.evaluate(CHIP_PROBE);
    check('[手动引用] 明确追加引用保留已写问题，问答保持展开',
      appended.embedded && appended.chipCount === 2 && appended.chips[0].ref === before.chips[0].ref
      && appended.draftText.includes('我手写的问题') && appended.serialized[1]?.includes(again.text.trim()), JSON.stringify(appended));
  });

  await session.scene('code-explanation-real-react', async (ctx) => {
    await openLesson(ctx);
    await ctx.evaluate(`document.querySelector('[data-proto="code-reference"]').scrollIntoView({block:'center',behavior:'instant'})`);
    const before = await ctx.evaluate(`(() => {
      const body = document.querySelector('.smb-center__body');
      return { scroll: body.scrollTop, height: body.scrollHeight,
        row: document.querySelector('.smb-table-wrap').getBoundingClientRect().top };
    })()`);
    await ctx.evaluate(`document.querySelectorAll('p [data-proto="code-reference"]')[1].click()`);
    const peek = await ctx.evaluate(`(() => {
      const el = document.querySelector('[data-proto="code-peek"]');
      const body = document.querySelector('.smb-center__body');
      const refs = [...document.querySelectorAll('[data-proto="code-reference"]')];
      const number = document.querySelector('.smb-code__ln--match');
      const code = document.querySelector('.smb-code__line--match');
      const marker = getComputedStyle(number, '::after');
      const glyph = document.createRange();
      glyph.setStart(code.firstChild, 0);
      glyph.setEnd(code.firstChild, 1);
      const gutter = number.getBoundingClientRect();
      const markerLeft = gutter.left + parseFloat(marker.left);
      const markerRight = markerLeft + parseFloat(marker.width);
      return { text: el?.textContent, hosts: refs.map(ref => ref.closest('p, li, td')?.tagName),
        marks: el?.querySelectorAll('mark').length, line: !!el?.querySelector('[data-no="112"]'),
        original: document.querySelectorAll('.smb-code__line--match').length,
        markerInGap: gutter.right < markerLeft && markerRight < code.closest('pre').getBoundingClientRect().left
          && markerRight < glyph.getBoundingClientRect().left
          && gutter.top === code.getBoundingClientRect().top,
        scroll: body.scrollTop, height: body.scrollHeight,
        row: document.querySelector('.smb-table-wrap').getBoundingClientRect().top,
        expanded: refs.map(ref => ref.getAttribute('aria-expanded')),
        underline: getComputedStyle(refs[1].querySelector('code')).textDecorationStyle };
    })()`);
    check('[代码对照] 段落、列表和表格只给匹配的名称提供入口，预览显示原行号和高亮',
      JSON.stringify(peek.hosts) === JSON.stringify(['P', 'P', 'LI', 'TD'])
      && peek.marks === 1 && peek.line && peek.original === 1 && peek.underline === 'solid'
      && peek.text.includes('query_points({ limit: 2 })'), JSON.stringify(peek));
    check('[代码对照] 匹配行强调线位于行号与首字符之间', peek.markerInGap, JSON.stringify(peek));
    check('[代码对照] 只有点击的那一处展开，预览不推动正文',
      peek.expanded.join(',') === 'false,true,false,false'
      && peek.scroll === before.scroll && peek.height === before.height && peek.row === before.row, JSON.stringify({ before, peek }));
    await ctx.evaluate(`(() => {
      const jump = document.querySelector('[data-proto="code-peek"] button');
      jump.focus();
      jump.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
      });
    })()`);
    await session.send('Input.dispatchKeyEvent', {type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await session.send('Input.dispatchKeyEvent', {type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    check('[代码对照] Esc 关闭浮窗、撤销高亮并把焦点还给第二个同名词', await ctx.evaluate(`
      !document.querySelector('.smb-code-match, [data-proto="code-peek"]')
      && document.activeElement === document.querySelectorAll('p [data-proto="code-reference"]')[1]`));

    await ctx.evaluate(`document.querySelector('li [data-proto="code-reference"]').click()`);
    await clickAt(session, { x: 10, y: 10 });
    check('[代码对照] 点浮窗外关闭预览', await ctx.evaluate(`!document.querySelector('[data-proto="code-peek"]')`));

    await ctx.evaluate(`document.querySelector('td [data-proto="code-reference"]').click()`);
    await ctx.evaluate(`document.querySelector('[data-proto="code-peek"] button').click()`);
    check('[代码对照] 查看完整代码会关闭浮窗，并聚焦原代码的匹配行', await ctx.evaluate(`
      !document.querySelector('[data-proto="code-peek"]')
      && document.activeElement.matches('.smb-code__line--match')
      && document.activeElement.textContent.includes('query_points({ limit: 2 })')`));
    return peek;
  });
  await session.scene('code-explanation-narrow-dark', async (ctx) => {
    await session.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 900, deviceScaleFactor: 1, mobile: false });
    await openLesson(ctx);
    await ctx.evaluate(`document.body.setAttribute('data-ds-dark-theme', '');
      document.querySelector('[data-proto="code-reference"]').scrollIntoView({block:'center',behavior:'instant'});
      document.querySelector('[data-proto="code-reference"]').click();`);
    await ctx.sleep(150);
    const result = await ctx.evaluate(`(() => {
      const el = document.querySelector('[data-proto="code-peek"]'); const r = el.getBoundingClientRect();
      return { left:r.left, right:r.right, top:r.top, bottom:r.bottom, width:innerWidth, height:innerHeight,
        pageOverflow:document.documentElement.scrollWidth - innerWidth,
        text:el.querySelector('mark').textContent };
    })()`);
    check('[代码对照] 窄屏暗色中片段完整留在视口内、不撑宽页面',
      result.left >= 0 && result.right <= result.width && result.top >= 0 && result.bottom <= result.height
      && result.pageOverflow === 0 && result.text === 'query_points', JSON.stringify(result));
    return result;
  });
} catch (error) {
  check('真实 React 的手动引用与代码对照回归跑完', false, String(error));
}

console.log(failures ? `\n${failures} 条失败` : '\n全部通过');
await finishSuite(session, { suite: 'ask-session', failed: failures });
for (const dir of TEMPS) fs.rmSync(dir, { recursive: true, force: true });
