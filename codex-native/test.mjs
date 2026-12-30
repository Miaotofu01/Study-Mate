import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
const {values: flags, positionals} = parseArgs({
  options: {locked: {type:'boolean'}, 'with-hosts': {type:'boolean'}},
  allowPositionals: true,
});
assert.equal(positionals.length, 1, 'Usage: node test.mjs <plugin directory> [--with-hosts] [--locked]');
assert(Number(process.versions.node.split('.')[0]) >= 24, 'Run with Node.js 24+');
const windows = process.platform === 'win32';
const locked = flags.locked;
if (locked) assert(windows, '--locked simulates Windows publication restrictions');
const here=path.dirname(fileURLToPath(import.meta.url));
const p=fs.realpathSync(path.resolve(positionals[0]));
const release=JSON.parse(fs.readFileSync(path.join(p,'release.json'),'utf8'));
const hosts = [];
if (flags['with-hosts']) {
  const dsh = path.join(os.homedir(), '.dsh/profiles/desktop/node_modules/@yunmiao/studymate');
  const ag = path.join(os.homedir(), '.gemini/config/plugins/studymate');
  for (const manifest of [path.join(dsh,'package.json'), path.join(ag,'plugin.json')]) {
    assert.equal(JSON.parse(fs.readFileSync(manifest,'utf8')).version, release.upstreamVersion, manifest);
  }
  hosts.push(dsh, path.join(ag, 'sidecars/reader/engine'));
}
const tmp=path.join(here,'.tmp');fs.mkdirSync(tmp,{recursive:true});
const ws=fs.realpathSync.native(fs.mkdtempSync(path.join(tmp,'test-学习 空间-')));
const testHome=path.join(ws,'home');
fs.mkdirSync(testHome);
// No personal workspace, global React override or login profile should be
// needed for the suite. Optional host imports still use the captured paths.
for (const key of ['HOME','USERPROFILE']) process.env[key]=testHome;
for (const key of ['STUDYMATE_WORKSPACE','LEARN_WORKSPACE','STUDYMATE_CONFIG',
  'STUDYMATE_NOTES_HOME','STUDYMATE_REACT_DIR','DSH_HOME']) delete process.env[key];
