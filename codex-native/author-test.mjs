import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {course} from './examples/ros2/course.mjs';
import {load, makeWorkspace, prepare, resolve, slug, summary} from './examples/ros2/prepare.mjs';

const {init,publish,subjectPath,check} = await load('author.mjs');
const ws = makeWorkspace();
const c = resolve(ws);
const draft = subjectPath(c,slug,true);
const target = subjectPath(c,slug);
for (const bad of [{id:'../x'}, {prerequisites:'bad'}, {prerequisites:['unknown']}, {title:' '}]) {
  const input = structuredClone(course);
  Object.assign(input.nodes[0],bad);
  assert.throws(() => init(c,input));
  assert(!fs.existsSync(draft));
}
prepare(ws);
const snapshot = dir => fs.readdirSync(dir,{recursive:true,withFileTypes:true})
  .filter(f => f.isFile()).map(f => {
    const file = path.join(f.parentPath,f.name);
    return [path.relative(dir,file),fs.readFileSync(file)];
  }).sort(([a],[b]) => a.localeCompare(b));
const before = snapshot(draft);
const rename = fs.renameSync, copy = fs.copyFileSync;
let count = 0, failCommit = false;
try {
  fs.renameSync = (src,dst) => {
    if (src === draft || failCommit) throw Object.assign(Error('locked'), {
      code: process.platform === 'win32' ? 'EPERM' : 'EXDEV',
    });
    return rename(src,dst);
  };
  fs.copyFileSync = (src,...rest) => {
    if (src.startsWith(draft+path.sep) && ++count === 2) throw Object.assign(Error('disk full'), {code:'ENOSPC'});
    return copy(src,...rest);
  };
  assert.throws(() => publish(c,slug), /重试 publish .*disk full/);
  assert.equal(count,2);
  fs.copyFileSync = copy;
  const unchanged = async () => {
    assert.deepEqual(snapshot(draft),before);
    assert(!fs.existsSync(target));
    assert.deepEqual((await summary(c)).subjects,[]);
  };
  await unchanged();
  failCommit = true;
  assert.throws(() => publish(c,slug), /重试 publish .*locked/);
  await unchanged();
  failCommit = false;
  const result = publish(c,slug);
  assert.equal(result.retainedDraft,draft);
  assert.equal(result.mode,'verified-copy');
  assert.equal(result.questions,9);
  assert.equal(result.labs,2);
  assert.deepEqual(check(target).issues,[]);
  assert.deepEqual(snapshot(target),before);
  assert.deepEqual((await summary(c)).subjects.map(s=>s.slug),[slug]);
  fs.writeFileSync(path.join(target,'other-client.txt'),'preserve',{flag:'wx'});
  assert.throws(() => publish(c,slug),/拒绝覆盖/);
  assert.equal(fs.readFileSync(path.join(target,'other-client.txt'),'utf8'),'preserve');
} finally {
  fs.renameSync = rename;
  fs.copyFileSync = copy;
}
console.log('OK invalid curriculum, ROS 2 example, interrupted copy, locked commit, retry and collision');
