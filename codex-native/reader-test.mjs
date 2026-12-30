import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import vm from 'node:vm';
import {adaptBoot} from './reader-build.mjs';

// Exercise the delivered preload with a synthetic quote. The normal integration
// suite checks persistence and answers over HTTP; here we check UI handoff.
async function testQuestion(source) {
  const window = {}, requests = [], controls = new Map();
  vm.runInNewContext(source, {
    window, document: {},
    fetch: async (url, init) => {
      requests.push({url, body: JSON.parse(init.body)});
      return {ok: true, json: async () => ({id: '123456789abc'})};
    },
  });
  const React = {
    useState: value => [value, () => {}],
    useEffect() {},
    useRef: current => ({current}),
    createElement(tag, props) { controls.set(tag, props); },
  };
  let cleared = false;
  window.StudyMateCodexAsk({
    React, meta: {subject: '开关', node: '掩码'},
    store: {state: {occurrences: [{ref: 'lesson#1', clipboardText: 'fallback'}]}},
    source: {codec: {serialize: ref => ref + ' 引用原文'}},
    clearQuotes: () => { cleared = true; },
  });
  controls.get('textarea').onKeyDown({key: 'Enter', nativeEvent: {isComposing: true}});
  assert.equal(requests.length, 0);
  const save = controls.get('button').onClick;
  await Promise.all([save(), save()]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/codex/question');
  assert.match(requests[0].body.prompt, /开关 \/ 掩码[\s\S]*lesson#1 引用原文/);
  assert(cleared);
}

export async function testReader(out) {
  const files = name => path.join(out, name);
  const repo = path.join(import.meta.dirname, '../antigravity/studymate/sidecars/reader');
  for (const name of ['main.mjs', 'index.html', 'host.js']) {
    const delivered = files(name === 'main.mjs' ? 'sidecar.mjs' : name);
    assert(fs.readFileSync(path.join(repo, name)).equals(fs.readFileSync(delivered)), name);
  }
  const original = fs.readFileSync(path.join(repo, 'boot.js'), 'utf8');
  assert.match(adaptBoot(original.replaceAll('  ', '    ')), /window\.StudyMateCodexAsk/);
  assert.throws(() => adaptBoot(original.replaceAll('AntigravityAskBox', 'Other')), /接口已变化/);
  assert.doesNotMatch(fs.readFileSync(files('boot.js'), 'utf8'), /\.agent\.(startConversation|sendMessage)/);
  await testQuestion(fs.readFileSync(files('preload.js'), 'utf8'));

  const {serve} = await import(pathToFileURL(files('runtime.mjs')).href);
  const tmp = path.join(import.meta.dirname, '.tmp');
  fs.mkdirSync(tmp, {recursive: true});
  const base = fs.mkdtempSync(path.join(tmp, 'reader-test-'));
  const opened = [];
  const before = {...process.env};
  const contexts = ['A', 'B'].map(name => {
    const workspace = path.join(base, name + ' 课程');
    const notes = path.join(base, name + ' 笔记');
    fs.mkdirSync(path.join(workspace, '.learning/subjects'), {recursive: true});
    fs.mkdirSync(notes);
    return {workspace, notes};
  });
  try {
    // Missing workspaces fail at startup even if a real default library exists.
    await assert.rejects(serve({...contexts[0], workspace: path.join(base, 'missing')}), /学习工作区已变更/);
    for (const ctx of contexts) {
      const {server, origin, url} = await serve(ctx);
      opened.push(server);
      const gate = await fetch(url, {redirect: 'manual'});
      assert.equal(gate.status, 303);
      const cookie = gate.headers.get('set-cookie').split(';')[0];
      ctx.api = async route => {
        const result = await fetch(origin + '/api/studymate/' + route, {headers: {cookie}});
        assert.equal(result.status, 200);
        return result.json();
      };
    }
    const stores = await Promise.all(contexts.map(async ({workspace, api}, index) => {
      const other = contexts[1-index].workspace;
      const override = '?ws=' + encodeURIComponent(other);
      const library = await api('library' + override);
      assert.equal(library.workspace, workspace);
      assert.equal((await api('poll-version' + override)).workspace, workspace);
      return (await api('notes' + override)).storeId;
    }));
    assert(stores.every(Boolean));
    assert.notEqual(...stores);
    for (const key of ['DSH_HOME', 'STUDYMATE_NOTES_HOME', 'STUDYMATE_WORKSPACE']) {
      assert.equal(process.env[key], before[key]);
    }
  } finally {
    await Promise.all(opened.map(server => {
      const done = once(server, 'close');
      server.close();
      server.closeAllConnections();
      return done;
    }));
  }
  console.log('OK reader contract, quoted local questions, startup failure and concurrent isolation');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await testReader(path.resolve(process.argv[2]));
