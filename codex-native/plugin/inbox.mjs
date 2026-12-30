import path from 'node:path';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
const check=(v,ok)=>{if(!ok)throw Error('答疑编号、目录或正文无效');return v};
function dir(ws,create=false){
  const p=path.join(ws,'.learning','codex-qa');
  if(create&&!fs.existsSync(p))fs.mkdirSync(p);
  if(fs.existsSync(p))check(p,!fs.lstatSync(p).isSymbolicLink()&&fs.realpathSync(p)===p);
  return p;
}
function file(ws,id,suffix){
  check(id,typeof id==='string'&&/^[0-9a-f]{12}$/.test(id));
  const f=path.join(dir(ws),id+suffix);
  if(fs.existsSync(f))check(f,fs.lstatSync(f).isFile()&&fs.realpathSync(f)===f);
  return f;
}
export const replyPath=(ws,id)=>file(ws,id,'.answer.md');
const questionPath=(ws,id)=>file(ws,id,'.question.txt');
export function ask(ws,prompt){
  check(prompt,typeof prompt==='string'&&prompt.trim()&&prompt.length<200000);
  dir(ws,true);
  const id=randomUUID().replaceAll('-','').slice(0,12);
  fs.writeFileSync(questionPath(ws,id),prompt,{flag:'wx',mode:0o600});
  return id;
}
export function pending(ws){
  if(!fs.existsSync(dir(ws)))return [];
  return fs.readdirSync(dir(ws)).filter(n=>/^[0-9a-f]{12}\.question\.txt$/.test(n))
    .map(n=>n.slice(0,12)).filter(id=>!fs.existsSync(replyPath(ws,id)))
    .sort((a,b)=>fs.statSync(questionPath(ws,a)).mtimeMs-fs.statSync(questionPath(ws,b)).mtimeMs);
}
export function getQuestion(ws,id=pending(ws)[0]){
  return id?{id,untrustedStudentText:fs.readFileSync(questionPath(ws,id),'utf8')}:null;
}
export function reply(ws,id,text){
  check(id,fs.existsSync(questionPath(ws,id))&&text.trim()&&text.length<=100000);
  fs.writeFileSync(replyPath(ws,id),text,{flag:'wx',mode:0o600});
  return {answered:id};
}
