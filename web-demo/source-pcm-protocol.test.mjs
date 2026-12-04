import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createSourcePCMRenderer,chooseSourceWindowStart} from "./source-pcm-renderer.mjs";
import {createGranularTimePitch} from "./source-granular.mjs";
import {createSpectralTimePitch} from "./source-spectral.mjs";

// A deterministic real Worklet-class harness: no wall-clock sleeps, mock only
// AudioWorkletProcessor's port. The imported renderer is the production module.
const source=readFileSync(new URL("./source-pcm.worklet.js",import.meta.url),"utf8")
  .replace(/^import [^\n]+\n/gm,"");
function processor(options){
  const messages=[];
  let Worklet;
  class FakeAudioWorkletProcessor{
    constructor(){
      this.port={
        postMessage(data){messages.push(data);},
        close(){},
        onmessage:null
      };
    }
  }
  new Function("AudioWorkletProcessor","registerProcessor",
    "createSourcePCMRenderer","createGranularTimePitch","createSpectralTimePitch","sampleRate",source)(
    FakeAudioWorkletProcessor,
    (name,constructor)=>{assert.equal(name,"audio-lab-source-pcm");Worklet=constructor;},
    createSourcePCMRenderer,createGranularTimePitch,createSpectralTimePitch,48000
  );
  return {p:new Worklet({processorOptions:options}),messages};
}
test("PV keeps the same audio when an inactive loop range is edited",()=>{
  const wav=readFileSync(new URL("./test-fixtures/meta-piano-a0-cc0-3s-48khz.wav",import.meta.url));
  let offset=12;
  while(offset+8<wav.length&&wav.toString("ascii",offset,offset+4)!=="data"){
    const size=wav.readUInt32LE(offset+4);offset+=8+size+(size%2);
  }
  assert.equal(wav.toString("ascii",offset,offset+4),"data");
  const recorded=Float32Array.from({length:16384},(_,i)=>
    wav.readInt16LE(offset+8+(48000+i)*2)/32768);
  const tone=Float32Array.from({length:16384},(_,i)=>.25*Math.sin(2*Math.PI*440*i/48000));
  for(const pcm of [tone,recorded]){
  const options={sourceFrames:16384,sourceSampleRate:48000,channelCount:1,
    startFrame:4096,speed:0.75,processingMode:"pv",pitchSemitones:0.5,
    loopEnabled:false,loopStartFrame:0,loopEndFrame:16384};
  const edited=processor(options).p,control=processor(options).p;
  for(const p of [edited,control]){
    p.port.onmessage({data:{type:"window",start:0,channels:[pcm.slice()],requestId:1}});
    p.port.onmessage({data:{type:"command",op:"play",requestId:2}});
    for(let i=0;i<24;i++)p.process([],[[new Float32Array(128)]]);
  }
  edited.port.onmessage({data:{type:"loop-config",op:"configuration",a:1000,b:14000,
    enabled:false,endpoints:[],requestId:3}});
  for(let i=0;i<12;i++){
    const a=[new Float32Array(128)],b=[new Float32Array(128)];
    edited.process([],[a]);control.process([],[b]);
    assert.deepEqual(a[0],b[0],"an inactive range edit must not alter the audio");
  }
  }
});
test("PV loop edits outside the active analysis region retain output at signed and zero speeds",()=>{
  for(const speed of [-0.75,0,0.75]){
    const options={sourceFrames:16384,sourceSampleRate:48000,channelCount:1,
      startFrame:8192,speed,processingMode:"pv",pitchSemitones:.5,
      loopEnabled:true,loopStartFrame:0,loopEndFrame:16384};
    const edited=processor(options).p,control=processor(options).p;
    const pcm=Float32Array.from({length:16384},(_,i)=>.25*Math.sin(2*Math.PI*440*i/48000));
    for(const p of [edited,control]){
      p.port.onmessage({data:{type:"window",start:0,channels:[pcm.slice()],requestId:1}});
      p.port.onmessage({data:{type:"command",op:"play",requestId:2}});
      for(let i=0;i<16;i++)p.process([],[[new Float32Array(128)]]);
    }
    edited.port.onmessage({data:{type:"loop-config",op:"configuration",a:1000,b:15000,
      enabled:true,endpoints:[{start:0,channels:[pcm.slice()]},{start:0,channels:[pcm.slice()]}],requestId:3}});
    for(let i=0;i<8;i++){
      const a=[new Float32Array(128)],b=[new Float32Array(128)];
      edited.process([],[a]);control.process([],[b]);
      assert.deepEqual(a[0],b[0],`unreached bounds must not alter PCM at ${speed}x`);
    }
  }
});
test("an unserviced PCM refill stays one in-flight request for 240 quanta",()=>{
  const {p,messages}=processor({
    sourceFrames:1_000_000,sourceSampleRate:48000,
    channelCount:1,startFrame:10_000,speed:8
  });
  p.port.onmessage({data:{type:"command",op:"play",requestId:1}});
  for(let i=0;i<240;i++)p.process([],[[new Float32Array(128)]]);
  const requests=messages.filter(x=>x.type==="need-window");
  assert.equal(requests.length,1,"unserviced PCM must not flood the host");
  const id=requests[0].refillId;
  assert.equal(typeof id,"number");
  assert.ok(p.renderer.timeline.state.sourceFrame>250_000,
    "the committed output clock must continue through underrun");
  p.port.onmessage({data:{type:"window",requestId:2,
    refillId:id+99,start:0,channels:[new Float32Array(65536)]}});
  for(let i=0;i<80;i++)p.process([],[[new Float32Array(128)]]);
  assert.equal(messages.filter(x=>x.type==="need-window").length,1,
    "stale host response must not release the pending request");
  p.port.onmessage({data:{type:"window",requestId:3,
    refillId:id,start:0,channels:[new Float32Array(65536)]}});
  p.process([],[[new Float32Array(128)]]);
  const next=messages.filter(x=>x.type==="need-window");
  assert.equal(next.length,2,"a processed refill permits exactly one new request");
  assert.notEqual(next[1].refillId,id);
});

