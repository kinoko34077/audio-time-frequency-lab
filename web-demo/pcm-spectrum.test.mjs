import test from "node:test";
import assert from "node:assert/strict";
import {fftInPlace} from "./spectral-transform.mjs";
import {createPCMSpectrum} from "./pcm-spectrum.mjs";
const N=1024,sampleRate=48000,k=32;
const tone=amplitude=>Float32Array.from({length:N},(_,i)=>amplitude*Math.sin(2*Math.PI*k*i/N));
test("shared FFT roundtrip retains numerical samples",()=>{
  const data=Float64Array.from(tone(.6)),re=data.slice(),im=new Float64Array(N);
  fftInPlace(re,im);fftInPlace(re,im,true);
  assert.ok(re.every((v,i)=>Math.abs(v-data[i])<1e-10));
  assert.ok(im.every(v=>Math.abs(v)<1e-10));
});
test("same bin-centered amplitude dBFS with mono, opposed stereo and right-only",()=>{
  const analyzer=createPCMSpectrum({sampleRate,fftFrames:N});
  const a=tone(.5),zero=new Float32Array(N),b=Float32Array.from(a,x=>-x);
  for(const channels of [[a],[a,b],[zero,a]]){
    const result=analyzer.measure({channels,centerFrame:N/2});
    assert.ok(Math.abs(result.db[k]-20*Math.log10(.5))<.001);
    assert.equal(result.db.indexOf(Math.max(...result.db)),k);
    assert.equal(result.binHz,sampleRate/N);
  }
});
test("true silence, physical zero padding, and missing in-domain PCM are distinct",()=>{
  const analyzer=createPCMSpectrum({sampleRate,fftFrames:N});
  const zero=new Float32Array(N);
  assert.ok(analyzer.measure({channels:[zero],centerFrame:0}).db.every(x=>x===-Infinity));
  const a=tone(1),full=analyzer.measure({channels:[a],centerFrame:0});
  const partial=analyzer.measure({channels:[a.subarray(0,N/2)],sourceFrames:N,centerFrame:0});
  assert.deepEqual(partial.db,full.db);
  assert.equal(analyzer.measure({channels:[a.subarray(0,N/2-1)],sourceFrames:N,centerFrame:0}),null);
  a[0]=NaN;
  assert.equal(analyzer.measure({channels:[a],centerFrame:0}),null);
});
