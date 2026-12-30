// A deliberately explicit installation gate. Never copy the simulated student's data.
import {prepare,resolve,tmp,slug,read,summary,load} from './prepare.mjs';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {pkg} from './prepare.mjs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
const [test,candidate,permission,flag,workspace,option,...extra]=process.argv.slice(3);
assert(flag==='--workspace'&&workspace&&path.isAbsolute(workspace),'请显式传入 --workspace <已初始化工作区的绝对路径>');
assert(!extra.length&&(option===undefined||option==='--resume-verified-draft'),'未知发布选项');
assert.equal(permission,'--publish-ros2-encoder');
for(const name of [test,candidate])assert.match(name,/^ros-[a-zA-Z0-9]+$/);
const sample=path.join(tmp,test);
const validated=path.join(tmp,candidate,'.learning/codex-drafts',slug);
const {check}=await load('author.mjs');
assert.deepEqual(check(validated,{fresh:true}).issues,[]);
const feedback=read(path.join(sample,'模拟反馈.md'));
for(const item of ['PASS speed 6/6','PASS repair matched=5 control=0','实验二复验'])assert(feedback.includes(item));
const c=resolve(workspace);
// Load the modules used to verify the published example before creating a draft.
const readers=[];
for(const base of [path.join(os.homedir(),'.dsh/profiles/desktop/node_modules/@yunmiao/studymate'),path.join(os.homedir(),'.gemini/config/plugins/studymate/sidecars/reader/engine')]){
  await import(pathToFileURL(path.join(base,'bin/typescript-runtime.mjs')).href);
  const {readLibrary}=await import(pathToFileURL(path.join(base,'lib/library.ts')).href);
  readers.push(readLibrary);
}

assert(!fs.existsSync(path.join(c.subjects,slug)));
const existing=path.join(c.workspace,'.learning/codex-drafts',slug);
const resume=option==='--resume-verified-draft';
assert.equal(fs.existsSync(existing),resume);
const other=(await summary(c)).subjects;
const memory=path.join(c.workspace,'.learning/MEMORY.yaml');
const oldMemory=fs.existsSync(memory)?read(memory):null;
const cli=(...args)=>execFileSync(process.execPath,['--disable-warning=ExperimentalWarning',path.join(pkg,'cli.mjs'),'--workspace',c.workspace,...args],{encoding:'utf8',windowsHide:true});
const fresh=resume?{dir:existing,cli,publish:()=>JSON.parse(cli('publish',slug)).published}:prepare(c.workspace);
assert.deepEqual(check(fresh.dir,{fresh:true}).issues,[]);
function snapshot(dir){
  return fs.readdirSync(dir,{recursive:true,withFileTypes:true})
  .filter(f=>f.isFile()).map(f=>{
    const file=path.join(f.parentPath,f.name);
    let text=read(file);
    if(f.name==='progress.yaml'||f.name==='subject.yaml'){
      const doc=JSON.parse(text);delete doc.updated_at;delete doc.created_at;text=JSON.stringify(doc);
    }
    return [path.relative(dir,file),text];
  }).sort(([a],[b])=>a.localeCompare(b));
}
const expected=snapshot(validated);
assert.deepEqual(snapshot(fresh.dir),expected);
const published=fresh.publish();
assert.deepEqual(snapshot(published),expected);
if(oldMemory!==null)assert.equal(read(memory),oldMemory);
const report=JSON.parse(fresh.cli('check',slug));
assert.deepEqual(report.issues,[]);
assert.deepEqual([report.lessons,report.questions,report.labs],[4,9,2]);
const after=await summary(c);
assert.deepEqual(after.subjects.filter(s=>s.slug!==slug),other);
for(const readLibrary of readers){
  const s=readLibrary({workspace:c.workspace}).subjects.find(s=>s.slug===slug);
  assert.equal(s.continue_node,'topic');
  assert.equal(s.nodes.length,4);
  assert(s.nodes.every(n=>n.tier==='未开始'&&!n.attempts.present));
  assert.equal(s.records.length+s.misconceptions.length,0);
  assert.equal(s.nodes.filter(n=>n.lab?.dir).length,2);
  assert.equal(s.nodes.reduce((total,n)=>total+Object.values(n.pool).flat().length,0),9);
}
console.log('VERIFIED shared publication',published,expected.length,'files',after.subjects.find(s=>s.slug===slug));
