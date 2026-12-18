/* Shared Spotify playback router. Only runs on a user-initiated play command. */
(function(g){'use strict';
const abort=signal=>{if(signal?.aborted)throw new DOMException('Afgebroken','AbortError');};
const is404=e=>/^Spotify 404(?:\b|:)/.test(e?.message||'');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function create({api,player,device,connected,initialize=()=>{},stopOther=()=>{},state=()=>({}),wait=sleep,onStatus=()=>{}}){
 let running=false,pendingStart=null,pauseBusy=false;
 function guard(signal){abort(signal);const s=state();if(s.stopped||s.blockedUntil>Date.now())throw Error('Spotify API gepauzeerd. Wacht tot de limiet voorbij is of hervat de API in het Lab.');}
 async function localReady(signal){
  if(!connected())throw Error('Meld je eerst aan bij Spotify.');
  guard(signal);
  if(!player())initialize();
  const p=player();
  if(!p)throw Error('Spotify-audiospeler wordt geladen of is niet beschikbaar. Open Gass in Safari, zorg dat Premium actief is en tik opnieuw op een nummer.');
  // Call activation directly inside the originating click, before any Web API request.
  try{await p.activateElement();}catch(e){throw Error('Audio activeren mislukt. Tik opnieuw op afspelen in Safari. '+(e.message||''));}
  for(let i=0;i<20&&!device();i++){guard(signal);await wait(150);}
  guard(signal);
  const target=device();
  if(!target)throw Error('Spotify-webspeler heeft nog geen apparaat-ID. Wacht op “Speler klaar” bij Instellingen en tik opnieuw op het nummer.');
  return {p,target};
 }
 async function runStart({body=null,target='',signal}={}){
  if(running)throw Error('Er wordt al een nummer gestart. Wacht een moment.');
  if(!connected())throw Error('Meld je eerst aan bij Spotify.');
  running=true;
  try{
   guard(signal);
   const explicit=String(target||'');
   let local=null;
   // An explicitly selected external Connect device must not be silently replaced.
   if(!explicit||explicit===device()){local=await localReady(signal);target=local.target;}
   else target=explicit;
   guard(signal);stopOther();
   const path='/me/player/play?'+new URLSearchParams({device_id:target});
   const options={method:'PUT',signal,...(body===null?{}:{body:JSON.stringify(body)})};
   onStatus('Spotify start op het gekozen apparaat…');
   let recovered=false;
   try{await api(path,options);}
   catch(e){
    // No repeated request for throttling, authentication, forbidden, or other errors.
    if(!is404(e)||!local)throw e;
    guard(signal);if(device()!==target)throw Error('De Spotify-speler is opnieuw verbonden. Tik opnieuw op het nummer.');
    onStatus('Spotify-apparaat activeren…');
    await api('/me/player',{method:'PUT',signal,body:JSON.stringify({device_ids:[target],play:false})});
    // Spotify does not guarantee ordering between Player operations.
    await wait(800);guard(signal);
    if(device()!==target)throw Error('De Spotify-speler is opnieuw verbonden. Tik opnieuw op het nummer.');
    await api(path,options);recovered=true;
   }
   if(!local)return {target,recovered,verified:false,external:true};
   // Verify locally with the SDK, never with repeated Web API requests.
   const expected=body?.uris?.[0]||body?.offset?.uri||null;
   for(let i=0;i<6;i++){
    abort(signal);
    try{const s=await local.p.getCurrentState();if(s&&!s.paused&&(!expected||s.track_window?.current_track?.uri===expected))return {target,recovered,verified:true,external:false};}catch{}
    if(i<5)await wait(300);
   }
   return {target,recovered,verified:false,external:false};
  }finally{running=false;}
 }
 function start(options={}){
  if(pauseBusy||pendingStart)return Promise.reject(Error('Er wordt al een nummer gestart of gepauzeerd. Wacht een moment.'));
  const controller=new AbortController(),external=options.signal;
  const forward=()=>controller.abort();if(external?.aborted)forward();else external?.addEventListener('abort',forward,{once:true});
  const task=runStart({...options,signal:controller.signal});
  pendingStart={controller,task};
  return task.finally(()=>{external?.removeEventListener('abort',forward);if(pendingStart?.task===task)pendingStart=null;});
 }
 async function pause(){
  if(!connected())throw Error('Meld je eerst aan bij Spotify.');
  if(pauseBusy)return {pending:true};
  pauseBusy=true;
  try{
   // Cancel an unfinished start before pausing, so a late retry cannot resume music.
   const pending=pendingStart;
   if(pending){pending.controller.abort();try{await pending.task;}catch{}}
   const p=player();let local=null;
   if(p){try{local=await p.getCurrentState();}catch{}}
   if(local){if(local.paused)return {local:true,alreadyPaused:true};await p.pause();return {local:true};}
   // No SDK state: one explicit command to the active Spotify Connect device.
   // The normal scheduler applies the existing 429 cooldown and emergency stop.
   guard();await api('/me/player/pause',{method:'PUT'});return {local:false};
  }finally{pauseBusy=false;}
 }
 function message(result){return result.verified?'Speelt af op dit apparaat.':result.external?'Spotify-opdracht geaccepteerd op het gekozen Connect-apparaat.':'Spotify heeft de opdracht geaccepteerd, maar de webspeler bevestigt nog geen audio. Tik op Afspelen in de speler als je niets hoort.';}
 return {start,pause,message};
}
g.GassPlayback={create,is404};
})(typeof window==='undefined'?globalThis:window);
