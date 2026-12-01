/** Exclusive gain routing between direct WebAudio and HTMLMedia bridge.
 * During mediaElement.play() startup, the bridge stays nearly inaudible.
 */
export function switchAudioRoute(player,context,media,{idleMediaGain=.0001}={}){
  const now=context.currentTime;
  player.directRoute.gain.cancelScheduledValues(now);
  player.bridgeRoute?.gain.cancelScheduledValues(now);
  player.directRoute.gain.setTargetAtTime(media?0:1,now,.008);
  if(player.bridgeRoute)player.bridgeRoute.gain.setTargetAtTime(media?1:idleMediaGain,now,.008);
  player.outputRoute=media?"media":"direct";
  if(player.mediaElement)player.mediaElement.dataset.route=player.outputRoute;
}

// Shared output lifetime. The caller supplies an already protected audio
// input and a fresh media element for each attempt. No DOM/global transport
// state, decoder or DSP belongs to this owner.
export function createAudioOutputRouter({context,input,createMediaElement,isExternalPause=()=>false,onExternalPause=()=>{},onState=()=>{}}={}){
  if(!context?.createGain||!context.destination||typeof input?.connect!=="function"||typeof input?.disconnect!=="function")
    throw TypeError("audio output requires a context and input node");
  const directRoute=context.createGain();
  directRoute.gain.value=0;input.connect(directRoute);directRoute.connect(context.destination);
  let closed=false,playing=false,current=null,route="stopped",reason=null,epoch=0;
  const snapshot=()=>Object.freeze({playing,route,reason,mediaAvailable:typeof createMediaElement==="function"&&typeof context.createMediaStreamDestination==="function"});
  const report=(next,why=null)=>{route=next;reason=why;try{onState(snapshot());}catch{}};
  const mute=node=>{if(!node)return;node.gain.cancelScheduledValues(context.currentTime);node.gain.setValueAtTime(0,context.currentTime);};
  const owned=attempt=>!closed&&playing&&current===attempt;
  const switchTo=(attempt,media,why=null)=>{
    if(!owned(attempt))return;
    switchAudioRoute({directRoute,bridgeRoute:attempt.bridgeRoute,mediaElement:attempt.element},context,media,{idleMediaGain:0});
    report(media?"media":"direct",why);
  };
  function release(attempt){
    if(!attempt)return;
    // Remove ownership and handlers BEFORE pausing/stopping the stream.
    if(current===attempt)current=null;
    for(const [type,handler] of attempt.listeners)attempt.element?.removeEventListener(type,handler);
    attempt.listeners.length=0;
    try{mute(attempt.bridgeRoute);}catch{}
    if(attempt.bridgeRoute){
      try{input.disconnect(attempt.bridgeRoute);}catch{}
      try{attempt.bridgeRoute.disconnect();}catch{}
    }
    try{attempt.element?.pause();}catch{}
    if(attempt.element)try{attempt.element.srcObject=null;}catch{}
    for(const track of attempt.destination?.stream?.getTracks?.()??[])try{track.stop();}catch{}
    try{attempt.element?.remove?.();}catch{}
  }
  function stopOutput(why){
    ++epoch;playing=false;const prior=current;current=null;
    mute(directRoute);release(prior);report("stopped",why);
    return snapshot();
  }
  function pause(why="transport-paused"){
    return closed?snapshot():stopOutput(why);
  }
  function start(){
    if(closed)return Promise.reject(Error("audio output disposed"));
    if(playing)return current?.ready??Promise.resolve(snapshot());
    const token=++epoch;playing=true;
    switchAudioRoute({directRoute},context,false,{idleMediaGain:0});
    report("direct");
    if(closed||!playing||token!==epoch)return Promise.resolve(snapshot());
    if(!snapshot().mediaAvailable){report("direct","media-unavailable");return Promise.resolve(snapshot());}
    const attempt={element:null,destination:null,bridgeRoute:null,listeners:[],ready:null};
    current=attempt;
    const fail=why=>{
      if(!owned(attempt))return;
      switchTo(attempt,false,why);release(attempt);
    };
    const listen=(type,fn)=>{
      const handler=()=>{if(owned(attempt))fn();};
      attempt.element.addEventListener(type,handler);attempt.listeners.push([type,handler]);
    };
    try{
      attempt.element=createMediaElement();
      if(!owned(attempt)){release(attempt);return Promise.resolve(snapshot());}
      if(!attempt.element?.play||!attempt.element?.addEventListener||!attempt.element?.removeEventListener)
        throw TypeError("media element unavailable");
      attempt.destination=context.createMediaStreamDestination();
      attempt.bridgeRoute=context.createGain();attempt.bridgeRoute.gain.value=0;
      input.connect(attempt.bridgeRoute);attempt.bridgeRoute.connect(attempt.destination);
      attempt.element.srcObject=attempt.destination.stream;
      listen("playing",()=>{if(!attempt.element.paused)switchTo(attempt,true);});
      for(const type of ["waiting","stalled"])listen(type,()=>switchTo(attempt,false,type));
      listen("error",()=>fail("media-error"));
      listen("pause",()=>{
        let external=false;try{external=!!isExternalPause();}catch{}
        if(external){
          pause("external-pause");
          try{onExternalPause();}catch{}
        }else switchTo(attempt,false,"media-paused");
      });
      // play() is invoked in the initiating call stack, not after an await.
      // A late settlement never mutates a newer element or direct route.
      attempt.ready=Promise.resolve(attempt.element.play()).then(()=>{
        if(owned(attempt)&&!attempt.element.paused)switchTo(attempt,true);
        return snapshot();
      },()=>{fail("media-play-rejected");return snapshot();});
      return attempt.ready;
    }catch{fail("media-start-failed");return Promise.resolve(snapshot());}
  }
  function dispose(){
    if(closed)return;closed=true;stopOutput("disposed");
    try{input.disconnect(directRoute);}catch{}
    directRoute.disconnect();
  }
  return Object.freeze({start,pause,dispose,get state(){return snapshot();}});
}

// Optional OS transport controls. One owner per injected MediaSession;
// obsolete disposals cannot unregister a successor's handlers.
const mediaOwners=new WeakMap();
export function bindAudioMediaSession({session,commands={},createMetadata}={}){
  const owner={},installed=new Set();
  if(session&&typeof session.setActionHandler==="function"){
    mediaOwners.set(session,owner);
    for(const action of ["play","pause","stop","seekto"]){
      try{
        const fn=commands[action];
        session.setActionHandler(action,typeof fn==="function"?event=>{
          if(mediaOwners.get(session)!==owner)return;
          if(action==="seekto"&&(!Number.isFinite(event?.seekTime)||event.seekTime<0))return;
          try{Promise.resolve(fn(action==="seekto"?event.seekTime:undefined)).catch(()=>{});}catch{}
        }:null);
        installed.add(action);
      }catch{}
    }
  }
  return Object.freeze({
    update({playing,title}={}){
      if(!session||mediaOwners.get(session)!==owner)return false;
      try{if(typeof createMetadata==="function"&&typeof title==="string")session.metadata=createMetadata(title);session.playbackState=playing?"playing":"paused";return true;}catch{return false;}
    },
    dispose(){
      if(!session||mediaOwners.get(session)!==owner)return;
      mediaOwners.delete(session);
      for(const action of installed)try{session.setActionHandler(action,null);}catch{}
      try{session.playbackState="none";session.metadata=null;}catch{}
    }
  });
}
