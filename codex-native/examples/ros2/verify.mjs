import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {prepare,makeWorkspace,slug,load,read,tmp,resolve,summary} from './prepare.mjs';
const ready=prepare(makeWorkspace());
console.log('CANDIDATE',path.basename(ready.c.workspace));
const abs=ready.dir;
const sh=(await load('lab-shell.mjs')).prepareLabShell();
const env={...process.env};
function run(stem,mode){
  const cwd=path.join(abs,'lab',stem);
  const sol=path.join(abs,'lab/solutions',stem,'作答');
  const result=spawnSync(sh,mode==='ref'?['check.sh','.',sol]:['check.sh'],{cwd,encoding:'utf8',env,timeout:115000,windowsHide:true});
  const output=result.stdout||'';
  console.log(stem,mode,result.status,output.split('\n').filter(x=>/PASS|ANSWER_INVALID|FAIL/.test(x)));
  if(!/PASS|ANSWER_INVALID/.test(output))console.log(result.error?.message,result.stderr?.slice(-350));
  assert.equal(result.status,mode==='ref'?0:1);
  assert.match(output,mode==='ref'?/PASS/:/ANSWER_INVALID/);
}
run('0002-speed','blank');
run('0002-speed','ref');
run('0004-repair','blank');
run('0004-repair','ref');
const {check}=await load('author.mjs');
assert.deepEqual(check(abs,{fresh:true}).issues,[]);
console.log('PASS unmodified drafts, blanks and solutions');
