/* Remote commands: all Web API calls use the central scheduler and Lab budget. */
(function(g){'use strict';
const URI=/^spotify:(track|episode):[A-Za-z0-9]{22}$/;
function limited(message){const e=Error(message);e.remoteReason='limited';return e;}
function inactive(){const e=Error('Centrale speler niet actief.');e.remoteReason='inactive';return e;}
function simplify(items,limit){const result=(Array.isArray(items)?items:[]).filter(t=>t&&URI.test(t.uri||'')&&!t.is_local).slice(0,limit).map(t=>({uri:t.uri,title:String(t.name||'').slice(0,70),artist:String(t.artists?.map(a=>a.name).join(', ')||t.show?.name||'').slice(0,70),duration:Math.max(0,Math.min(86400000,Number(t.duration_ms)||0))}));while(new TextEncoder().encode(JSON.stringify({items:result})).length>3300)result.pop();return {items:result};}
function create({player,device,connected,api,state}){
 return async function command(action,args={},signal){
  const p=player(),d=device();if(!connected()||!p||!d)throw inactive();
  const s=state();if(s.stopped)throw limited('Noodstop actief.');
  const methods={play:'resume',pause:'pause',next:'nextTrack',previous:'previousTrack'};
  if(Object.hasOwn(methods,action)){await p[methods[action]]();return null;}
  if(action==='status')return null;
  if(action==='seek'){const local=await p.getCurrentState();if(!local||!Number.isFinite(local.duration)||local.duration<=0)throw inactive();if(!URI.test(args.uri||'')||local.track_window?.current_track?.uri!==args.uri||!Number.isInteger(args.position)||args.position<0||args.position>local.duration)throw Error('Ongeldige positie');await p.seek(args.position);return null;}
  if(!['search','queue','add'].includes(action))throw Error('Onbekend commando');
  if(s.blockedUntil>Date.now()||s.labUsed>=s.labBudget)throw limited('Spotify-aanvragen gepauzeerd.');
  // The host never polls Spotify Web API automatically. One explicitly requested operation.
  const options={lab:true,signal};
  try{
   if(action==='search'){const q=typeof args.query==='string'?args.query.trim():'';if(q.length<2||q.length>100)throw Error('Ongeldige zoekterm');const r=await api('/search?'+new URLSearchParams({q,type:'track',limit:'5'}),options);return simplify(r?.tracks?.items,5);}
   if(action==='queue'){if(!await p.getCurrentState())throw inactive();const r=await api('/me/player/queue',{...options,fresh:true});return simplify(r?.queue,10);}
   if(!URI.test(args.uri||''))throw Error('Ongeldige URI');if(!await p.getCurrentState())throw inactive();await api('/me/player/queue?'+new URLSearchParams({uri:args.uri,device_id:d}),{...options,method:'POST'});return null;
  }catch(e){if(/429|budget|gepauzeerd|quotum/i.test(e.message||''))throw limited('Spotify-aanvragen gepauzeerd.');throw e;}
 };
}
g.GassRemoteActions={create,simplify};
})(globalThis);
