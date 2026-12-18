// Isolated preview-only, ephemeral relay. Never accepts Spotify tokens or proxies Spotify traffic.
const TTL=10*60*1000, MAX_ROOMS=8, COMMANDS=new Set(['play','pause','next','previous','status','seek','search','queue','add']);
const key=()=>Array.from(crypto.getRandomValues(new Uint8Array(24)),b=>b.toString(16).padStart(2,'0')).join('');
const valid=s=>typeof s==='string'&&/^[a-f0-9]{48}$/.test(s);
const response=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}});
const fail=(error,status=400)=>response({error},status);
function stateValue(v){if(v===null)return null;if(!v||typeof v!=='object')return null;const track=/^spotify:(track|episode):[A-Za-z0-9]{22}$/.test(v.uri||'')?v.uri:null;return{paused:!!v.paused,position:Math.max(0,Math.min(86400000,Number(v.position)||0)),duration:Math.max(0,Math.min(86400000,Number(v.duration)||0)),title:String(v.title||'').slice(0,100),artist:String(v.artist||'').slice(0,100),uri:track};}
const trackUri=s=>typeof s==='string'&&/^spotify:(track|episode):[A-Za-z0-9]{22}$/.test(s);
function argsFor(b){if(b.command==='seek')return Number.isInteger(b.position)&&b.position>=0&&b.position<=86400000&&trackUri(b.uri)?{position:b.position,uri:b.uri}:null;if(b.command==='search'){const q=typeof b.query==='string'?b.query.trim():'';return q.length>=2&&q.length<=100?{query:q}:null;}if(b.command==='add')return trackUri(b.uri)?{uri:b.uri}:null;return {};}
function resultItems(value,limit){if(!Array.isArray(value))return [];return value.filter(x=>x&&trackUri(x.uri)).slice(0,limit).map(x=>({uri:x.uri,title:String(x.title||'').slice(0,100),artist:String(x.artist||'').slice(0,100),duration:Math.max(0,Math.min(86400000,Number(x.duration)||0))}));}
function resultData(cmd,b){if(b.ok!==true)return null;if(cmd==='search'||cmd==='queue')return {items:resultItems(b.data?.items,cmd==='search'?5:10)};return null;}
export class GassRemoteRoom{
 constructor(){this.rooms=new Map();this.created=[];}
 async fetch(request){let b;try{b=await request.json();}catch{return fail('Ongeldige JSON');}return this.handle(b);}
 handle(b,now=Date.now()){
  if(!b||typeof b!=='object')return fail('Ongeldig verzoek');
  for(const [id,r] of this.rooms)if(r.expires<=now)this.rooms.delete(id);
  this.created=this.created.filter(t=>t>now-300000);
  if(b.action==='create'){
   if(this.rooms.size>=MAX_ROOMS||this.created.length>=8)return fail('Testcapaciteit bereikt. Probeer later opnieuw.',429);
   const id=key(),host=key(),invite=key();this.created.push(now);this.rooms.set(id,{host,invite,expires:now+TTL,guest:null,approved:false,state:null,pending:null,inflight:null,lastResult:null,lastSend:0,hostPoll:0,guestPoll:0,lastHost:now,sequence:0});return response({id,host,invite,expires:now+TTL});
  }
  if(!valid(b.id)||!valid(b.key))return fail('Ongeldige sessie',403);
  const r=this.rooms.get(b.id);if(!r)return fail('Sessie verlopen of gesloten',410);
  const host=r.host===b.key,guest=r.guest===b.key;
  if(b.action==='join'){
   if(r.invite!==b.key||!r.invite||r.guest)return fail('Uitnodiging ongeldig of al gebruikt',403);
   r.guest=key();r.invite=null;return response({id:b.id,guest:r.guest,expires:r.expires});
  }
  if(!host&&!guest)return fail('Geen toegang',403);
  if((b.action==='close'&&host)||(b.action==='leave'&&guest)){this.rooms.delete(b.id);return response({closed:true});}
  if(b.action==='approve'&&host&&r.guest){r.approved=true;return response({approved:true});}
  if(b.action==='reject'&&host){this.rooms.delete(b.id);return response({closed:true});}
  if(b.action==='hostPoll'&&host){
   if(r.hostPoll&&now-r.hostPoll<800)return fail('Te snel',429);r.hostPoll=now;r.lastHost=now;
   r.state=stateValue(b.state);
   if(r.inflight&&now-r.inflight.at>30000){r.lastResult={seq:r.inflight.seq,ok:false,message:'Geen bevestiging van host'};r.inflight=null;}
   let command=null;if(r.approved&&r.pending){if(now-r.pending.queuedAt>12000){r.lastResult={seq:r.pending.seq,command:r.pending.command,ok:false,message:'Commando verlopen; niet uitgevoerd'};}else{command=r.pending;r.inflight={...command,at:now};}r.pending=null;}
   return response({pendingApproval:!!r.guest&&!r.approved,approved:r.approved,command,expires:r.expires});
  }
  if(b.action==='ack'&&host&&r.inflight&&b.seq===r.inflight.seq){const cmd=r.inflight.command;r.lastResult={seq:b.seq,command:cmd,ok:b.ok===true,message:b.ok===true?'Uitgevoerd':b.reason==='limited'?'Spotify-aanvraagbudget of wachttijd actief':b.reason==='inactive'?'Centrale speler niet actief':'Host kon actie niet uitvoeren',data:resultData(cmd,b)};r.inflight=null;return response({ok:true});}
  if(b.action==='guestPoll'&&guest){
   if(r.guestPoll&&now-r.guestPoll<800)return fail('Te snel',429);r.guestPoll=now;
   const online=now-r.lastHost<12000;
   return response({approved:r.approved,online,state:r.approved&&online?r.state:null,result:r.lastResult,busy:!!(r.pending||r.inflight),expires:r.expires});
  }
  if(b.action==='command'&&guest){
   if(!r.approved||now-r.lastHost>=12000)return fail('Host niet beschikbaar of nog niet goedgekeurd',403);
   if(!COMMANDS.has(b.command))return fail('Onbekend commando');const args=argsFor(b);if(args===null)return fail('Ongeldige parameters');
   if(r.pending||r.inflight||now-r.lastSend<2000)return fail('Wacht op de vorige actie',429);
   r.lastSend=now;const seq=++r.sequence;r.pending={seq,command:b.command,args,queuedAt:now};return response({seq});
  }
  return fail('Geen toegang of ongeldige actie',403);
 }
}
export default {async fetch(request,env){
 const url=new URL(request.url);
 if(url.pathname==='/api/remote/health')return response({available:!!env.REMOTE,version:2});
 if(url.pathname!=='/api/remote')return env.ASSETS.fetch(request);
 if(!env.REMOTE)return fail('Remote is niet beschikbaar in deze deployment',503);
 if(request.method!=='POST'||request.headers.get('Origin')!==url.origin||!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type')||''))return fail('Alleen same-origin JSON POST toegestaan',403);
 const length=Number(request.headers.get('Content-Length')||0);if(length>4096)return fail('Verzoek te groot',413);
 const reader=request.body?.getReader();if(!reader)return fail('Leeg verzoek');
 let bytes=0,parts=[];while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>4096){await reader.cancel();return fail('Verzoek te groot',413);}parts.push(value);}
 const data=new Uint8Array(bytes);let pos=0;for(const p of parts){data.set(p,pos);pos+=p.length;}
 const stub=env.REMOTE.get(env.REMOTE.idFromName('gass-preview-remote-v1'));
 return stub.fetch('https://remote.internal/',{method:'POST',headers:{'Content-Type':'application/json'},body:data});
}};
