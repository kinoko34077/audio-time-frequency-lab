import test from "node:test";
import assert from "node:assert/strict";
import {createSourceTimeline,validatePlaybackSpeed,validateSpeedRailRange,
        speedOnRail,formatPlaybackSpeed,shuttlePlaybackSpeed,parseSourceFrameInput,keyboardSourceFrame} from "./source-timeline.mjs";

const make=(o={})=>createSourceTimeline({
  sourceFrames:48000,sourceSampleRate:48000,...o
});

test("speed -8..8 and frozen 0 preserve canonical precision",()=>{
  for(const s of [-8,-2,-1,-.001,0,.001,1,2,8])
    assert.equal(validatePlaybackSpeed(s),s);
  for(const bad of [-8.001,8.001,NaN,Infinity,-Infinity,"1",null])
    assert.throws(()=>validatePlaybackSpeed(bad),RangeError);
  assert.equal(validatePlaybackSpeed(-0),0);
  assert.equal(formatPlaybackSpeed(1.237),"1.24");
  assert.equal(formatPlaybackSpeed(1.237,{editing:true}),"1.237");
  assert.equal(formatPlaybackSpeed(-.001),"-0.00");
});

test("rail operating range cannot mutate accepted speed",()=>{
  const t=make({speed:1.237});
  assert.equal(speedOnRail(t.state.speed,1),1);
  assert.equal(t.state.speed,1.237);
  assert.equal(speedOnRail(-8,2),-2);
  for(const range of [1,2,4,8])
    assert.equal(validateSpeedRailRange(range),range);
  assert.equal(validateSpeedRailRange(3),3);
  assert.equal(validateSpeedRailRange(3.75),3.75);
  for(const bad of [0,-1,8.001,NaN,Infinity])
    assert.throws(()=>validateSpeedRailRange(bad),RangeError);
});

test("forward, reverse, and zero source-time advancement",()=>{
  const t=make({startFrame:4,speed:1});
  assert.equal(t.sampleIndexAt(2),6);
  assert.equal(t.advance(3),7);
  t.setSpeed(-1);
  assert.equal(t.sampleIndexAt(2),5);
  assert.equal(t.advance(2),5);
  t.setSpeed(0);
  assert.equal(t.sampleIndexAt(8192),5);
  assert.equal(t.advance(8192),5);
  assert.equal(t.state.revision,2);
});

test("shared source cursor can map signed look-behind without advancing",()=>{
  const forward=make({startFrame:12000,speed:2,outputSampleRate:48000});
  assert.equal(forward.sourceFrameAt(-256),11488);
  assert.equal(forward.state.sourceFrame,12000);
  forward.setSpeed(-2);
  assert.equal(forward.sourceFrameAt(-256),12512);
  assert.equal(forward.state.sourceFrame,12000);

  const loop=make({startFrame:10,speed:1,loopStartFrame:10,
    loopEndFrame:14,loopEnabled:true});
  assert.equal(loop.sourceFrameAt(-1),13,
    "look-behind must use the same exclusive A/B loop boundary");
  assert.equal(loop.advance(0),10);

  const edge=make({sourceFrames:10,startFrame:0,speed:1});
  assert.equal(edge.sourceFrameAt(-1),null,
    "playback-facing source queries remain bounded by the clip");
  assert.equal(edge.sourceFrameAt(-1,{allowOutside:true}),-1,
    "DSP context can read the canonical clock position beyond the clip edge");
  assert.equal(edge.state.sourceFrame,0);
});

test("unlooped bounds stop; reverse from EOF starts at last source sample",()=>{
  const t=make({startFrame:48000,speed:-1});
  assert.equal(t.sampleIndexAt(0),47999);
  assert.equal(t.sampleIndexAt(47999),0);
  assert.equal(t.sampleIndexAt(48000),null);
  t.advance(48001);
  assert.equal(t.state.sourceFrame,0);
  const f=make({startFrame:47999,speed:1});
  assert.equal(f.sampleIndexAt(1),null);
  assert.equal(f.advance(2),48000);
});

test("ordered A/B sample boundaries including one-sample loops",()=>{
  const t=make({speed:8,loopEnabled:true,loopStartFrame:37,loopEndFrame:38});
  for(let i=0;i<256;i++)assert.equal(t.sampleIndexAt(i),37);
  assert.equal(t.advance(128),37);
  t.setSpeed(-8);
  for(let i=0;i<256;i++)assert.equal(t.sampleIndexAt(i),37);
  for(const [a,b] of [[10,10],[11,10],[-1,10],[1,48001],[1.1,2]])
    assert.throws(()=>t.setLoopBounds(a,b),RangeError);
});

