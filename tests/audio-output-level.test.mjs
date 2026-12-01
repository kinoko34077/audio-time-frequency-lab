import test from "node:test";
import assert from "node:assert/strict";
import {validateOutputLevel,effectiveOutputGain,createAudioOutputLevel} from "../web-demo/audio-output-level.mjs";

test("volume and mute are independent, no amplification or invalid persisted state",()=>{
  assert.equal(effectiveOutputGain({volume:40,muted:false}),.4);
  assert.equal(effectiveOutputGain({volume:40,muted:true}),0);
  assert.equal(effectiveOutputGain({volume:0,muted:false}),0);
  for(const value of [null,{}, {volume:101,muted:false},{volume:-1,muted:false},
    {volume:NaN,muted:false},{volume:1.5,muted:false},{volume:40,muted:"true"}])
    assert.throws(()=>validateOutputLevel(value),RangeError);
});
test("one gain stage preserves configured level through mute and avoids repeated automation",()=>{
  const calls=[],node={gain:{value:1,cancelScheduledValues:time=>calls.push(["cancel",time]),
    setTargetAtTime:(value,time,constant)=>calls.push(["target",value,time,constant])}};
  const ctx={currentTime:12,createGain:()=>node};
  const output=createAudioOutputLevel(ctx,{volume:40,muted:true});
  assert.equal(output.node,node);assert.equal(node.gain.value,0);
  assert.equal(output.set({volume:80,muted:true}),false);
  assert.deepEqual(calls,[]);
  assert.equal(output.set({volume:80,muted:false}),true);
  assert.deepEqual(calls,[["cancel",12],["target",.8,12,.012]]);
  assert.equal(output.set({volume:80,muted:false}),false);
  assert.equal(output.set({volume:80,muted:true}),true);
  assert.deepEqual(calls.at(-1),["target",0,12,.012]);
});