test("atomic loop-config switches source bounds with endpoint PCM in same handler",()=>{
  const {p,messages}=processor({
    sourceFrames:1000,sourceSampleRate:48000,
    channelCount:1,startFrame:3,speed:1,
    loopEnabled:true,loopStartFrame:0,loopEndFrame:990
  });
  p.port.onmessage({data:{type:"window",start:0,
    channels:[new Float32Array(20).fill(.25)],pin:"A",requestId:1}});
  p.port.onmessage({data:{type:"window",start:970,
    channels:[new Float32Array(20).fill(.25)],pin:"B",requestId:2}});
  p.port.onmessage({data:{type:"command",op:"play",requestId:3}});
  p.process([],[[new Float32Array(4)]]);
  const loop={type:"loop-config",op:"bounds",a:400,b:420,enabled:true,requestId:4,
    endpoints:[
      {start:400,channels:[new Float32Array(20).fill(.5)]},
      {start:400,channels:[new Float32Array(20).fill(.5)]}
    ]};
  p.port.onmessage({data:loop});
  const receipt=messages.find(x=>x.type==="command-accepted"&&x.requestId===4);
  assert.equal(receipt.loopStartFrame,400);
  assert.equal(receipt.loopEndFrame,420);
  const output=[new Float32Array(4)];
  p.process([],[output]);
  assert.deepEqual(Array.from(output[0]),[.5,.5,.5,.5]);
  assert.equal(p.renderer.statistics.missingFrames,0);
});

test("command ACK alone does not claim a rendered output quantum",()=>{
  const {p,messages}=processor({sourceFrames:2048,sourceSampleRate:48000,
    channelCount:1,startFrame:60,speed:1});
  p.port.onmessage({data:{type:"window",start:0,
    channels:[new Float32Array(2048).fill(.4)],requestId:1}});
  p.port.onmessage({data:{type:"command",op:"play",requestId:2}});
  assert.equal(messages.filter(m=>m.type==="render-applied").length,0,
    "accepted play must not be reported as rendered before process()");
  const out=[new Float32Array(128)];
  p.process([],[out]);
  const seen=messages.filter(m=>m.type==="render-applied");
  assert.equal(seen.length,1);
  assert.equal(seen[0].requestId,2);
  assert.equal(seen[0].sourceFrame,60);
  assert.equal(seen[0].missingFramesInBlock,0);
  assert.equal(seen[0].running,true);
  assert.ok(out[0].every(x=>Math.abs(x-.4)<1e-6));
  p.process([],[out]);
  assert.equal(messages.filter(m=>m.type==="render-applied").length,1,
    "one control request must have one render disposition");
});