test("128-frame quantum can cross many laps in both directions",()=>{
  const t=make({startFrame:2,loopStartFrame:2,loopEndFrame:5,loopEnabled:true,speed:8});
  assert.deepEqual(Array.from({length:6},(_,i)=>t.sampleIndexAt(i)),[2,4,3,2,4,3]);
  assert.equal(t.advance(128),3);
  t.setSpeed(-8);
  assert.deepEqual(Array.from({length:6},(_,i)=>t.sampleIndexAt(i)),[3,4,2,3,4,2]);
});

test("fractional reverse wraps within a 129-sample interval without changing endpoints",()=>{
  const t=make({speed:-.001,loopEnabled:true,loopStartFrame:100,loopEndFrame:229,startFrame:100});
  assert.equal(t.sampleIndexAt(0),100);
  assert.equal(t.sampleIndexAt(1),228);
  t.advance(129);
  assert.ok(t.state.sourceFrame>=100&&t.state.sourceFrame<229);
  assert.deepEqual([t.state.loopStartFrame,t.state.loopEndFrame],[100,229]);
});

test("no-op commands and render clock never send a new revision",()=>{
  const t=make();
  t.setSpeed(1);t.seek(0);t.setLoopEnabled(false);t.setLoopBounds(0,48000);
  t.advance(128);
  assert.equal(t.state.revision,0);
  t.setSpeed(1.237);assert.equal(t.state.revision,1);
  t.setLoopBounds(16,127);assert.equal(t.state.revision,2);
  t.setLoopEnabled(true);assert.equal(t.state.revision,3);
  t.seek(500);assert.equal(t.state.sourceFrame,16);
  // The effective position was already 16, so this seek is a no-op.
  assert.equal(t.state.revision,3);
  t.seek(50);assert.equal(t.state.sourceFrame,50);
  assert.equal(t.state.revision,4);
  t.seek(500);assert.equal(t.state.sourceFrame,16);
  assert.equal(t.state.revision,5);
  t.seek(500);assert.equal(t.state.revision,5);
});

test("reverse exhaustion persists across render quanta until an intentional transport command",()=>{
  const t=make({startFrame:1,speed:-1});
  const read=[];
  for(let i=0;i<5;i++){
    read.push(t.sampleIndexAt(0));
    t.advance(1);
  }
  assert.deepEqual(read,[1,0,null,null,null]);
  assert.equal(t.state.sourceFrame,0);
  assert.equal(t.state.ended,true);
  const before=t.state.revision;
  t.seek(0); // same coordinate, but explicitly re-arms exhausted playback
  assert.equal(t.state.revision,before+1);
  assert.equal(t.sampleIndexAt(0),0);
  t.advance(1);
  assert.equal(t.sampleIndexAt(0),null);
  t.setSpeed(1);
  assert.equal(t.sampleIndexAt(0),0);
  t.setLoopBounds(3,4);
  t.setLoopEnabled(true);
  assert.equal(t.sampleIndexAt(0),3);
  assert.equal(t.state.ended,false);
});

test("forward exhaustion also persists and direction reversal restores the last frame",()=>{
  const t=make({startFrame:47999,speed:1});
  assert.equal(t.sampleIndexAt(0),47999);
  t.advance(1);assert.equal(t.sampleIndexAt(0),null);
  assert.equal(t.state.ended,true);
  t.advance(128);assert.equal(t.sampleIndexAt(0),null);
  t.setSpeed(-1);
  assert.equal(t.sampleIndexAt(0),47999);
  assert.equal(t.state.ended,false);
});

test("exhaustion survives same-direction speed edits and freeze until actual reversal",()=>{
  const reverse=make({sourceFrames:10,startFrame:1,speed:-1});
  reverse.advance(128);
  assert.equal(reverse.state.ended,true);
  for(const speed of [-2,0,-.001]){
    reverse.setSpeed(speed);
    assert.equal(reverse.sampleIndexAt(0),null);
    assert.equal(reverse.state.ended,true);
  }
  reverse.setSpeed(1);
  assert.equal(reverse.sampleIndexAt(0),0);
  assert.equal(reverse.state.ended,false);

  const forward=make({sourceFrames:10,startFrame:9,speed:1});
  forward.advance(128);
  assert.equal(forward.state.ended,true);
  for(const speed of [8,0,.001]){
    forward.setSpeed(speed);
    assert.equal(forward.sampleIndexAt(0),null);
  }
  forward.setSpeed(-1);
  assert.equal(forward.sampleIndexAt(0),9);
  assert.equal(forward.state.ended,false);
});

