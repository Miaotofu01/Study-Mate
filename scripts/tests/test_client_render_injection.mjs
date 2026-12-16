/* 阅读端渲染注入面（CR-T4-001 链接 scheme 白名单 / CR-T4-002 SVG 清洗）· L0
   ────────────────────────────────────────────────────────────────────────────────
   与 `test_client_related.mjs` 同一套加载姿势：`lib/client.js` 零构建、不导出，只往
   `window.__ModuleLoader__` 登记工厂；这里用 `fixtures/client_harness.mjs` 的共享加载器
   把头文件跑一遍，再从 `__studymate_client_internals` 钩子取工厂闭包里的纯判据。

   覆盖两件事：
     · 链接：`safeHref` 白名单——危险 scheme（`javascript:` / `data:` / `vbscript:` /
       `file:`）与各种绕过变体（大小写混写、前导空白/制表/换行、内嵌控制字符、HTML 实体
       编码、零宽字符、冒号实体）一律拒绝；相对路径、`#` 锚点、`http/https`、`mailto`、
       协议相对与中文/空格路径不误拒。
     · SVG：标签 / 属性白名单判据——`script`、`foreignObject`、外部 `use`、`on*` 事件属性、
       危险协议的 `href`/`xlink:href`/`src` 判否；静态图形标签与普通呈现属性判是。

   边界说明：真正的 DOMParser 清洗路径（`sanitizeSvgMarkup`）只在浏览器 DOM 里跑；
   Node 套件拿不到 `document` / `DOMParser`，这里只断纯判据与降级边界，不造假 DOM。
   夹具现造现弃，不读任何真实学生工作区。 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { clientInternals } from './fixtures/client_harness.mjs';

const { safeHref, normalizeHref, svgTagAllowed, svgAttrAllowed, sanitizeSvgMarkup } = clientInternals();

/* ── CR-T4-001：危险 scheme 与绕过变体必须拒绝（返回 null，不产生可执行 href） ── */

const DANGEROUS_HREFS = [
  ['javascript: 直写', 'javascript:alert(1)'],
  ['大小写混写', 'JaVaScRiPt:alert(1)'],
  ['前导 tab / 换行 / 空白', '\t\n javascript:alert(1)'],
  ['数字 HTML 实体编码（j = &#106;）', '&#106;avascript:alert(1)'],
  ['十六进制 HTML 实体编码（j = &#x6a;）', '&#x6a;avascript:alert(1)'],
  ['data: 协议', 'data:text/html,<script>alert(1)</script>'],
  ['vbscript: 协议', 'vbscript:msgbox(1)'],
  ['file: 协议', 'file:///C:/Windows/x'],
  ['内嵌 NUL 控制字符', 'java\x00script:alert(1)'],
  ['零宽字符前缀', '\u200Bjavascript:alert(1)'],
  ['冒号实体写法（&colon;）', 'javascript&colon;alert(1)'],
];

for (const [label, href] of DANGEROUS_HREFS) {
  test(`safeHref 拒绝危险 scheme：${label}`, () => {
    assert.equal(safeHref(href), null, `${label} 不应落地为 href`);
  });
}

test('被拒绝的链接不回显原始可疑串到任何属性（safeHref 只给 null，不回传原文）', () => {
  for (const [, href] of DANGEROUS_HREFS) {
    assert.notEqual(safeHref(href), href);
  }
});

/* ── CR-T4-001：现有合法用法必须继续可用（回归正例，不误拒） ── */

const SAFE_HREFS = [
  ['站内相对路径', 'lessons/0004-cpp.float'],
  ['当前目录相对', './note.md'],
  ['上级相对路径', '../assets/pic.png'],
  ['页内锚点', '#小结'],
  ['https 外链', 'https://oi-wiki.org/lang/branch/'],
  ['http 外链', 'http://example.com/x'],
  ['mailto', 'mailto:someone@example.com'],
  ['协议相对 //', '//cdn.example.com/a.png'],
  ['中文与空格路径', '课件 目录/标题.md'],
  ['中文锚点', '#中文锚点'],
];

for (const [label, href] of SAFE_HREFS) {
  test(`safeHref 放行合法链接：${label}`, () => {
    assert.equal(safeHref(href), href, `${label} 应当保持原样落地`);
  });
}

test('safeHref 放行时保留原始大小写与编码（不二次改写 href）', () => {
  assert.equal(safeHref('HTTPS://Example.COM/A?B=1'), 'HTTPS://Example.COM/A?B=1');
});

/* ── 规范化：去空白/控制字符、解实体、scheme 小写 ── */

