/* 出站地址段策略（CR-T5-002 / issue #356）：
   ────────────────────────────────────────────────────────────────────────
   核验工具默认拒环回 / 私网 / 链路本地 / 云元数据等非公网目标；字面 IP 与「域名
   解析后 IP」两条路径都过同一套判据；白名单是唯一显式放行入口。

   本套件**不连真实外部网络**：域名一律用可注入解析器打桩；公网样例用文档保留段
   （TEST-NET-3 / 2001:db8::，不可路由）。临时目录走 `os.tmpdir()`，不读真实学生
   工作区。判据尽量是纯函数，断言直接打在 `lib/reach/transport.ts` 导出的 helper 上。 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { loadCore } from './fixtures/tools.mjs';

const transport = await loadCore('lib/reach/transport.ts');
const { blockedSegmentOf, parseEgressAllowlist, checkEgressTarget } = transport;

/* 文档保留地址：不会路由到任何真实主机，只用来当「公网」样例。 */
const PUBLIC_V4 = '203.0.113.10';
const PUBLIC_V6 = '2001:db8::1';

const stubResolve = (addresses) => async () => addresses;
const EMPTY = new Set();

/* ── 纯判据：被拒段分类 ────────────────────────────────────────────────── */

test('被拒段：环回 / 链路本地 / 元数据 / 私网 / 未指定 / 组播 / 广播 都能归类', () => {
  const blocked = [
    '127.0.0.1', '127.255.255.255', '::1',
    '169.254.169.254', '169.254.1.20', 'fe80::1', 'fe80::1%eth0',
    '10.0.0.5', '172.16.0.2', '172.31.9.9', '192.168.3.7',
    'fc00::1', 'fd00::abcd',
    '0.0.0.0', '224.0.0.1', '239.1.2.3', 'ff02::1', '255.255.255.255',
    // IPv4 映射的 IPv6：内嵌 v4 落哪个段就归哪个段
    '::ffff:127.0.0.1', '::ffff:10.0.0.5',
  ];
  for (const ip of blocked) {
    assert.notEqual(blockedSegmentOf(ip), null, `应当被判为非公网：${ip}`);
  }
});

test('被拒段之外：文档保留的公网样例不归入任何拒段', () => {
  assert.equal(blockedSegmentOf(PUBLIC_V4), null);
  assert.equal(blockedSegmentOf(PUBLIC_V6), null);
  // 172.32.x 已在 172.16/12 之外，是公网范围；172.15 同样在外。
  assert.equal(blockedSegmentOf('172.32.0.1'), null);
  assert.equal(blockedSegmentOf('172.15.255.255'), null);
});

/* ── 字面 IP 路径：默认拒绝 ────────────────────────────────────────────── */

test('字面 IP 负例：命中拒段一律 fail-closed 拒绝', async () => {
  const cases = [
    '127.0.0.1', '::1', '169.254.169.254',
    '10.0.0.5', '172.16.0.2', '192.168.1.10',
    '0.0.0.0', '::ffff:127.0.0.1',
  ];
  for (const host of cases) {
    const verdict = await checkEgressTarget(host, EMPTY);
    assert.equal(verdict.allowed, false, `${host} 应当被拒`);
    if (verdict.allowed === false) {
      assert.match(verdict.note, /出站策略拒绝/);
    }
  }
});

/* ── 域名解析后 IP 路径：解析结果再过一遍判据 ──────────────────────────── */

test('域名解析到环回：按解析后的 IP 拒绝', async () => {
  const verdict = await checkEgressTarget('loopback.local', EMPTY, stubResolve(['127.0.0.1']));
  assert.equal(verdict.allowed, false);
});

test('域名解析到私网段：按解析后的 IP 拒绝', async () => {
  const verdict = await checkEgressTarget('intra.local', EMPTY, stubResolve(['10.0.0.5']));
  assert.equal(verdict.allowed, false);
});

test('域名解析结果里只要有一个落拒段：整目标拒绝（不全绿才算过）', async () => {
  const verdict = await checkEgressTarget('mixed.local', EMPTY, stubResolve([PUBLIC_V4, '127.0.0.2']));
  assert.equal(verdict.allowed, false);
});

test('fail-closed：解析器抛错 / 空结果 / 回来的不是规范 IP，都拒', async () => {
  const boom = async () => { throw new Error('lookup failed'); };
  const err = await checkEgressTarget('broken.local', EMPTY, boom);
  assert.equal(err.allowed, false);
  if (!err.allowed) assert.equal(err.note, 'DNS 解析不了');

  const empty = await checkEgressTarget('empty.local', EMPTY, stubResolve([]));
  assert.equal(empty.allowed, false);

  const garbage = await checkEgressTarget('junk.local', EMPTY, stubResolve(['not-an-ip']));
  assert.equal(garbage.allowed, false);
});