test("editing disabled loop bounds at frozen EOF preserves exhaustion",()=>{
  for(const speed of [-1,1]){
    const t=make({sourceFrames:10,startFrame:speed<0?0:9,speed});
    t.advance(128);t.setSpeed(0);
    assert.equal(t.state.ended,true);
    t.setLoopConfiguration(2,8,false);
    assert.equal(t.state.ended,true);
    assert.equal(t.sourceFrameAt(0),null);
  }
});

test("source/sample rate conversion and malformed inputs",()=>{
  const t=createSourceTimeline({sourceFrames:48000,sourceSampleRate:48000,
    outputSampleRate:44100,speed:1});
  assert.ok(Math.abs(t.sourceFrameAt(441)-480)<1e-9);
  assert.ok(Math.abs(t.advance(441)-480)<1e-9);
  assert.throws(()=>make({sourceFrames:0}),RangeError);
  assert.throws(()=>make({loopStartFrame:2,loopEndFrame:2}),RangeError);
  assert.throws(()=>make({speed:9}),RangeError);
  assert.throws(()=>t.advance(-1),RangeError);
  assert.throws(()=>t.seek(.5),RangeError);
  assert.throws(()=>t.sourceFrameAt(NaN),RangeError);
});

test("one atomic scratch updates source frame and signed velocity exactly once",()=>{
  const t=createSourceTimeline({sourceFrames:200000,sourceSampleRate:48000,
    outputSampleRate:48000,speed:1,startFrame:12000});
  const initial=t.state.revision;
  const reversed=t.scrub(90000,-2.5);
  assert.equal(reversed.sourceFrame,90000);
  assert.equal(reversed.speed,-2.5);
  assert.equal(reversed.revision,initial+1);
  assert.equal(t.scrub(90000,-2.5).revision,reversed.revision,
    "one repeated identical gesture must not double-count revisions");
  const held=t.scrub(90250,0);
  assert.equal(held.revision,reversed.revision+1);
  assert.equal(held.sourceFrame,90250);
  assert.equal(held.speed,0);
  assert.throws(()=>t.scrub(200000,-1),RangeError);
  assert.throws(()=>t.scrub(100,-9),RangeError);
  assert.equal(t.state.sourceFrame,90250);
  assert.equal(t.state.speed,0);
});

test("shuttle is relative to the configured speed magnitude, signed by the button and bounded",()=>{
  for(const [configured,magnitude] of [[0,0],[.001,.004],[.5,2],[-.75,3],[1.237,4.948],[2,8],[-3,8],[8,8]]){
    assert.equal(shuttlePlaybackSpeed(configured,1),magnitude);
    assert.equal(shuttlePlaybackSpeed(configured,-1),magnitude===0?0:-magnitude);
  }
  assert.throws(()=>shuttlePlaybackSpeed(9,1),RangeError);
  assert.throws(()=>shuttlePlaybackSpeed(.5,0),RangeError);
});

test("precise source entry maps seconds and samples once, rejects invalid input",()=>{
  const parse=(raw,unit="time",min=0,max=4800000)=>
    parseSourceFrameInput(raw,{unit,sourceRate:48000,min,max});
  assert.equal(parse("1:00.00002"),2880001);
  assert.equal(parse("0.000020833333333333"),1);
  assert.equal(parse("47999","samples"),47999);
  assert.equal(parse("4800000","samples"),4800000);
  for(const raw of ["","NaN","-1","1:60","1:00:00","1.2x"])
    assert.throws(()=>parse(raw),RangeError);
  for(const raw of ["1.2","1e3","4800001"])
    assert.throws(()=>parse(raw,"samples"),RangeError);
  assert.throws(()=>parse("0","samples",1,4800000),RangeError);
});

test("waveform keyboard navigation clamps to real samples and ignores non-navigation keys",()=>{
  assert.equal(keyboardSourceFrame("End",0,100,2),99);
  assert.equal(keyboardSourceFrame("Home",99,100,2),0);
  assert.equal(keyboardSourceFrame("ArrowRight",98,100,2),99);
  assert.equal(keyboardSourceFrame("ArrowDown",1,100,2),0);
  assert.equal(keyboardSourceFrame("ArrowUp",40,100,2),42);
  assert.equal(keyboardSourceFrame("Tab",40,100,2),null);
});
