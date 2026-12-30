import fs from 'node:fs';
import path from 'node:path';
import {root,read,json,guard} from './runtime.mjs';
const {parseYaml}=await import('./lib/yaml.ts');
const {validateSubject,validateCurriculum,validateProgress,validateResources}=await import('./lib/core/validate.ts');
const {parseLesson}=await import('./lib/core/lesson.ts');
const {validateAgainstSchema}=await import('./lib/core/schema.ts');
const {decodeImageSrc}=await import('./lib/core/format.ts');
const schema=name=>json(path.join(root,'schemas',name+'.schema.json'));
const need=(ok,msg)=>{if(!ok)throw Error(msg)};
function nameOK(slug){
  need(typeof slug==='string'&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)&&!/^(con|nul|aux|prn|com[1-9]|lpt[1-9])$/i.test(slug),'科目目录只能用英文小写、数字和连字符');
  return slug;
}
function safeTree(d){
  for(const f of fs.readdirSync(d,{withFileTypes:true})){
    const p=path.join(d,f.name);
    need(!f.isSymbolicLink()&&(f.isFile()||f.isDirectory()),'禁止链接或设备文件 '+p);
    if(f.isDirectory())safeTree(p);
  }
}
export function check(dir,{fresh=false}={}){
  dir=guard(dir);safeTree(dir);
  const slug=nameOK(path.basename(dir)),notes=[],issues=[];
  const p=(...a)=>path.join(dir,...a);
  const add=r=>r.problems.forEach(x=>(x.blocking?issues:notes).push(x.file+':'+x.line+' '+x.message));
  function doc(n,fn,args={}){
    const file=n+'.yaml',text=read(p(file)),value=parseYaml(text,{file});
    add(fn({value,text,file,schema:schema(n),...args}));
    return value;
  }
  const subject=doc('subject',validateSubject,{expectedSlug:slug});
  const course=doc('curriculum',validateCurriculum);
  need(Array.isArray(course?.nodes)&&course.nodes.every(n=>typeof n?.id==='string'),issues.join('\n')||'请检查大纲的 nodes 和节点 id');
  const ids=course.nodes.map(n=>n.id);
  const progress=doc('progress',validateProgress,{knownNodeIds:ids});
  if(!ids.length)issues.push('大纲至少应有一节课');
  if(fresh){
    for(const field of [subject.goal,subject.name,progress.project?.current])if(!field?.trim())issues.push('请填写科目、目标和项目');
    for(const n of course.nodes)if(n.status!=='未开始'||progress.nodes?.[n.id]?.status!=='未开始')issues.push(n.id+' 新建课程从未开始起步');
    for(const folder of ['attempts','annotations','learning-records'])if(fs.existsSync(p(folder)))issues.push('新课不得预填学生记录 '+folder);
  }
  const resources=p('RESOURCES.md');
  if(fs.existsSync(resources))add(validateResources({file:'RESOURCES.md',markdown:read(resources),nodeIds:ids}));
  else if(fresh)issues.push('缺少 RESOURCES.md');
  if(fresh)for(const f of ['MISSION.md','GLOSSARY.md','MEMORY.yaml'])if(!fs.existsSync(p(f)))issues.push('缺少 '+f);
  let lessons=0,questions=0,labs=0,firstReady=false;
  const expected=new Set(),qSchema=schema('question');
  for(const [idx,n] of course.nodes.entries()){
    need(/^[a-z0-9]+([.-][a-z0-9]+)*$/.test(n.id),'无效节点名');
    const num=String(idx+1).padStart(4,'0'),stem=num+'-'+n.id;
    const md=stem+'.md', q=stem+'.quiz.json';
    expected.add(md);expected.add(q);
    if(!fs.existsSync(p('lessons',md))){
      if(fs.existsSync(p('lessons',q)))issues.push(q+' 缺课件');
      continue;
    }
    lessons++;
    const present=fs.existsSync(p('lessons',q));
    const poolRaw=present?read(p('lessons',q)):undefined;
    const pool=present?JSON.parse(poolRaw):null;
    if(present)need(pool&&typeof pool==='object'&&!Array.isArray(pool),q+' 顶层应是对象');
    const body=read(p('lessons',md));
    const result=parseLesson(body,md,{pool,poolRaw,poolPresent:present,poolFile:q,outlineTitle:n.title,nodeId:n.id,
      checkFigureSrc(src){
        const f=path.resolve(p('lessons'),decodeImageSrc(src));
        return f.startsWith(dir+path.sep)&&fs.existsSync(f)&&fs.statSync(f).isFile()?null:'图片不存在或越界 '+src;
      }});
    for(const e of result.errors)issues.push(e.file+':'+e.line+' '+e.message);
    for(const e of result.notes)notes.push(e.file+':'+e.line+' '+e.message);
    if(!present&&/^:::\s+quiz\s/m.test(body))issues.push(q+' 题库待生成');
    let deliverable=false;
    for(const [anchor,list] of Object.entries(pool||{})){
      if(!Array.isArray(list)||!list.length){issues.push(q+' 空题组 '+anchor);continue;}
      for(const [j,item] of list.entries()){
        const key=q+' '+anchor+'#'+j;
        questions++;
        for(const e of validateAgainstSchema(item,qSchema))issues.push(key+' '+e.message);
        if(!item?.q?.trim?.())issues.push(key+' 缺题干');
        if(item?.opts&&(!Number.isInteger(item.ans)||item.ans<0||item.ans>=item.opts.length||new Set(item.opts).size!==item.opts.length))issues.push(key+' 选项重复或答案下标越界');
        if(item?.kind==='交付物'){
          deliverable=true;
          if(fresh&&item.证据!=='sh check.sh')issues.push(key+' 新实验用 sh check.sh 作为证据');
        }
      }
    }
    if(idx===0)firstReady=questions>0;
    if(deliverable||n.kind==='实验'||n.kind==='实操'){
      labs++;
      if(!deliverable)issues.push(md+' 缺交付物题');
      const matches=fs.existsSync(p('lab'))?fs.readdirSync(p('lab')).filter(k=>k.startsWith(num+'-')):[];
      if(matches.length!==1){issues.push(stem+' 需要一个同序号的实验目录');continue;}
      const d=matches[0];
      for(const f of [d+'/任务单.md',d+'/断言.sh',d+'/check.sh',d+'/探针',d+'/作答','solutions/'+d+'/作答','solutions/'+d+'/参考解说明.md']){
        const file=p('lab',f);
        if(!fs.existsSync(file)||(fs.statSync(file).isDirectory()?!fs.readdirSync(file).length:!fs.statSync(file).size))issues.push('实验缺文件或为空 '+f);
      }
    }
  }
  if(fs.existsSync(p('lessons')))for(const f of fs.readdirSync(p('lessons')))if(/\.(md|quiz\.json)$/.test(f)&&!expected.has(f))issues.push('课号或节点与大纲不符 '+f);
  if(fresh&&!firstReady)issues.push('首课及练习还没就绪');
  return {slug,nodes:ids.length,lessons,questions,labs,issues,notes};
}
export function subjectPath(c,slug,draft=false){
  nameOK(slug);
  return path.join(draft?path.join(c.workspace,'.learning','codex-drafts'):c.subjects,slug);
}
export function init(c,input){
  need(input&&typeof input==='object'&&!Array.isArray(input),'建课输入应是 JSON 对象');
  const {slug,name,goal,project,nodes,mission,resources,glossary}=input;
  const dir=subjectPath(c,slug,true);
  need(!fs.existsSync(subjectPath(c,slug))&&!fs.existsSync(dir),'该科目或草稿已经存在，拒绝覆盖');
  need([name,goal,project,mission,resources,glossary].every(s=>typeof s==='string'&&s.trim())&&Array.isArray(nodes)&&nodes.length,'请补齐建课字段');
  for(const n of nodes){
    need(typeof n?.id==='string'&&/^[a-z0-9]+([.-][a-z0-9]+)*$/.test(n.id),'无效节点名');
    need(n.prerequisites===undefined||Array.isArray(n.prerequisites),'prerequisites 必须是数组');
    need([n.title,n.objective].every(s=>typeof s==='string'&&s.trim()),n.id+' 缺标题或目标');
  }
  const course={nodes:nodes.map(n=>({...n,prerequisites:n.prerequisites||[],status:'未开始'})),edges:input.edges??nodes.flatMap(n=>(n.prerequisites||[]).map(from=>({from,to:n.id,reason:n.objective})))};
  const validation=validateCurriculum({value:course,text:JSON.stringify(course,null,2),file:'curriculum.yaml',schema:schema('curriculum')});
  const blocking=validation.problems.filter(p=>p.blocking);
  need(!blocking.length,blocking.map(p=>p.message).join('\n'));
  const now=new Date().toISOString();
  const files={
    'subject.yaml':{name,slug,goal,created_at:now.slice(0,10),status:'进行中'},
    'curriculum.yaml':course,
    'progress.yaml':{updated_at:now,nodes:Object.fromEntries(course.nodes.map(n=>[n.id,{status:'未开始'}])),project:{current:project}},
    'MISSION.md':mission,'RESOURCES.md':resources,'GLOSSARY.md':glossary,
    'MEMORY.yaml':read(path.join(root,'templates/subject-MEMORY.yaml'))
  };
  const parent=path.dirname(dir);
  guard(path.dirname(parent));
  if(!fs.existsSync(parent))fs.mkdirSync(parent);
  guard(parent);fs.mkdirSync(dir);fs.mkdirSync(path.join(dir,'lessons'));
  for(const [file,v] of Object.entries(files))fs.writeFileSync(path.join(dir,file),(typeof v==='string'?v:JSON.stringify(v,null,2))+'\n',{flag:'wx'});
  return {draft:dir,lessons:course.nodes.map((n,i)=>String(i+1).padStart(4,'0')+'-'+n.id)};
}
export function publish(c,slug){
  const dir=subjectPath(c,slug,true),target=subjectPath(c,slug);
  const report=check(dir,{fresh:true});
  need(!report.issues.length,report.issues.join('\n'));
  const available=()=> {
    guard(c.subjects);
    need(!fs.lstatSync(target,{throwIfNoEntry:false}),'目标科目已存在，拒绝覆盖');
  };
  available();
  const shared=path.join(c.workspace,'.learning/MEMORY.yaml');
  if(!fs.existsSync(shared))fs.copyFileSync(path.join(root,'templates/MEMORY.yaml'),shared,fs.constants.COPYFILE_EXCL);
  try {
    fs.renameSync(dir,target);
    return {...report,published:target};
  } catch (err) {
    if(err.code!=='EXDEV' && !(process.platform==='win32' && ['EPERM','EBUSY','EACCES'].includes(err.code)))throw err;
  }

  // A Windows watcher can lock the draft. Never reserve the public slug
  // until the entire verified copy can be committed in a single rename.
  available();
  const temp=fs.mkdtempSync(path.join(guard(path.dirname(c.subjects)),'.codex-publish-'));
  const stage=path.join(temp,slug);
  try {
    fs.mkdirSync(stage);
    copyDraft(dir,stage);
    const after=check(stage,{fresh:true});
    need(!after.issues.length,after.issues.join('\n'));
    need(sameTree(dir,stage),'草稿在发布期间发生变化或复制不完整');
    available();
    fs.renameSync(stage,target);
    return {...after,published:target,retainedDraft:dir,mode:'verified-copy'};
  } catch (cause) {
    throw Error('已保留草稿，未提交暂存目录 '+temp+'。请核对磁盘空间、目录占用和同名课程后重试 publish '+slug+'。'+cause.message,{cause});
  }
}

function copyDraft(src,dst){
  for(const f of fs.readdirSync(guard(src),{withFileTypes:true})){
    const from=path.join(src,f.name),to=path.join(guard(dst),f.name);
    if(f.isDirectory()){
      fs.mkdirSync(to);
      copyDraft(from,to);
    }else{
      need(fs.lstatSync(from).isFile(),'只允许普通文件');
      fs.copyFileSync(from,to,fs.constants.COPYFILE_EXCL);
    }
  }
}

function sameTree(src,dst){
  const names=fs.readdirSync(guard(src)).sort();
  const other=fs.readdirSync(guard(dst)).sort();
  return names.length===other.length&&names.every((name,i)=>{
    if(name!==other[i])return false;
    const a=path.join(src,name),b=path.join(dst,name);
    const sa=fs.lstatSync(a),sb=fs.lstatSync(b);
    if(sa.isDirectory()&&sb.isDirectory())return sameTree(a,b);
    return sa.isFile()&&sb.isFile()&&sa.size===sb.size&&fs.readFileSync(a).equals(fs.readFileSync(b));
  });
}
