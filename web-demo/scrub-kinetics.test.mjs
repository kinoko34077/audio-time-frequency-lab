import test from "node:test";
import assert from "node:assert/strict";
import {scaleScrubInertia,scrubReturnDuration,returnToPlaySpeed} from "./scrub-kinetics.mjs";

test("scrub inertia scales throw speed and keeps transport within signed limits",()=>{
  assert.equal(scaleScrubInertia(4,0),0);
  assert.equal(scaleScrubInertia(2,1),2);
  assert.equal(scaleScrubInertia(-3,1.5),-4.5);
  assert.equal(scaleScrubInertia(7,2),8);
  assert.equal(scaleScrubInertia(-7,2),-8);
});

test("inertia baseline and maximum extend signed throw even when speed saturates",()=>{
  assert.equal(scrubReturnDuration(0,3),1000);
  assert.equal(scrubReturnDuration(4,0),1000);
  assert.equal(scrubReturnDuration(2,1),2000);
  assert.equal(scrubReturnDuration(-3,1.5),2500);
  assert.equal(scrubReturnDuration(-8,3),4000);
  for(const sign of [-1,1]){
    for(const strength of [1,3]){
      const from=scaleScrubInertia(sign*7,strength);
      const duration=scrubReturnDuration(from,strength);
      const old=1000;
      const distance=(time)=>Math.abs((from-0)*time/4000);
      assert.equal(distance(duration)/distance(old),1+strength);
      assert.ok(Math.abs(returnToPlaySpeed(from,0,1000,duration))>0);
      assert.equal(returnToPlaySpeed(from,0,duration,duration),0);
      assert.ok(Math.abs(returnToPlaySpeed(from,sign,500,duration))<=8);
    }
  }
  assert.equal(returnToPlaySpeed(-8,1,4000,scrubReturnDuration(-8,3)),1);
  assert.throws(()=>scrubReturnDuration(NaN,1),RangeError);
});

import {mountOverviewScrub} from "./overview-scrub.mjs";

test("shared overview: tap, signed drag, stationary hold, cancel and old material fencing",async()=>{
  const canvas=new EventTarget(),calls=[];
  canvas.getBoundingClientRect=()=>({left:0,width:100});
  canvas.setPointerCapture=()=>{};canvas.hasPointerCapture=()=>false;
  let key={},clock=0;
  const controller=mountOverviewScrub({canvas,getMaterial:()=>({key,frames:1000,sampleRate:1000}),now:()=>clock,
    onStart:p=>calls.push(["start",p.frame]),onMotion:(...p)=>calls.push(p),onTap:p=>calls.push(["tap",p.frame])});
  const send=(type,x,id=1)=>{const e=new Event(type,{cancelable:true});Object.assign(e,{pointerId:id,pointerType:"mouse",button:0,clientX:x});canvas.dispatchEvent(e);};
  try{
    send("pointermove",30);send("pointerdown",20);send("pointermove",22);send("pointerup",22);
    assert.deepEqual(calls,[["tap",220]]);
    calls.length=0;send("pointerdown",20);clock=100;send("pointermove",40);clock=200;send("pointermove",30);
    assert.deepEqual(calls,[["start",400],[2,"move",400],[-1,"move",300]]);
    await new Promise(r=>setTimeout(r,110));
    assert.deepEqual(calls.at(-1),[0,"hold",300]);
    send("pointerup",30);assert.deepEqual(calls.at(-1),[0,"release",300]);assert.equal(controller.active,false);
    send("pointerdown",30);clock=300;send("pointermove",40);key={};send("pointermove",50);
    assert.deepEqual(calls.at(-1),[0,"cancel",400]);assert.equal(controller.active,false);
    send("pointerdown",20);controller.cancel(false);const n=calls.length;
    send("pointermove",60);send("pointerup",60);assert.equal(calls.length,n);
  }finally{controller.dispose();}
});
