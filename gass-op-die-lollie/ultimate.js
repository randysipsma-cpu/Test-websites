/* Gass Ultimate 1.0: independent playlist tools, no token persistence or new scopes. */
(function (global) {
  'use strict';
  const ID = /^[A-Za-z0-9]{22}$/;
  const URI = /^spotify:(track|episode):[A-Za-z0-9]{22}$/;
  const apiPath = value => {
    if (typeof value !== 'string') throw Error('Ongeldige Spotify API-pagina.');
    const u = new URL(value.startsWith('/') ? 'https://api.spotify.com/v1' + value : value);
    if (u.origin !== 'https://api.spotify.com' || !u.pathname.startsWith('/v1/')) throw Error('Ongeldige Spotify API-pagina.');
    return u.pathname.slice(3) + u.search;
  };
  function playlistID(input) {
    const value = input.trim();
    if (ID.test(value)) return value;
    if (value.startsWith('spotify:playlist:') && ID.test(value.slice(17))) return value.slice(17);
    try {
      const u = new URL(value);
      if (u.origin !== 'https://open.spotify.com') return null;
      const match = u.pathname.match(/^\/(?:intl-[a-zA-Z-]+\/)?playlist\/([A-Za-z0-9]{22})\/?$/);
      return match?.[1] || null;
    } catch { return null; }
  }
  const chunks = (items, size) => Array.from({length:Math.ceil(items.length/size)},(_,i)=>items.slice(i*size,(i+1)*size));
  const unique = items => [...new Set(items)];
  const toItem = entry => {
    const t = entry?.item || entry?.track;
    if (!t || entry.is_local || t.is_local || !URI.test(t.uri || '')) return null;
    return {uri:t.uri,name:t.name || 'Onbekend nummer',artist:(t.artists || []).map(x=>x.name).join(', ') || t.show?.name || '',duration:Number(t.duration_ms)||0};
  };
  function duplicatePositions(items) {
    const seen = new Set(), dup = new Set();
    items.forEach((item,i)=>{if(seen.has(item.uri))dup.add(i);else seen.add(item.uri);});
    return dup;
  }
  function parseBackup(text) {
    const doc = JSON.parse(text);
    if (doc?.format !== 'gass-playlist-v1' || typeof doc.name !== 'string' || !Array.isArray(doc.uris) || doc.uris.length > 10000 || !doc.uris.every(u=>typeof u==='string' && URI.test(u))) throw Error('Ongeldig Gass-playlistbestand.');
    return {name:doc.name.slice(0,100),items:doc.uris.map(uri=>({uri,name:uri.split(':').pop(),artist:'Spotify-ID (uit back-up)',duration:0})),skipped:0};
  }
  async function walk(api, first, onPage, cap=250) {
    let next=first, count=0; const visited=new Set();
    while(next) {
      const path=apiPath(next);
      if(visited.has(path) || count++>=cap) throw Error('Paginagrens bereikt. Er wordt niets automatisch gewijzigd.');
      visited.add(path);
      const data=await api(path);
      if(!Array.isArray(data?.items)) throw Error('Spotify heeft geen geldige playlistpagina teruggegeven.');
      onPage(data.items);
      next=data.next;
    }
  }
  async function readItems(api,id,onProgress=()=>{}) {
    if(!ID.test(id)) throw Error('Ongeldige playlist-ID.');
    const items=[];let skipped=0,total=0;
    await walk(api,'/playlists/'+id+'/items?limit=100&additional_types=track%2Cepisode',page=>{
      for(const row of page){const item=toItem(row);if(item)items.push(item);else skipped++;total++;}
      if(total>10000) throw Error('Deze playlist bevat meer dan 10.000 items. Kies een kleinere lijst.');
      onProgress(total);
    });
    return {items,skipped};
  }
  function createApi(opts) {
    const state={count:0,log:[],blockedUntil:0,blockReason:'',saved:0,joined:0,pending:0,labUsed:0,labBudget:20,stopped:false,minGapMs:Math.max(0,opts.minGapMs||0),adaptive:false,penaltyGap:0,metrics:[],sharedPacing:!!(opts.storage&&global.navigator?.locks?.request)};
    const now=opts.now || Date.now, pause=opts.sleep || (ms=>new Promise(r=>setTimeout(r,ms)));
    const fetcher=opts.fetcher || global.fetch.bind(global),cache=new Map(),inflight=new Map();let tail=Promise.resolve(),lastStart=-Infinity;
    function changed(){opts.changed?.(state);}
    function log(method,path,status,ms=0){const category=path.split('?')[0].replace(/[A-Za-z0-9]{22}/g,':id');const rec={method,category,status,at:now(),ms:Math.max(0,ms)};state.log.unshift(rec);state.log.splice(20);state.metrics.push(rec);while(state.metrics.length>3000||state.metrics[0]?.at<now()-3600000)state.metrics.shift();state.count++;changed();}
    function syncPause(){try{const p=JSON.parse(opts.storage?.getItem('gass_api_pause_v2')||'null');if(p&&Number.isFinite(p.until)&&p.until>state.blockedUntil){state.blockedUntil=p.until;state.blockReason=p.reason||'Tijdelijk beperkt';}}catch{}}
    function blocked(){if(state.stopped)return Error('Web API gepauzeerd via Experimental Lab. Hervat in het Lab.');syncPause();const seconds=Math.ceil((state.blockedUntil-now())/1000);return seconds>0?Error('Spotify 429: '+state.blockReason+'. Probeer over '+(seconds>=60?Math.ceil(seconds/60)+' minuten':seconds+' seconden')+' opnieuw.'):null;}
    function cooldown(res,info){if(state.adaptive)state.penaltyGap=Math.min(15000,Math.max(1500,state.penaltyGap*2,state.minGapMs*2));const quota=info.error?.reason==='QUOTA_EXCEEDED';const header=res.headers.get('Retry-After');let seconds=header===null?NaN:Number(header);if(!Number.isFinite(seconds)&&header){const date=Date.parse(header);if(Number.isFinite(date))seconds=Math.max(0,(date-now())/1000);}state.blockedUntil=Math.max(state.blockedUntil,now()+1000*(Number.isFinite(seconds)&&seconds>=0?Math.max(seconds,1):quota?3600:30));state.blockReason=quota?'API-quotum bereikt':'Te veel aanvragen';try{opts.storage?.setItem('gass_api_pause_v2',JSON.stringify({until:state.blockedUntil,reason:state.blockReason}));}catch{}changed();}
    function ttl(path){if(!opts.cacheEnabled)return 0;const p=path.split('?')[0];if(p==='/me')return 300000;if(p==='/me/player/queue')return 15000;if(p==='/me/playlists')return 90000;if(p==='/search')return 120000;if(/^\/playlists\/[A-Za-z0-9]{22}(?:\/items)?$/.test(p))return 90000;return 0;}
    function keyFor(path){const u=new URL('https://api.spotify.com/v1'+path);u.searchParams.sort();return u.pathname+u.search;}
    function clearCache(){cache.clear();}
    function abort(signal){if(signal?.aborted)throw new DOMException('Afgebroken','AbortError');}
    function enqueue(job){state.pending++;changed();const task=tail.then(job);tail=task.catch(()=>{});return task.finally(()=>{state.pending--;changed();});}
    function effectiveGap(){if(!state.adaptive)return state.minGapMs;const recent=state.metrics.slice(-5).filter(r=>typeof r.status==='number');return Math.max(state.minGapMs,state.penaltyGap,Math.min(15000,Math.ceil(recent.length?recent.reduce((a,r)=>a+r.ms,0)/recent.length*2:0)));}
    async function perform(path,options,method,lab=false,report=()=>{}){
      const limit=blocked();if(limit)throw limit;abort(options.signal);if(lab&&state.labUsed>=state.labBudget)throw Error('Lab-aanvraagbudget bereikt. Verhoog het budget bewust of start een nieuwe sessie.');await opts.token();let res;
      for(let attempt=0;attempt<2;attempt++){
        let sharedStart=-Infinity;if(state.sharedPacing){try{const n=Number(opts.storage.getItem('gass_api_last_start_v3'));if(Number.isFinite(n)&&n<=now())sharedStart=n;}catch{}}const wait=Math.max(0,Math.max(lastStart,sharedStart)+effectiveGap()-now());if(wait)await pause(wait);abort(options.signal);const limit=blocked();if(limit)throw limit;if(lab){if(state.labUsed>=state.labBudget)throw Error('Lab-aanvraagbudget bereikt. Verhoog het budget bewust of start een nieuwe sessie.');state.labUsed++;changed();}lastStart=now();if(state.sharedPacing){try{opts.storage.setItem('gass_api_last_start_v3',String(lastStart))}catch{}}
        try{res=await fetcher('https://api.spotify.com/v1'+path,{...options,headers:{Authorization:'Bearer '+opts.getToken(),'Content-Type':'application/json',...(options.headers||{})}});}catch(e){if(e.name!=='AbortError')log(method,path,'Netwerk',now()-lastStart);throw e;}
        report({source:"network",status:res.status,retryAfter:res.headers.get("Retry-After"),ms:now()-lastStart});log(method,path,res.status,now()-lastStart);if(res.status!==401||attempt!==0)break;await opts.refresh();
      }
      if(!res.ok){const info=await res.json().catch(()=>({}));if(res.status===429){cooldown(res,info);throw blocked();}throw Error('Spotify '+res.status+(info.error?.message?': '+info.error.message:''));}
      if(method!=='GET'){const resource=path.split('?')[0];if(resource.startsWith('/me/player')){for(const k of cache.keys())if(k.startsWith('/v1/me/player'))cache.delete(k);}else if(resource.startsWith('/playlists/')||resource==='/me/playlists'){for(const k of cache.keys())if(k.startsWith('/v1/playlists/')||k.startsWith('/v1/me/playlists'))cache.delete(k);}else clearCache();}if(res.status===204)return null;const content=await res.text();return content?JSON.parse(content):null;
    }
    async function request(path,options={}){
      path=apiPath(path);const {fresh=false,lab=false,onResponse,...fetchOptions}=options,method=(fetchOptions.method||'GET').toUpperCase(),duration=method==='GET'?ttl(path):0,key=keyFor(path);
      const report=meta=>{try{onResponse?.(meta)}catch{}};abort(fetchOptions.signal);if(duration&&!fresh){const cached=cache.get(key);if(cached&&cached.until>now()){state.saved++;report({source:"cache",status:null,ms:0});changed();return cached.value;}if(cached)cache.delete(key);}
      const limit=blocked();if(limit)throw limit;
      const share=duration>0&&!fresh&&!fetchOptions.signal&&!onResponse;
      if(share&&inflight.has(key)){state.joined++;changed();return inflight.get(key);}
      const task=enqueue(async()=>{
        abort(fetchOptions.signal);
        if(duration&&!fresh){const cached=cache.get(key);if(cached&&cached.until>now()){state.saved++;report({source:"cache",status:null,ms:0});changed();return cached.value;}}
        const work=()=>perform(path,fetchOptions,method,lab,report);const data=await (state.sharedPacing?global.navigator.locks.request('gass-spotify-api-v3',work):work());
        if(duration){cache.set(key,{value:data,until:now()+duration});while(cache.size>60)cache.delete(cache.keys().next().value);}return data;
      });
      if(share){inflight.set(key,task);task.finally(()=>{if(inflight.get(key)===task)inflight.delete(key);}).catch(()=>{});}return task;
    }
    function setGuard({stopped,minGapMs,labBudget,adaptive}={}){if(typeof adaptive==='boolean'){state.adaptive=adaptive;if(!adaptive)state.penaltyGap=0;}if(typeof stopped==='boolean')state.stopped=stopped;if(Number.isFinite(minGapMs))state.minGapMs=Math.max(750,Math.min(15000,Math.round(minGapMs)));if(Number.isFinite(labBudget))state.labBudget=Math.max(1,Math.min(100,Math.round(labBudget)));changed();}syncPause();return {request,state,clearCache,refreshPause:syncPause,setGuard,effectiveGap};
  }
  function mount({api,connected,apiState,reload,go,onSourceReady}) {
    const $=id=>document.getElementById(id);
    const tell=message=>{$('ultimate-status').textContent=message;};
    let library=[],userID=null,items=[],selected=new Set(),dupes=new Set(),source=null,skipped=0,display=100,busy=false;
    const actionIds=['ultimate-refresh','ultimate-load','ultimate-import','ultimate-select-all','ultimate-select-none','ultimate-select-unique','ultimate-export','ultimate-copy','ultimate-append','ultimate-rename','ultimate-search','ultimate-more'];
    function requireConnection(){if(!connected())throw Error('Verbind eerst Spotify via Instellingen.');}
    function controls(){
      for(const id of actionIds)$(id).disabled=busy;
      for(const id of ['ultimate-source','ultimate-url','ultimate-file','ultimate-target','ultimate-name','ultimate-query','ultimate-mode','ultimate-scan-query'])$(id).disabled=busy;
      for(const input of $('ultimate-list').querySelectorAll('input[type="checkbox"]')) input.disabled=busy;
      $('ultimate-export').disabled=busy||!source;
      $('ultimate-rename').disabled=busy||!source?.id||!userID||source.owner!==userID;
      $('ultimate-copy').disabled=busy||selected.size===0;
      $('ultimate-append').disabled=busy||selected.size===0;
    }
    async function run(fn){if(busy)return;busy=true;controls();try{await fn();}catch(e){tell(e.message||String(e));}finally{busy=false;controls();}}
    function option(select,id,name){const o=document.createElement('option');o.value=id;o.textContent=name;select.append(o);}
    function populate(){
      const src=$('ultimate-source'),dst=$('ultimate-target'),oldS=src.value,oldD=dst.value;
      src.replaceChildren();dst.replaceChildren();option(src,'','Kies een playlist…');option(dst,'','Kies eigen doelplaylist…');
      library.forEach(p=>{option(src,p.id,p.name);if(p.owner?.id===userID)option(dst,p.id,p.name);});
      if(library.some(p=>p.id===oldS))src.value=oldS;
      if(library.some(p=>p.id===oldD&&p.owner?.id===userID))dst.value=oldD;
    }
    async function refresh(){
      requireConnection();tell('Playlists ophalen…');
      const me=await api('/me'), loaded=[];
      if(!me?.id)throw Error('Spotify-account niet gevonden.');
      await walk(api,'/me/playlists?limit=50',page=>{for(const p of page)if(ID.test(p?.id||''))loaded.push(p);tell(loaded.length+' afspeellijsten geladen…');});
      userID=me.id;library=[...new Map(loaded.map(p=>[p.id,p])).values()];populate();
      tell(library.length+' afspeellijsten geladen, waarvan '+library.filter(p=>p.owner?.id===userID).length+' van jou.');
    }
    function setSource(meta,data){items=data.items;skipped=data.skipped;source=meta;dupes=duplicatePositions(items);selected=new Set(items.map((_,i)=>i));display=100;$('ultimate-name').value=(meta.name+' – kopie').slice(0,100);$('ultimate-scan-query').value='';$('ultimate-mode').value='all';render();onSourceReady?.();}
    function render(){
      const root=$('ultimate-list');root.replaceChildren();
      const q=$('ultimate-scan-query').value.trim().toLocaleLowerCase('nl');const mode=$('ultimate-mode').value;
      let positions=items.map((_,i)=>i).filter(i=>(mode!=='duplicates'||dupes.has(i))&&(mode!=='selected'||selected.has(i))&&(!q||((items[i].name+' '+items[i].artist).toLocaleLowerCase('nl').includes(q))));
      $('ultimate-summary').textContent=source?source.name+' · '+items.length+' kopieerbaar · '+dupes.size+' dubbele vermeldingen · '+selected.size+' geselecteerd'+(skipped?' · '+skipped+' niet kopieerbaar':''):'Nog geen playlist geladen.';
      for(const i of positions.slice(0,display)){
        const item=items[i],row=document.createElement('label');row.className='ultimate-track';const check=document.createElement('input');check.type='checkbox';check.checked=selected.has(i);check.setAttribute('aria-label','Selecteer '+item.name);check.disabled=busy;
        const info=document.createElement('span'),title=document.createElement('strong'),sub=document.createElement('small');title.textContent=item.name;sub.textContent=item.artist+(dupes.has(i)?' · Duplicaat':'');info.append(title,sub);row.append(check,info);root.append(row);
        check.onchange=()=>{if(check.checked)selected.add(i);else selected.delete(i);render();};
      }
      $('ultimate-more').hidden=positions.length<=display;
      $('ultimate-more').textContent='Meer tonen ('+Math.min(display,positions.length)+' / '+positions.length+')';
      controls();
    }
    async function load(id){
      requireConnection();if(!id)throw Error('Kies een playlist of plak de Spotify-playlistlink.');
      tell('Playlist openen…');const meta=await api('/playlists/'+id);
      const data=await readItems(api,id,total=>tell(total+' items gelezen…'));
      setSource({id,name:meta.name||'Spotify-playlist',owner:meta.owner?.id||null},data);
      tell('Playlist geladen. Kies nummers of selecteer de unieke vermeldingen. Er is niets gewijzigd in Spotify.');
    }
    function backup(){
      if(!source)return;
      const file=new Blob([JSON.stringify({format:'gass-playlist-v1',name:source.name,uris:items.map(x=>x.uri)},null,2)],{type:'application/json'});
      const url=URL.createObjectURL(file),a=document.createElement('a');a.href=url;a.download='gass-playlist-'+(source.name.replace(/[^\p{L}\p{N}-]+/gu,'-').slice(0,65)||'backup')+'.json';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);tell('Back-upbestand aangemaakt met '+items.length+' Spotify-verwijzingen. Geen audiobestanden.');
    }
    async function send(id,uris){
      let added=0;
      try{for(const batch of chunks(uris,100)){await api('/playlists/'+id+'/items',{method:'POST',body:JSON.stringify({uris:batch})});added+=batch.length;tell(added+' / '+uris.length+' items toegevoegd…');}}
      catch(e){throw Error('Gestopt na '+added+' bevestigde toevoegingen. Controleer de doelplaylist voordat je opnieuw probeert. '+e.message);}
      return added;
    }
    function chosen(){return items.filter((_,i)=>selected.has(i)).map(x=>x.uri);}
    async function copy(){
      requireConnection();const uris=chosen(),name=$('ultimate-name').value.trim();if(!uris.length||!name)throw Error('Selecteer nummers en geef de nieuwe playlist een naam.');
      if(!confirm('Nieuwe privéplaylist “'+name+'” maken met '+uris.length+' items? Je bronplaylist blijft intact.'))return;
      const p=await api('/me/playlists',{method:'POST',body:JSON.stringify({name,public:false})});if(!ID.test(p?.id||''))throw Error('Spotify gaf geen geldige playlist-ID terug. Controleer je bibliotheek.');
      try{const n=await send(p.id,uris);tell('Nieuwe playlist “'+name+'” gemaakt met '+n+' items.');}
      catch(e){throw Error('Playlist “'+name+'” bestaat mogelijk al. '+e.message);}
      finally{if(userID){library.push({id:p.id,name,owner:{id:userID}});populate();$('ultimate-target').value=p.id;}reload?.();}
    }
    async function append(){
      requireConnection();const id=$('ultimate-target').value;const destination=library.find(p=>p.id===id&&p.owner?.id===userID);if(!destination)throw Error('Vernieuw je playlists en kies een eigen doelplaylist.');
      if(id===source?.id)throw Error('Kies een andere doelplaylist.');
      tell('Bestaande doelplaylist controleren…');
      const existing=await readItems(path=>api(path,{fresh:true}),id);const known=new Set(existing.items.map(t=>t.uri));const add=unique(chosen()).filter(uri=>!known.has(uri));
      if(!add.length){tell('Geen nieuwe nummers: alle geselecteerde items staan al in de doelplaylist.');return;}
      if(!confirm(add.length+' nieuwe, unieke items toevoegen aan “'+destination.name+'”? Er wordt niets verwijderd.')){tell('Toevoegen geannuleerd.');return;}
      const n=await send(id,add);tell(n+' unieke items toegevoegd aan '+destination.name+'.');reload?.();
    }
    async function rename(){
      requireConnection();if(!source?.id||!userID||source.owner!==userID)throw Error('Alleen je eigen playlists kunnen hernoemd worden.');
      const name=$('ultimate-name').value.trim();if(!name)throw Error('Geef de playlist een naam.');
      if(!confirm('Hernoem “'+source.name+'” naar “'+name+'”? De inhoud blijft gelijk.'))return;
      await api('/playlists/'+source.id,{method:'PUT',body:JSON.stringify({name})});source.name=name;const p=library.find(p=>p.id===source.id);if(p)p.name=name;populate();render();tell('Playlist hernoemd.');reload?.();
    }
    $('ultimate-refresh').onclick=()=>run(refresh);
    $('ultimate-load').onclick=()=>run(()=>load($('ultimate-source').value));
    $('ultimate-import').onclick=()=>run(()=>{const id=playlistID($('ultimate-url').value);if(!id)throw Error('Plak een volledige Spotify-playlistlink of playlist-ID.');return load(id);});
    $('ultimate-file').onchange=()=>run(async()=>{const file=$('ultimate-file').files?.[0];if(!file)return;try{if(file.size>1500000)throw Error('Het bestand is te groot.');const data=parseBackup(await file.text());setSource({name:data.name||'Import',id:null,owner:null},data);tell('Back-up geopend. Tik op Nieuwe privéplaylist om de lijst te herstellen.');}finally{$('ultimate-file').value='';}});
    $('ultimate-select-all').onclick=()=>{selected=new Set(items.map((_,i)=>i));render();};$('ultimate-select-none').onclick=()=>{selected.clear();render();};$('ultimate-select-unique').onclick=()=>{selected=new Set(items.map((_,i)=>i).filter(i=>!dupes.has(i)));render();};
    $('ultimate-export').onclick=backup;$('ultimate-copy').onclick=()=>run(copy);$('ultimate-append').onclick=()=>run(append);$('ultimate-rename').onclick=()=>run(rename);
    $('ultimate-scan-query').oninput=()=>{display=100;render();};$('ultimate-mode').onchange=()=>{display=100;render();};$('ultimate-more').onclick=()=>{display+=100;render();};
    $('ultimate-search').onclick=()=>run(async()=>{requireConnection();const q=$('ultimate-query').value.trim();if(!q)throw Error('Vul een playlistzoekterm in.');const result=await api('/search?'+new URLSearchParams({q,type:'playlist',limit:'10'}));const root=$('ultimate-search-results');root.replaceChildren();for(const p of result.playlists?.items||[]){if(!ID.test(p?.id||''))continue;const b=document.createElement('button');b.type='button';b.className='btn secondary';b.textContent=p.name+' · '+(p.owner?.display_name||'Spotify');b.onclick=()=>run(()=>load(p.id));root.append(b);}tell(root.children.length?'Kies een gevonden playlist. Sommige Spotify-playlists zijn niet toegankelijk via de API.':'Geen playlists gevonden.');});
    function diag(){
      const s=apiState(),seconds=Math.max(0,Math.ceil((s.blockedUntil-Date.now())/1000));
      $('ultimate-api-status').textContent=(connected()?'Spotify gekoppeld':'Niet gekoppeld')+' · '+s.count+' API-aanvragen · '+(s.saved||0)+' uit cache · '+(s.joined||0)+' samengevoegd · '+(s.pending||0)+' in wachtrij'+(seconds?' · '+s.blockReason+' ('+seconds+'s)':'');
      const root=$('ultimate-api-log');root.replaceChildren();for(const r of s.log){const line=document.createElement('li');line.textContent=new Date(r.at).toLocaleTimeString('nl-NL')+' · '+r.method+' '+r.category+' · '+r.status;root.append(line);}
    }
    $('ultimate-api-refresh').onclick=diag;
    $('ultimate-api-test').onclick=async()=>{const b=$('ultimate-api-test');b.disabled=true;try{requireConnection();await api('/me',{fresh:true});$('ultimate-api-result').textContent='Account-API bereikbaar.';}catch(e){$('ultimate-api-result').textContent=e.message;}finally{b.disabled=false;diag();}};
    $('ultimate-api-clear').onclick=()=>{apiState().log.length=0;diag();};
    render();diag();
    return {diag,fromSearch(label,tracks){if(busy)return;const valid=tracks.map(t=>toItem({item:t})).filter(Boolean);const data={items:valid,skipped:tracks.length-valid.length};setSource({name:'Zoekresultaten '+label.slice(0,65),id:null,owner:null},data);tell('Zoekresultaten geladen. Kies nummers en maak een nieuwe playlist.');go?.();}};
  }
  global.GassUltimate={mount,createApi,playlistID,apiPath,readItems,duplicatePositions,parseBackup,chunks,unique};
})(typeof window==='undefined'?globalThis:window);
