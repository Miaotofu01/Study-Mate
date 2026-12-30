import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {load,pkg,tmp,makeWorkspace,prepare,resolve,summary,serve,read,slug} from './prepare.mjs';
export const ws=process.argv[3]?fs.realpathSync(path.resolve(process.argv[3])):makeWorkspace();
assert.equal(path.dirname(ws),fs.realpathSync(tmp));
assert.match(path.basename(ws),/^ros-[a-zA-Z0-9]+$/);
console.log('TEST ONLY',path.basename(ws));
export const c=resolve(ws);
if(!process.argv[3])prepare(ws).publish();
export const dir=path.join(c.subjects,slug);
export const alternatives={Codex:pkg,DSH:path.join(os.homedir(),'.dsh/profiles/desktop/node_modules/@yunmiao/studymate'),Antigravity:path.join(os.homedir(),'.gemini/config/plugins/studymate/sidecars/reader/engine')};
const hosts={};
for(const [name,base] of Object.entries(alternatives)){
  const use=f=>import(pathToFileURL(path.join(base,f)).href);
  await use('bin/typescript-runtime.mjs');
  const {readLibrary}=await use('lib/library.ts');
  const {writeAttempts}=await use('lib/attempts.ts');
  hosts[name]={read:()=>readLibrary({workspace:ws}).subjects.find(s=>s.slug===slug),writeAttempts};
}
export const view=(name='Codex')=>hosts[name].read();
export function cross(next){
  const all=Object.keys(hosts).map(k=>view(k));
  const project=s=>[s.continue_node,s.project,s.nodes.map(n=>[n.id,n.tier,n.notes,n.attempts.questions]),s.misconceptions,s.records];
  assert.equal(all[0].continue_node,next);
  for(const s of all.slice(1))assert.deepEqual(project(s),project(all[0]));
  console.log('3/3',next,all[0].nodes.map(n=>n.tier).join('/'),'records',all[0].records.length);
}
export function answer(host,id,key,value){
  const n=view(host).nodes.find(n=>n.id===id);
  const [anchor,num]=key.split('#');
  const q=n.pool[anchor][Number(num)];
  assert(q);
  const payload=typeof value==='number'?{选:value,对:q.ans===value,...(q.ans!==value?{错因:q.why}:{})}:value;
  const saved=hosts[host].writeAttempts({workspace:ws,subject:slug,node:id,questions:{[key]:payload},operationId:randomUUID(),expectedVersion:n.attempts.version});
  assert(saved.ok,JSON.stringify(saved).slice(0,220));
  return saved.attempts.题[key].上次结果;
}
export function update(changes,project){
  const file=path.join(dir,'progress.yaml');
  const data=JSON.parse(read(file));
  for(const [id,[status,notes]] of Object.entries(changes))data.nodes[id]={status,notes};
  data.updated_at=new Date().toISOString();
  if(project)data.project.current=project;
  fs.writeFileSync(file,JSON.stringify(data,null,2)+'\n');
}
export function assertReport(check){
  const r=check(dir);
  assert.deepEqual(r.issues,[]);
}
export async function reader(action){
  (await load('lab-shell.mjs')).prepareLabShell();
  const {server,url,origin}=await serve(c,true);
  try{
    const gate=await fetch(url,{redirect:'manual'});
    const cookie=gate.headers.get('set-cookie').split(';')[0];
    const api=async(route,data)=>{
      const res=await fetch(origin+route,{method:data?'POST':'GET',headers:{cookie,origin,'content-type':'application/json'},body:data&&JSON.stringify(data)});
      const body=await res.text(); assert.equal(res.status,200,body.slice(0,150));
      return JSON.parse(body);
    };
    await action(api);
  }finally{server.closeAllConnections();server.close()}
}
export async function lab(api,id,mode){
  const speed=id==='speed',stem=speed?'0002-speed':'0004-repair',file=speed?'speed.py':'qos.json';
  const base=path.join(dir,'lab');
  const key=speed?'速度验收#0':'订阅修复#0';
  const target=path.join(base,stem,'作答',file);
  const attempts=()=>view().nodes.find(n=>n.id===id).attempts.questions[key]?.作答历史??[];
  const before=attempts().length;
  if(mode==='wrong')fs.writeFileSync(target,speed?'def speed(previous, current, dt, meters_per_tick):\n    return (previous-current)*meters_per_tick/dt\n':'{"depth":5,"reliability":"reliable"}\n');
  if(mode==='correct')fs.writeFileSync(target,speed?'def speed(previous, current, dt, meters_per_tick):\n    return meters_per_tick * (current - previous) / dt\n':'{"depth":5,"reliability":"best_effort"}\n');
  if(mode==='blank')assert.match(read(target),/TODO|\.\.\./);
  const res=await api('/api/studymate/lab-run',{subject:slug,node:id,question:key,cwd:'.'});
  assert(!res.拒,res.说明);
  const end=Date.now()+130000;
  while(attempts().length===before&&Date.now()<end)await new Promise(r=>setTimeout(r,1100));
  const entry=attempts().at(-1);
  const run=entry?.跑||res.跑;
  if(!run)throw Error(res.状态+' '+res.说明);
  console.log(id,mode,run.退出码,run.stdout?.split('\n').filter(l=>/PASS|FAIL|SPEED|INVALID|DELIVERY|CONTROL|^ROS /.test(l)).join(' '));
  if(![0,1].includes(run.退出码)||!(/ANSWER_INVALID|FAIL|PASS/.test(run.stdout)))console.log(run.结局,run.stderr?.slice(-480),run.stdout?.slice(-240));
  assert.equal(attempts().length,before+1);
  assert.equal(run.退出码,mode==='correct'?0:1);
  assert.match(run.stdout,mode==='correct'?/PASS/:mode==='blank'?/ANSWER_INVALID/:/FAIL/);
  return run.stdout;
}
export {slug,load,read,summary};
