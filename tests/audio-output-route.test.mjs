import test from "node:test";
import assert from "node:assert/strict";
import {createAudioOutputRouter,bindAudioMediaSession,switchAudioRoute} from "../web-demo/audio-route.mjs";

function fixture({media=true,onState=()=>{}}={}){
  const nodes=[],elements=[];
  const node=()=>{const n={targets:new Set(),gain:{value:1,cancelScheduledValues(){},setTargetAtTime(v){this.value=v;},setValueAtTime(v){this.value=v;}},
    connect(target){this.targets.add(target);return target;},disconnect(target){if(target)this.targets.delete(target);else this.targets.clear();}};nodes.push(n);return n;};
  const input=node(),destination={};
  const context={destination,currentTime:0,createGain:node};
  if(media)context.createMediaStreamDestination=()=>{const n=node(),track={stopped:false,stop(){this.stopped=true;}};
    n.stream={getTracks:()=>[track]};return n;};
  const createMediaElement=()=>{
    let resolve,reject;
    class Element extends EventTarget{
      paused=true;srcObject=null;dataset={};removed=false;
      play(){return new Promise((ok,no)=>{resolve=()=>{this.paused=false;ok();};reject=no;});}
      pause(){this.paused=true;this.dispatchEvent(new Event("pause"));}
      remove(){this.removed=true;}
      playing(){this.paused=false;this.dispatchEvent(new Event("playing"));}
      settle(){resolve();}
      fail(){reject(Error("play rejected"));}
    }
    const e=new Element();elements.push(e);return e;
  };
  let external=false,pauses=0;
  const output=createAudioOutputRouter({context,input,createMediaElement,isExternalPause:()=>external,onExternalPause:()=>pauses++,onState});
  const direct=nodes[1];
  const bridge=()=>[...input.targets].find(n=>n!==direct);
  return {context,input,output,elements,direct,bridge,external:()=>{external=true;},pauses:()=>pauses};
}

test("existing route contract remains compatible; shared output is exclusive",()=>{
  const f=fixture();const p={directRoute:f.direct,bridgeRoute:f.context.createGain()};
  switchAudioRoute(p,f.context,false);assert.equal(p.bridgeRoute.gain.value,.0001);
  switchAudioRoute(p,f.context,true);assert.equal(p.directRoute.gain.value,0);assert.equal(p.bridgeRoute.gain.value,1);
  f.output.dispose();
});

test("direct fallback, actual media readiness and physical pause mute both paths",async()=>{
  const f=fixture(),ready=f.output.start(),element=f.elements[0],bridge=f.bridge(),track=element.srcObject.getTracks()[0];
  assert.equal(f.direct.gain.value,1);assert.equal(bridge.gain.value,0);
  element.settle();await ready;
  assert.equal(f.output.state.route,"media");assert.equal(f.direct.gain.value,0);assert.equal(bridge.gain.value,1);
  element.dispatchEvent(new Event("waiting"));
  assert.equal(f.output.state.route,"direct");assert.equal(f.direct.gain.value,1);assert.equal(bridge.gain.value,0);
  element.playing();assert.equal(f.output.state.route,"media");
  element.pause();assert.equal(f.output.state.route,"direct");assert.equal(f.pauses(),0);
  element.playing();f.external();element.pause();
  assert.equal(f.output.state.route,"stopped");assert.equal(f.direct.gain.value,0);assert.equal(bridge.gain.value,0);
  assert.equal(f.pauses(),1);assert.equal(track.stopped,true);assert.equal(element.srcObject,null);
  assert.equal(f.input.targets.size,1);f.output.dispose();assert.equal(f.input.targets.size,0);
});

test("late old play success and failure never affect newer output or media element",async()=>{
  const f=fixture();
  const old=f.output.start(),e0=f.elements[0];f.output.pause();
  const next=f.output.start(),e1=f.elements[1];e1.settle();await next;
  e0.settle();await old;e0.dispatchEvent(new Event("error"));e0.pause();
  assert.equal(f.output.state.route,"media");assert.ok(e1.srcObject);assert.equal(e1.paused,false);
  f.output.pause();const pending=f.output.start(),e2=f.elements[2];f.output.pause();
  const current=f.output.start(),e3=f.elements[3];e3.settle();await current;
  e2.fail();await pending;assert.equal(f.output.state.route,"media");assert.ok(e3.srcObject);
  f.output.dispose();assert.equal(e3.srcObject,null);assert.equal(f.input.targets.size,0);
  await assert.rejects(f.output.start(),/disposed/);
});

test("failed and unsupported media keep direct output until explicit pause",async()=>{
  const f=fixture(),p=f.output.start(),e=f.elements[0];e.fail();await p;
  assert.equal(f.output.state.reason,"media-play-rejected");assert.equal(f.direct.gain.value,1);assert.equal(f.input.targets.size,1);
  f.output.pause();assert.equal(f.direct.gain.value,0);f.output.dispose();
  const g=fixture({media:false});await g.output.start();assert.equal(g.output.state.reason,"media-unavailable");
  assert.equal(g.direct.gain.value,1);g.output.dispose();
});

test("media session routes only current finite transport commands and releases handlers",()=>{
  const session={handlers:new Map(),setActionHandler(name,fn){this.handlers.set(name,fn);}};
  const values=[],old=bindAudioMediaSession({session,commands:{play:()=>values.push("old")}});
  const oldPlay=session.handlers.get("play");
  const next=bindAudioMediaSession({session,commands:{play:()=>values.push("play"),seekto:s=>values.push(s)},createMetadata:title=>({title})});
  oldPlay();old.dispose();session.handlers.get("play")();session.handlers.get("seekto")({seekTime:-1});session.handlers.get("seekto")({seekTime:2.5});
  assert.deepEqual(values,["play",2.5]);assert.equal(next.update({playing:true,title:"track"}),true);
  assert.equal(session.playbackState,"playing");assert.deepEqual(session.metadata,{title:"track"});
  next.dispose();assert.equal(session.handlers.get("play"),null);assert.equal(session.playbackState,"none");
});

test("synchronous observation callbacks cannot revive a disposed router or overwrite a replacement attempt",async()=>{
  let f,swapped=false,restart;
  f=fixture({onState:state=>{
    if(state.playing&&state.route==="direct"&&!swapped){
      swapped=true;f.output.pause();restart=f.output.start();
    }
    if(state.reason==="disposed")assert.equal(f.output.state.playing,false);
  }});
  await f.output.start();
  assert.equal(f.elements.length,1,"only the replacement may allocate a stream");
  f.elements[0].settle();await restart;
  assert.equal(f.output.state.route,"media");
  f.output.dispose();assert.equal(f.input.targets.size,0);
  let g,late;
  g=fixture({onState:state=>{if(state.reason==="disposed")late=g.output.start().catch(e=>e.message);}});
  const first=g.output.start();g.elements[0].settle();await first;
  g.output.dispose();assert.match(await late,/disposed/);
  assert.equal(g.elements.length,1);assert.equal(g.input.targets.size,0);
});