test('normalizeHref：解实体、剥控制字符、scheme 部分小写', () => {
  assert.equal(normalizeHref('  &#106;AVAscript:X '), 'javascript:x');
  assert.equal(normalizeHref('java\tscript:Z'), 'javascript:z');
});

/* ── CR-T4-002：SVG 标签白名单 ── */

test('SVG 白名单：脚本 / 容器 / 动画 / 外部引用类标签一律摘除', () => {
  for (const name of ['script', 'foreignobject', 'iframe', 'object', 'embed', 'applet', 'audio', 'video', 'animate', 'animatemotion', 'animatetransform', 'set', 'meta', 'link']) {
    assert.equal(svgTagAllowed(name), false, `<${name}> 不应出现在清洗后的 SVG 里`);
  }
});

test('SVG 白名单：静态图形与文本相关标签保留', () => {
  for (const name of ['svg', 'g', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse', 'text', 'tspan', 'defs', 'title', 'desc', 'stop', 'use', 'marker', 'mask', 'pattern', 'symbol']) {
    assert.equal(svgTagAllowed(name), true, `<${name}> 应当保留`);
  }
});

/* ── CR-T4-002：SVG 属性白名单 ── */

test('SVG 属性：所有 on* 事件属性剥离', () => {
  for (const name of ['onload', 'onerror', 'onclick', 'onmouseover', 'onenter']) {
    assert.equal(svgAttrAllowed(name, 'alert(1)'), false, `${name} 事件属性应当剥离`);
  }
});

test('SVG 属性：危险协议的 href / xlink:href / src / action 剥离', () => {
  const dangerous = [
    ['href', 'javascript:alert(1)'],
    ['xlink:href', 'javascript:alert(1)'],
    ['src', 'data:text/html,<script>alert(1)</script>'],
    ['action', 'vbscript:msgbox(1)'],
    ['href', 'file:///C:/x'],
  ];
  for (const [name, value] of dangerous) {
    assert.equal(svgAttrAllowed(name, value), false, `${name}="${value}" 应当剥离`);
  }
});

test('SVG 属性：页内片段引用保留，普通呈现属性保留', () => {
  assert.equal(svgAttrAllowed('href', '#part1'), true);
  assert.equal(svgAttrAllowed('xlink:href', '#part1'), true);
  for (const [name, value] of [['viewBox', '0 0 18 18'], ['fill', 'none'], ['stroke', 'currentColor'], ['d', 'M9 3.2 15.2 6'], ['width', '18'], ['height', '18'], ['class', 'icon']]) {
    assert.equal(svgAttrAllowed(name, value), true, `${name} 应当保留`);
  }
});

/* ── 载荷级对照：恶意 SVG 被清，合法图标保留 ── */

test('恶意 SVG 载荷：脚本 / 内联事件 / javascript: 链接 / 外部 use 全部判否', () => {
  const payload = '<svg onload="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)"><foreignObject><use href="https://evil.example/x"></use></foreignObject></a></svg>';
  assert.match(payload, /<script>/);
  assert.equal(svgTagAllowed('script'), false);
  assert.equal(svgTagAllowed('foreignobject'), false);
  assert.equal(svgAttrAllowed('onload', 'alert(1)'), false);
  assert.equal(svgAttrAllowed('href', 'javascript:alert(3)'), false);
  assert.equal(svgAttrAllowed('href', 'https://evil.example/x'), false);
});

test('合法 SVG 图标：根 / 路径标签与呈现属性全部判是', () => {
  const icon = '<svg viewBox="0 0 18 18" fill="none"><path d="M9 3.2 15.2 6 9 8.8 2.8 6 9 3.2Z" stroke="currentColor" stroke-width="1.3"/></svg>';
  assert.match(icon, /<path /);
  assert.equal(svgTagAllowed('svg'), true);
  assert.equal(svgTagAllowed('path'), true);
  assert.equal(svgAttrAllowed('viewBox', '0 0 18 18'), true);
  assert.equal(svgAttrAllowed('d', 'M9 3.2 15.2 6 9 8.8 2.8 6 9 3.2Z'), true);
  assert.equal(svgAttrAllowed('stroke', 'currentColor'), true);
});

/* ── 降级边界：Node 环境拿不到 DOM 时，清洗函数不抛、返回空串 ── */

test('sanitizeSvgMarkup：无浏览器 DOM 时不抛异常，返回空串（浏览器侧由套件覆盖）', () => {
  assert.doesNotThrow(() => { sanitizeSvgMarkup('<svg></svg>'); });
  assert.equal(sanitizeSvgMarkup('<svg onload="alert(1)"></svg>'), '');
});