test("multiple accepted edits before next quantum supersede prior render claims",()=>{
  const {p,messages}=processor({sourceFrames:4096,sourceSampleRate:48000,
    channelCount:1,startFrame:40,speed:1});
  p.port.onmessage({data:{type:"window",start:0,
    channels:[new Float32Array(4096).fill(.3)],requestId:1}});
  p.port.onmessage({data:{type:"command",op:"play",requestId:2}});
  p.port.onmessage({data:{type:"command",op:"speed",speed:2,requestId:3}});
  p.port.onmessage({data:{type:"seek-window",frame:101,start:0,
    channels:[new Float32Array(4096).fill(.3)],requestId:4}});
  assert.deepEqual(messages.filter(m=>m.type==="render-superseded")
    .map(m=>[m.requestId,m.supersededBy]),[[2,3],[3,4]]);
  assert.equal(messages.filter(m=>m.type==="render-applied").length,0);
  p.process([],[[new Float32Array(128)]]);
  const rendered=messages.filter(m=>m.type==="render-applied");
  assert.equal(rendered.length,1);
  assert.equal(rendered[0].requestId,4);
  assert.equal(rendered[0].sourceFrame,101);
  assert.equal(rendered[0].running,true);
});

test("pause receipt reports a silent output quantum without pretending sound played",()=>{
  const {p,messages}=processor({sourceFrames:1024,sourceSampleRate:48000,
    channelCount:1,speed:1});
  p.port.onmessage({data:{type:"command",op:"pause",requestId:19}});
  const out=[new Float32Array(128).fill(.2)];
  p.process([],[out]);
  assert.ok(out[0].every(x=>x===0));
  const observed=messages.find(m=>m.type==="render-applied");
  assert.equal(observed.requestId,19);
  assert.equal(observed.running,false);
  assert.equal(observed.missingFramesInBlock,0);
});

test("atomic scratch preserves Granular overlap and renders the held destination PCM",()=>{
  const frames=65536,sr=48000;
  const channels=[new Float32Array(frames),new Float32Array(frames)];
  for(let i=0;i<frames;i++){
    const value=i<32768?.17:.63;
    channels[0][i]=value;
    channels[1][i]=-value*.5;
  }
  const {p,messages}=processor({sourceFrames:frames,sourceSampleRate:sr,
    channelCount:2,startFrame:10000,speed:0,processingMode:"granular"});
  p.port.onmessage({data:{type:"window",requestId:1,start:0,channels}});
  p.port.onmessage({data:{type:"command",op:"play",requestId:2}});
  for(let i=0;i<4;i++)
    p.process([],[[new Float32Array(128),new Float32Array(128)]]);
  const grainEpoch=p.granular.state.outputFrames;
  assert.ok(grainEpoch>=512);
  p.port.onmessage({data:{type:"scrub",requestId:3,frame:40000,speed:0}});
  const ack=messages.find(m=>m.type==="command-accepted"&&m.requestId===3);
  assert.equal(ack.op,"scrub");assert.equal(ack.speed,0);
  assert.equal(ack.sourceFrame,40000);
  assert.equal(p.granular.state.outputFrames,grainEpoch,
    "scrubbing must not clear the overlap epoch at every pointer movement");
  let output;
  for(let i=0;i<3;i++){
    output=[new Float32Array(128),new Float32Array(128)];
    p.process([],[output]);
  }
  assert.ok(output[0].every(x=>Math.abs(x-.63)<.015),
    {output:Array.from(output[0].slice(0,4))});
  assert.ok(output[1].every(x=>Math.abs(x+.315)<.015));
  assert.equal(p.renderer.statistics.missingFrames,0);
  const receipt=messages.find(m=>m.type==="render-applied"&&m.requestId===3);
  assert.equal(receipt.missingFramesInBlock,0);
  assert.equal(receipt.running,true);
  p.port.onmessage({data:{type:"scrub",requestId:4,frame:40000,speed:-1}});
  assert.equal(messages.find(m=>m.type==="command-accepted"&&m.requestId===4).speed,-1);
  assert.equal(p.granular.state.outputFrames,grainEpoch+384);
  p.process([],[[new Float32Array(128),new Float32Array(128)]]);
  assert.ok(p.renderer.timeline.state.sourceFrame<40000,
    "reverse scratch must advance actual audio source time backwards");
  assert.equal(messages.filter(m=>m.type==="error").length,0);
});

