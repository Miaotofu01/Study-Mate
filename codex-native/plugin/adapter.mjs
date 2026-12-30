import http from 'node:http';
import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {ask,replyPath} from './inbox.mjs';
import {labRoute} from './reader-contract.mjs';

export class Response {
  constructor(body,{status=200,contentType='text/plain'}={}){Object.assign(this,{body,status,contentType});}
}
export class SidecarApp {
  routes=new Map();
  page(route,handler){this.api(route,handler,'GET');}
  api(route,handler,method='POST'){
    const key=method+' '+route;
    if(this.routes.has(key))throw Error('阅读器路由重复 '+key);
    this.routes.set(key,handler);
  }
}

// No access to any arbitrary path, workspace switch or remote agent.
export async function listen(app,{workspace,allowLabs=false,ttl=90*60*1000}){
  if(app.workspace && workspace!==app.workspace)throw Error('阅读器和答疑箱工作区不一致。');
  const nonce=randomBytes(32).toString('hex');
  const key=randomBytes(32).toString('hex');
  const name='sm_'+randomBytes(8).toString('hex');
  let pending=true,origin,expiry;
  const renew=()=>{clearTimeout(expiry);expiry=setTimeout(()=>server.close(),ttl);expiry.unref();};
  const server=http.createServer({requestTimeout:15000,headersTimeout:10000},async(req,res)=>{
    const send=(code,value='',mime='text/plain; charset=utf-8')=>{
      res.writeHead(code,{'Content-Type':mime,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
        'Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin',
        'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
      res.end(value);
    };
    const json=(v,code=200)=>send(code,JSON.stringify(v),'application/json; charset=utf-8');
    try{
      if(!origin || 'http://'+req.headers.host!==origin || (req.headers.origin&&req.headers.origin!==origin))return send(403);
      const u=new URL(req.url,origin);
      if(u.origin!==origin || !['GET','POST'].includes(req.method))return send(403);
      if(pending && req.method==='GET' && u.pathname==='/enter/'+nonce){
        pending=false;
        res.setHeader('Set-Cookie',name+'='+key+'; HttpOnly; SameSite=Strict; Path=/');
        res.setHeader('Location','/');
        return send(303);
      }
      if(!(req.headers.cookie||'').split(/;\s*/).includes(name+'='+key))return send(401,'请从本机 StudyMate 启动器重新进入。');
      let data=Object.fromEntries(u.searchParams);
      if(req.method==='POST'){
        const mime=(req.headers['content-type']||'').split(';',1)[0].trim().toLowerCase();
        if(req.headers.origin!==origin || mime!=='application/json')return send(403);
        const chunks=[];let bytes=0;
        for await(const chunk of req){bytes+=chunk.length;if(bytes>8*1024**2)return send(413);chunks.push(chunk);}
        try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return send(400);}
      }
      if(!data||typeof data!=='object'||Array.isArray(data))return send(400);
      delete data.ws;
      if(u.pathname.startsWith('/api/studymate/')&&u.pathname!=='/api/studymate/poll-version')renew();
      if(u.pathname==='/codex/question'&&req.method==='POST')return json({id:ask(workspace,data.prompt)});
      if(u.pathname==='/codex/reply'&&req.method==='GET'){
        const p=replyPath(workspace,data.id);
        return fs.existsSync(p)?json({text:fs.readFileSync(p,'utf8')}):send(204);
      }
      const route=req.method+' '+u.pathname;
      if(route===labRoute&&!allowLabs)
        return json({error:{code:'lab-disabled',message:'阅读模式不运行脚本。审核本课实验后，通过带实验的入口启动。'}},403);
      const fn=app.routes.get(route);
      if(!fn)return send(404);
      const result=await fn(data);
      if(result instanceof Response)return send(result.status,result.body,result.contentType);
      if(typeof result==='string'||Buffer.isBuffer(result))return send(200,result,u.pathname.endsWith('.js')?'application/javascript; charset=utf-8':'text/html; charset=utf-8');
      return json(result);
    }catch{return json({error:{message:'无法处理请求，请检查输入和本地工作区。'}},400);}
  });
  server.on('close',()=>{clearTimeout(expiry);app.close?.();});
  try {
    await app.prepare?.(()=>server.close());
    await new Promise((ok,err)=>{server.once('error',err);server.listen(0,'127.0.0.1',ok);});
  }catch(error){
    await app.close?.();
    throw error;
  }
  origin='http://127.0.0.1:'+server.address().port;
  renew();
  return {server,origin,url:origin+'/enter/'+nonce};
}
