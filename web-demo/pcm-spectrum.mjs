import {fftInPlace,spectralHannWindow} from "./spectral-transform.mjs";

// A single bounded PCM window, not a whole-file STFT or a playback route.
// Amplitude dBFS: a full-scale bin-centered sinusoid is 0 dBFS, DC and
// Nyquist have the single-sided factor 1 rather than 2. L/R are measured
// independently; the displayed aggregate is maximum per bin (no downmix).
export function createPCMSpectrum({sampleRate,fftFrames=2048}={}){
  if(!Number.isFinite(sampleRate)||sampleRate<=0||![256,512,1024,2048,4096,8192].includes(fftFrames))
    throw RangeError("invalid PCM spectrum configuration");
  const N=fftFrames,half=N/2,window=spectralHannWindow(N);
  const normalization=window.reduce((sum,x)=>sum+x,0);
  const re=new Float64Array(N),im=new Float64Array(N);
  function measure({channels,centerFrame,sourceFrames=channels?.[0]?.length,offset=0}={}){
    if(!Array.isArray(channels)||![1,2].includes(channels.length)||
       !channels.every(c=>c instanceof Float32Array||c instanceof Float64Array)||
       !channels.every(c=>c.length===channels[0].length)||
       !Number.isSafeInteger(sourceFrames)||sourceFrames<1||
       !Number.isSafeInteger(offset)||offset<0||offset+channels[0].length>sourceFrames||
       !Number.isSafeInteger(centerFrame)||centerFrame<0||centerFrame>=sourceFrames)
      throw RangeError("invalid PCM spectrum window");
    const startFrame=centerFrame-half,endFrame=startFrame+N;
    // Out-of-material support is mathematically zero. Missing in-material
    // samples are never converted to silence or a fabricated dB reading.
    if(Math.max(0,startFrame)<offset||Math.min(sourceFrames,endFrame)>offset+channels[0].length)
      return null;
    const db=new Float32Array(half+1);db.fill(-Infinity);
    for(const channel of channels){
      im.fill(0);
      for(let i=0;i<N;i++){
        const at=startFrame+i;
        const value=at<0||at>=sourceFrames?0:channel[at-offset];
        if(!Number.isFinite(value))return null;
        re[i]=value*window[i];
      }
      fftInPlace(re,im);
      for(let k=0;k<=half;k++){
        const scale=k===0||k===half?1:2;
        const amplitude=scale*Math.hypot(re[k],im[k])/normalization;
        db[k]=Math.max(db[k],amplitude===0?-Infinity:20*Math.log10(amplitude));
      }
    }
    return {db,centerFrame,startFrame,endFrame,binHz:sampleRate/N,fftFrames:N,sampleRate,aggregation:"channel-max",scale:"amplitude-dbfs"};
  }
  return {measure,fftFrames:N,sampleRate,binHz:sampleRate/N};
}