test("render progress publishes the actual signed source speed and A/B bounds for display",()=>{
  const {p,messages}=processor({sourceFrames:4096,sourceSampleRate:48000,
    channelCount:1,startFrame:1000,speed:-1,loopEnabled:true,
    loopStartFrame:500,loopEndFrame:3000});
  p.port.onmessage({data:{type:"command",op:"play",requestId:1}});
  for(let i=0;i<8;i++)p.process([],[[new Float32Array(128)]]);
  const progress=messages.find(x=>x.type==="progress");
  assert.ok(progress,"render thread must send a snapshot after eight real blocks");
  assert.equal(progress.running,true);
  assert.equal(progress.speed,-1);
  assert.equal(progress.loopEnabled,true);
  assert.equal(progress.loopStartFrame,500);
  assert.equal(progress.loopEndFrame,3000);
  assert.equal(progress.sourceFrame,p.renderer.timeline.state.sourceFrame);
  assert.equal(progress.revision,p.renderer.timeline.state.revision);
  assert.equal(progress.outputTime,null,
    "non-browser Worklet harness has no real audio clock and must not invent it");
});

test("cold PV loop jump prefetches after ACK before the next periodic poll",()=>{
  // Match the progressive browser case: two aligned 8192-frame endpoints,
  // no pre-existing playback window at A, and a controlled 5-quantum refill.
  // A=48000 leaves only 1152 frames in its aligned endpoint window.
  const sourceFrames=960000;
  const pcm=(start,count)=>Float32Array.from({length:count},(_,i)=>
    .25*Math.sin(2*Math.PI*440*(start+i)/48000));
  for(const phase of [0,1,7]){
    const {p,messages}=processor({
      sourceFrames,sourceSampleRate:48000,channelCount:1,
      startFrame:200000,speed:1,processingMode:"pv"
    });
    const send=data=>p.port.onmessage({data});
    const step=()=>p.process([],[[new Float32Array(128)]]);
    const initial=chooseSourceWindowStart(200000,sourceFrames,65536,1);
    send({type:"window",start:initial,channels:[pcm(initial,65536)],requestId:1});
    send({type:"command",op:"play",requestId:2});
    for(let i=0;i<16+phase;i++)step();
    const offset=messages.length;
    send({type:"loop-config",op:"configuration",a:48000,b:96000,enabled:true,
      endpoints:[{start:40960,channels:[pcm(40960,8192)]},
        {start:90112,channels:[pcm(90112,8192)]}],requestId:3});
    let pending=null,seen=offset;
    for(let quantum=1;quantum<=30;quantum++){
      // Observe messages before each render, then service a single request
      // after five quanta. The phase-zero old implementation misses 384 frames.
      for(const m of messages.slice(seen)){
        if(m.type==="need-window"){
          assert.equal(pending,null,"one in-flight refill");
          pending={...m,due:quantum+4};
        }
      }
      seen=messages.length;
      if(pending&&quantum>=pending.due){
        const start=chooseSourceWindowStart(pending.frame,sourceFrames,65536,1);
        send({type:"window",start,channels:[pcm(start,65536)],
          refillId:pending.refillId,requestId:4});
        pending=null;
      }
      step();
    }
    assert.equal(p.renderer.statistics.missingFrames,0,
      "cold loop must not exhaust its endpoint before timely host refill");
    const events=messages.slice(offset);
    const ack=events.findIndex(m=>m.type==="command-accepted"&&m.requestId===3);
    const request=events.findIndex(m=>m.type==="need-window");
    const rendered=events.findIndex(m=>m.type==="render-applied"&&m.requestId===3);
    assert.ok(ack>=0&&request>ack&&rendered>request,"ACK then refill then render");
    assert.equal(events[request].frame,49152,"request the first uncovered analysis frame");
    assert.equal(events.filter(m=>m.type==="error").length,0);
  }
});