const load=(s)=>import(pathToFileURL(path.join(p,s)).href);
const {resolve,serve,summary,read}=await load('runtime.mjs');
const {init,check,publish}=await load('author.mjs');
const {pending,getQuestion,reply}=await load('inbox.mjs');
fs.mkdirSync(path.join(ws,'.learning','subjects'),{recursive:true});
const c=resolve(ws);
assert.equal(c.workspace,ws);
assert.equal(c.notes,ws);
assert(c.isolated);
if (windows) delete process.env.TMPDIR;
const sh=(await load('lab-shell.mjs')).prepareLabShell();
if (windows) assert.equal(process.env.TMPDIR,os.tmpdir().replaceAll('\\','/'));
function launch(exe, args, overrides = {}) {
  const result=spawnSync(exe,args,{
    cwd:ws, windowsHide:true, timeout:20000, encoding:'utf8', input:'',
    env:{...process.env, STUDYMATE_NODE:process.execPath, ...overrides},
  });
  assert.ifError(result.error);
  return result;
}
// Test the same installed Windows PowerShell used by the double-click entries.
// An execution policy that blocks local scripts must not be bypassed.
const ps = windows && path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
const script = path.join(p,windows?'sm.ps1':'sm.sh');
const shell = windows ? ps : sh;
const entry = windows ? ['-NoProfile','-File',script] : [script];
const args = ['--workspace',ws,'status'];
const ok = launch(shell,[...entry,...args]);
assert.equal(ok.status,0,ok.stderr);
assert.equal(JSON.parse(ok.stdout).workspace,ws);
assert.notEqual(launch(shell,[...entry,...args],{STUDYMATE_NODE:'relative-node'}).status,0);
const syntax=launch(sh,['-n',path.join(p,'sm.sh')]);
assert.equal(syntax.status,0,syntax.stderr);
for (const extras of [[],['--labs']]) {
  const blocked=launch(process.execPath,[path.join(p,'start.mjs'),'--workspace',ws,'reader',...extras]);
  assert.equal(blocked.status,1);
  assert.match(blocked.stderr,/终端/);
  assert.doesNotMatch(blocked.stdout+blocked.stderr,/\/enter\//);
}
console.log('OK portable launcher, spaced workspace, invalid runtime and non-TTY refusal');
const input={name:'二进制与掩码',slug:'mask-lab',goal:'能用与运算判断开关状态',project:'解码两位开关',mission:'# Mission: 开关解码\n\n## Why\n\n判断第二位。\n\n## Success looks like\n\n- 通过四组输入。',
  resources:'## Knowledge\n\n- [Python 按位运算](https://docs.python.org/3/library/stdtypes.html#bitwise-operations-on-integer-types) · 服务 bits、decode\n',
  glossary:'## 待掌握\n\n- 掩码：保留指定位的整数。',nodes:[
    {id:'bits',title:'识别掩码',objective:'计算 2 & 3',kind:'概念'},
    {id:'decode',title:'开关解码',objective:'解码四种状态',kind:'实验',prerequisites:['bits']}]};
const {draft}=init(c,input);
const put=(s,text)=>{const f=path.join(draft,s);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,text,{flag:'wx'});};
const lesson=(title,goal,layer,anchor,text)=>['---','title: '+title,'goal: '+goal,'---','','## 问题',text,'','::: quiz '+layer+' 锚点：'+anchor,':::',''].join('\n');
put('lessons/0001-bits.md',lesson('识别掩码','看懂二进制与','理解','位运算','十进制 3 的低两位是 11。用 10 作掩码，相与后只保留高位，结果是十进制 2。'));
const quiz={'位运算':[{kind:'客观题',q:'3 & 2 的值是多少？',opts:['2','1','3'],ans:0,why:'掩码保留了从右数第二位。'}]};
put('lessons/0001-bits.quiz.json',JSON.stringify(quiz));
put('lessons/0002-decode.md',lesson('开关解码','覆盖输入 0 到 3','应用','真值表','取出从右数第二位，把它归一化为 0 或 1。先预测四组输出，再提交真值表。'));
put('lessons/0002-decode.quiz.json',JSON.stringify({'真值表':[{kind:'交付物',q:'依次解码 0、1、2、3。',交付物:'四行输出',证据:'sh check.sh',criteria:'四行与独立期望一致。'}]}));
const task='0002-decode';
for(const f of ['干净态.sh','作答态.sh','自检.sh'])put('lab/'+f,read(path.join(p,'templates/lab',f)));
put('lab/README.md','先完成四行输出，再执行 sh check.sh。');
put('lab/'+task+'/check.sh',read(path.join(p,'templates/lab/0000-示例/check.sh')));
put('lab/'+task+'/任务单.md','在作答/out.txt 内逐行写出第二位的状态，每个输入一行。');
put('lab/'+task+'/探针/input.txt','0\n1\n2\n3\n');
put('lab/'+task+'/作答/out.txt','?\n?\n?\n?\n');
put('lab/'+task+'/断言.sh','#!/bin/sh\nset -eu\ntest "$(cat "$2/out.txt")" = "$(printf \'0\\n0\\n1\\n1\\n\')"\n');
put('lab/solutions/'+task+'/作答/out.txt','0\n0\n1\n1\n');
put('lab/solutions/'+task+'/参考解说明.md','按位与 2，结果非零时写 1。');
const report=check(draft,{fresh:true});console.log(report);assert.deepEqual(report.issues,[]);
const qpath=path.join(draft,'lessons/0001-bits.quiz.json');
fs.writeFileSync(qpath,JSON.stringify({'孤立锚点':quiz.位运算}));
assert.throws(()=>publish(c,input.slug));assert(!fs.existsSync(path.join(c.subjects,input.slug)));
fs.writeFileSync(qpath,JSON.stringify(quiz));
assert.throws(()=>init(c,{...input,slug:'../bad'}));
let publication;
const originalRename=fs.renameSync;
if(locked){
  fs.renameSync=(from,to)=>{
    if(from===draft)throw Object.assign(Error('test locked directory'),{code:'EPERM'});
    return originalRename(from,to);
  };
}
try{publication=publish(c,input.slug)}finally{fs.renameSync=originalRename}
const {published}=publication;
if(locked){
  assert.equal(publication.mode,'verified-copy');
  assert.equal(publication.retainedDraft,draft);
  assert.throws(()=>publish(c,input.slug));
  assert.deepEqual(check(draft,{fresh:true}).issues,[]);
  console.log('OK locked directory, draft retained, collision refused');
}
assert.throws(()=>init(c,input));
assert.equal((await summary(c)).subjects.length,1);
console.log('OK author, validation, non-overwrite');
const d=path.join(published,'lab',task);
for(const [solution,status] of [[false,1],[true,0]]){
  const run=spawnSync(sh,solution?['check.sh','.','../solutions/'+task+'/作答']:['check.sh'],{cwd:d,encoding:'utf8',windowsHide:true});
  assert.equal(run.status,status,run.error?.message||run.stderr||run.stdout);
}
const wrong=path.join(ws,'wrong');
fs.mkdirSync(wrong);
fs.writeFileSync(path.join(wrong,'out.txt'),'0\n0\n1\n0\n',{flag:'wx'});
const mistake=spawnSync(sh,['check.sh','.',wrong],{cwd:d,encoding:'utf8',windowsHide:true});
assert.equal(mistake.status,1,mistake.error?.message||mistake.stderr);
console.log('OK lab blank=1, wrong=1, reference=0');
const reading=await serve(c);
try{
  const gate=await fetch(reading.url,{redirect:'manual'});
  assert.equal(gate.status,303);
  assert.equal((await fetch(reading.url,{redirect:'manual'})).status,401);
  const cookie=gate.headers.get('set-cookie').split(';')[0];
  const post=(origin,route)=>fetch(reading.origin+route,{
    method:'POST',headers:{cookie,origin,'content-type':'application/json'},body:'{}'
  });
  const disabled=await post(reading.origin,'/api/studymate/lab-run');
  assert.equal(disabled.status,403);
  assert.equal((await disabled.json()).error.code,'lab-disabled');
  assert.equal((await post('https://example.invalid','/codex/question')).status,403);
  assert.deepEqual(pending(ws),[]);
  console.log('OK default mode blocks lab execution, token reuse and foreign origin');
}finally{reading.server.closeAllConnections();reading.server.close();}
const {server,origin,url}=await serve(c,true);
try{
 const bare=await fetch(origin+'/api/studymate/library');assert.equal(bare.status,401);
 const gate=await fetch(url,{redirect:'manual'});assert.equal(gate.status,303);
 const cookie=gate.headers.get('set-cookie').split(';')[0];
 const get=(route)=>fetch(origin+route,{headers:{cookie}});
 const req=async (route,data,expect=200)=>{
   const r=await fetch(origin+route,{headers:{cookie,origin,'content-type':'application/json'},method:data?'POST':'GET',body:data?JSON.stringify(data):undefined});
   const b=await r.text();assert.equal(r.status,expect,route+' '+b.slice(0,220));return JSON.parse(b);};
 const api=(route,...args)=>req('/api/studymate/'+route,...args);
 const html=await (await get('/')).text();
 const assets=[...html.matchAll(/<script src="([^"]+)"/g)].map(x=>x[1]);
 assert(assets.length>=8);
 for(const f of [...assets,'/client.notes.js','/api/studymate/math/katex.min.css']){
   const r=await get(f);assert.equal(r.status,200,f);assert((await r.arrayBuffer()).byteLength>95,f);
 }
 const lib=await api('library?ws='+encodeURIComponent(os.homedir()));assert.equal(lib.workspace,ws);assert.equal(lib.subjects.length,1);
 const sub=lib.subjects[0], node=sub.nodes[0], base={subject:sub.slug,node:'bits'};
 assert.equal(sub.nodes[1].lab.dir,task);
 assert.equal(node.pool.位运算[0].ans,0);
 const answer={...base,operationId:'test-a',expectedVersion:node.attempts.version,questions:{'位运算#0':{选:0,对:true}}};
 assert((await api('attempts',answer)).ok);
 assert((await api('attempts',answer)).ok);
 await api('attempts',{...answer,operationId:'test-b'},409);
 const at=new Date().toISOString();
 assert((await api('annotations',{...base,operationId:'test-c',expectedVersion:node.annotations.version,annotations:[{id:'a1',note:'第二位',ranges:[{line:7,kind:'para',hash:'test',start:0,end:2}],created:at,modified:at}]})).ok);
 assert((await api('reference',{subject:sub.slug,expectedVersion:sub.reference_version,operationId:'test-d',title:'二进制',markdown:'合成参考材料'})).ok);
 const resource={id:'note-1',type:'note',title:'位运算',markdown:'这是合成笔记。'};
 assert((await api('notes',{operation:'resource',resource,expectedVersion:null})).ok);
 assert.equal((await api('notes')).resources['note-1'].title,resource.title);
 assert((await api('qa/session',base)).available);
 const {id}=await req('/codex/question',{prompt:'为什么用 2？'});assert.equal(pending(ws)[0],id);
 assert.equal(getQuestion(ws).untrustedStudentText,'为什么用 2？');reply(ws,id,'因为它的二进制是 10。');
 assert.equal((await req('/codex/reply?id='+id)).text,'因为它的二进制是 10。');
 console.log('OK reader assets, version conflicts, annotations, reference, note, Q&A');
 const run=await api('lab-run',{subject:sub.slug,node:'decode',question:'真值表#0',cwd:'.'});
 assert(!run.拒 && run.跑,'lab API did not execute');
 assert.equal(run.跑.退出码,1,run.跑.起不来||run.跑.stderr);
 assert.equal(run.跑.结局,'跑完');
 console.log('OK approved lab execution through reader');
 // The UI does not infer mastery from having completed a quiz. Simulate the
 // teacher's explicit progress update in this fresh, isolated fixture only.
 const progressPath=path.join(published,'progress.yaml');
 const progress=JSON.parse(read(progressPath));
 assert.equal(progress.nodes.bits.status,'未开始');
 assert.equal((await summary(c)).subjects[0].continue,'bits');
 progress.nodes.bits.status='已学完';
 progress.nodes.decode.status='学习中';
 progress.updated_at=new Date().toISOString();
 fs.writeFileSync(progressPath,JSON.stringify(progress,null,2)+'\n');
 assert.deepEqual(check(published).issues,[]);
 assert.equal((await summary(c)).subjects[0].continue,'decode');
 for(const other of [p,...hosts]){
    await import(pathToFileURL(path.join(other,'bin/typescript-runtime.mjs')).href);
    const {readLibrary}=await import(pathToFileURL(path.join(other,'lib/library.ts')).href);
    const {readNotesStore}=await import(pathToFileURL(path.join(other,'lib/notes/store.ts')).href);
    const mirror=readLibrary({workspace:ws}).subjects[0];
    assert.equal(mirror.continue_node,'decode');
    assert.equal(mirror.nodes[1].tier,'学习中');
    assert.equal(mirror.nodes.length,2);assert(mirror.nodes[0].attempts.present);assert.equal(mirror.nodes[0].annotations.items[0].note,'第二位');
    assert.equal(mirror.nodes[1].lab.dir,task);assert.equal(mirror.nodes[0].pool.位运算[0].ans,0);
    assert.equal(readNotesStore({home:ws}).value.resources['note-1'].title,resource.title);
 }
 console.log(hosts.length?'OK Codex + DSH + Antigravity round trip':'OK standalone progress and notes round trip');
}finally{server.closeAllConnections();server.close();}
const out = path.join(ws,'离线 export');
const exportArgs = [path.join(p,'cli.mjs'),'--workspace',ws,'export',out,input.slug];
const first = launch(process.execPath,exportArgs);
assert.equal(first.status,0,first.stderr);
const manifest = JSON.parse(first.stdout);
assert(manifest.ok && manifest.bytes > 0 && manifest.count > 0);
assert.equal(manifest.entry,path.join(out,'index.html'));
const originalPage=read(manifest.entry);
assert.match(originalPage,/<html\b/i);
const repeat = launch(process.execPath,exportArgs);
assert.equal(repeat.status,1);
assert.match(repeat.stderr,/新.*绝对路径/);
assert.equal(read(manifest.entry),originalPage);
console.log('OK offline export and overwrite refusal');
console.log('PASS',path.basename(ws));