/* ── 正例：公网放行 ───────────────────────────────────────────────────── */

test('公网字面 IP 放行，直连不替换主机', async () => {
  const verdict = await checkEgressTarget(PUBLIC_V4, EMPTY);
  assert.equal(verdict.allowed, true);
  if (verdict.allowed) assert.equal(verdict.connectIp, null);
});

test('公网域名（打桩解析到公网 IP）放行，并回传校验过的 IP 供直连建连', async () => {
  const verdict = await checkEgressTarget('public.example', EMPTY, stubResolve([PUBLIC_V4, PUBLIC_V6]));
  assert.equal(verdict.allowed, true);
  // 直连分支用校验通过的 IP 建连，Host / SNI 仍保持原 hostname（见 transport 内注释）。
  if (verdict.allowed) assert.equal(verdict.connectIp, PUBLIC_V4);
});

/* ── 显式白名单：唯一放行入口，默认空 ──────────────────────────────────── */

test('白名单 CIDR：覆盖到的私网字面 IP 放行', async () => {
  const allow = parseEgressAllowlist('10.0.0.0/8');
  const verdict = await checkEgressTarget('10.0.0.5', allow);
  assert.equal(verdict.allowed, true);
});

test('白名单主机名：命中的域名即使解析到私网也放行', async () => {
  const allow = parseEgressAllowlist('school.intra');
  const verdict = await checkEgressTarget('school.intra', allow, stubResolve(['10.0.0.5']));
  assert.equal(verdict.allowed, true);
});

test('白名单精确 IP：逐条匹配放行', async () => {
  const allow = parseEgressAllowlist('192.168.1.10');
  const verdict = await checkEgressTarget('192.168.1.10', allow);
  assert.equal(verdict.allowed, true);
});

test('默认空白名单：私网目标仍然拒绝（白名单改变不了默认拒绝）', async () => {
  const verdict = await checkEgressTarget('10.0.0.5', EMPTY);
  assert.equal(verdict.allowed, false);
});

/* ── 拒绝话术：不回显内部拓扑细节 ──────────────────────────────────────── */

test('拒绝 note 不回显目标 IP / 主机名，只给可照做的建议', async () => {
  const verdict = await checkEgressTarget('10.0.0.5', EMPTY);
  assert.equal(verdict.allowed, false);
  if (!verdict.allowed) {
    assert.doesNotMatch(verdict.note, /10\.0\.0\.5/);
    assert.doesNotMatch(verdict.note, /169\.254/);
    assert.match(verdict.note, /换成公网可访问的来源|白名单/);
  }
});

/* ── 白名单解析 ───────────────────────────────────────────────────────── */

test('parseEgressAllowlist：逗号 / 空白分隔、小写归一、空值丢弃', () => {
  assert.deepEqual([...parseEgressAllowlist(undefined)], []);
  assert.deepEqual([...parseEgressAllowlist('')], []);
  const allow = parseEgressAllowlist('10.0.0.0/8, 192.168.0.0/16  School.Intra');
  assert.deepEqual([...allow].sort(), ['10.0.0.0/8', '192.168.0.0/16', 'school.intra']);
});

/* ── TOCTOU 现状登记（不 skip、不假装已彻底消除） ──────────────────────── */

test('TOCTOU 现状：直连分支已用校验过的 IP 建连；代理分支残留窗口如实登记', async () => {
  // 直连：解析→判据通过后回传 connectIp，建连阶段不再经本机 DNS 二次解析，重绑定
  // 窗口压到最小（见上一条「公网域名」断言 connectIp）。
  const direct = await checkEgressTarget('public.example', EMPTY, stubResolve([PUBLIC_V4]));
  assert.equal(direct.allowed, true);

  // 代理（CONNECT 隧道）分支：本工具只能在本进程内校验原始 hostname / 解析后 IP；
  // 代理自身会再解析一次目标域名，那一段重绑定窗口不在本进程可控范围。这是已知
  // 残留，记入 issue #356 策略 §3 与 PR 遗留风险，不在本套件里用 skip 掩盖。
  const proxied = await checkEgressTarget('10.0.0.5', EMPTY, stubResolve(['10.0.0.5']));
  assert.equal(proxied.allowed, false);
});