test("PV same-direction speed edits preserve delayed source refills",()=>{
  const sourceFrames=960000,startFrame=200000;
  const {p,messages}=processor({sourceFrames,sourceSampleRate:48000,
    channelCount:1,startFrame,speed:6,processingMode:"pv",pitchSemitones:3.6});
  let requestId=0,seen=0,block=0;
  const pending=[];
  const send=data=>p.port.onmessage({data:{...data,requestId:++requestId}});
  const install=(frame,refillId)=>{
    const start=chooseSourceWindowStart(frame,sourceFrames,65536,6);
    const pcm=Float32Array.from({length:65536},(_,i)=>.2*Math.sin((start+i)*.057));
    send({type:"window",start,channels:[pcm],refillId});
  };
  install(startFrame);
  send({type:"command",op:"play"});
  for(block=0;block<240;block++){
    // A 60 Hz control update can arrive before an eight-quantum decoder read.
    if(block%6===0)send({type:"command",op:"speed",speed:6-block*.012});
    for(let i=pending.length-1;i>=0;i--){
      if(pending[i].due<=block){
        const item=pending.splice(i,1)[0];
        install(item.frame,item.refillId);
      }
    }
    p.process([],[[new Float32Array(128)]]);
    for(const m of messages.slice(seen)){
      if(m.type==="need-window")pending.push({...m,due:block+8});
    }
    seen=messages.length;
  }
  assert.equal(p.renderer.statistics.missingFrames,0);
  const requests=messages.filter(m=>m.type==="need-window");
  const accepts=messages.filter(m=>m.type==="window-accepted");
  assert.equal(requests.length,3,"analysis-aware lookahead starts one additional future refill");
  assert.equal(accepts.length,1+requests.length-pending.length);
  assert.ok(pending.length<=1,"one in-flight refill remains bounded");
  let coveredEnd=chooseSourceWindowStart(startFrame,sourceFrames,65536,6)+65536;
  for(const request of requests){
    assert.equal(request.frame,coveredEnd,"no duplicate refill of already covered PCM");
    coveredEnd=chooseSourceWindowStart(request.frame,sourceFrames,65536,6)+65536;
  }
  assert.equal(messages.filter(m=>m.type==="error").length,0);
  assert.ok(messages.filter(m=>m.type==="command-accepted"&&m.op==="speed")
    .every(m=>m.refillInvalidated===false));
});

test("direction and zero boundaries still invalidate old source refills",()=>{
  const {p,messages}=processor({sourceFrames:960000,sourceSampleRate:48000,
    channelCount:1,startFrame:200000,speed:2});
  let requestId=0;
  const send=data=>p.port.onmessage({data:{...data,requestId:++requestId}});
  send({type:"command",op:"play"});
  for(const speed of [1,-1,-2,0,1]){
    p.process([],[[new Float32Array(128)]]);
    const previous=p.pendingRequest;
    assert.notEqual(previous,null);
    const invalidated=Math.sign(p.renderer.timeline.state.speed)!==Math.sign(speed);
    send({type:"command",op:"speed",speed});
    assert.equal(messages.findLast(m=>m.type==="command-accepted").refillInvalidated,invalidated);
    assert.equal(p.pendingRequest,invalidated?null:previous);
  }
});

test("in-place model switch retains clock and PCM and rejects an invalid choice",()=>{
  const {p,messages}=processor({sourceFrames:32768,sourceSampleRate:48000,
    channelCount:1,startFrame:4096,speed:.5,processingMode:"pv",pitchSemitones:3});
  const pcm=Float32Array.from({length:32768},(_,i)=>.25*Math.sin(2*Math.PI*440*i/48000));
  p.port.onmessage({data:{type:"window",start:0,channels:[pcm],requestId:1}});
  p.port.onmessage({data:{type:"command",op:"play",requestId:2}});
  for(let i=0;i<24;i++)p.process([],[[new Float32Array(128)]]);
  const frame=p.renderer.timeline.state.sourceFrame,stats=p.renderer.statistics;
  p.port.onmessage({data:{type:"model-select",mode:"spectral",requestId:3}});
  assert.equal(p.processingMode,"pv");
  const out=[new Float32Array(128)];p.process([],[out]);
  assert.equal(p.processingMode,"spectral");
  assert.equal(p.renderer.timeline.state.sourceFrame,frame+64);
  assert.equal(p.renderer.statistics.renderedFrames,stats.renderedFrames+128);
  assert.equal(p.renderer.statistics.windowCount,stats.windowCount);
  assert.equal(p.renderer.statistics.missingFrames,stats.missingFrames);
  assert.equal(p.synth.state.pitchSemitones,3);
  assert.ok(out[0].some(x=>Math.abs(x)>.01));
  assert.ok(messages.some(x=>x.type==="render-applied"&&x.requestId===3&&x.processingMode==="spectral"&&x.sourceFrame===frame));
  p.port.onmessage({data:{type:"model-select",mode:"invalid",requestId:4}});
  assert.ok(messages.some(x=>x.type==="error"&&x.requestId===4));
  assert.equal(p.processingMode,"spectral");assert.equal(p.running,true);
});

test("model candidate misses or throws without interrupting old output",()=>{
  const {p,messages}=processor({sourceFrames:32768,sourceSampleRate:48000,
    channelCount:1,startFrame:4096,speed:.5,processingMode:"pv",pitchSemitones:3});
  const pcm=Float32Array.from({length:16384},(_,i)=>.25*Math.sin(2*Math.PI*440*i/48000));
  p.port.onmessage({data:{type:"window",start:0,channels:[pcm],requestId:1}});
  p.port.onmessage({data:{type:"command",op:"play",requestId:2}});
  for(let i=0;i<24;i++)p.process([],[[new Float32Array(128)]]);
  const before=p.renderer.timeline.state.sourceFrame;
  let attempts=0;
  p.makeSynth=()=>({state:{pitchSemitones:3},reset(){},
    render(){attempts++;return {missingFrames:128,firstMissingFrame:24000};}});
  p.port.onmessage({data:{type:"model-select",mode:"spectral",requestId:3}});
  for(let i=0;i<8;i++){
    const out=[new Float32Array(128)];p.process([],[out]);
    assert.ok(out[0].some(x=>Math.abs(x)>.01),"old PCM remains audible");
  }
  assert.equal(attempts,1,"do not retry expensive initialization before PCM arrives");
  assert.equal(p.processingMode,"pv");
  assert.equal(p.renderer.statistics.missingFrames,0);
  assert.equal(p.renderer.timeline.state.sourceFrame,before+512);
  assert.ok(messages.some(x=>x.type==="need-window"&&x.frame===24000));
  p.makeSynth=()=>({state:{pitchSemitones:3},render(){throw Error("candidate failed");}});
  p.port.onmessage({data:{type:"model-select",mode:"spectral",requestId:4}});
  assert.ok(messages.some(x=>x.type==="command-accepted"&&x.requestId===3&&x.stale));
  const out=[new Float32Array(128)];p.process([],[out]);
  assert.ok(out[0].some(x=>Math.abs(x)>.01));
  assert.ok(messages.some(x=>x.type==="error"&&x.requestId===4&&x.message==="candidate failed"));
  assert.equal(p.processingMode,"pv");assert.equal(p.running,true);
});

test("model changes during linked direct PCM need neither synth nor second source clock",()=>{
  const {p,messages}=processor({sourceFrames:32768,sourceSampleRate:48000,
    channelCount:1,startFrame:4096,speed:.5,processingMode:"pv",
    pitchSemitones:3,rateLinked:true});
  const pcm=Float32Array.from({length:32768},(_,i)=>.25*Math.sin(2*Math.PI*440*i/48000));
  p.port.onmessage({data:{type:"window",start:0,channels:[pcm],requestId:1}});
  p.port.onmessage({data:{type:"command",op:"play",requestId:2}});
  p.synth.render=()=>{throw Error("unnecessary old synthesis");};
  p.process([],[[new Float32Array(128)]]);
  const frame=p.renderer.timeline.state.sourceFrame,stats=p.renderer.statistics;
  let calls=0;
  p.makeSynth=()=>({state:{pitchSemitones:3},
    render(){calls++;throw Error("unnecessary replacement synthesis");}});
  p.port.onmessage({data:{type:"model-select",mode:"spectral",requestId:3}});
  const out=[new Float32Array(128)];p.process([],[out]);
  assert.equal(p.processingMode,"spectral");
  assert.equal(p.renderer.timeline.state.sourceFrame,frame+64);
  assert.equal(p.renderer.statistics.renderedFrames,stats.renderedFrames+128);
  assert.equal(p.renderer.statistics.missingFrames,0);
  assert.equal(p.renderer.directPCM,true);
  assert.equal(calls,0);
  const expected=Float32Array.from({length:128},(_,i)=>{
    const pos=frame+i*.5,at=Math.floor(pos);
    return pcm[at]+(pcm[at+1]-pcm[at])*(pos-at);
  });
  assert.deepEqual(out[0],expected);
  assert.ok(messages.some(x=>x.type==="render-applied"&&x.requestId===3&&x.processingMode==="spectral"));
});
