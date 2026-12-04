import {loopSourcePosition} from "./source-timeline.mjs";
import {fftInPlace as fft,spectralHannWindow} from "./spectral-transform.mjs";
/** #36 spectral-first experimental continuous source-time renderer.
 * STFT phase-coherent overlap-add, NOT granular repetition. The original
 * source sample-frame clock remains in source-timeline.mjs; this module only
 * synthesizes sound in the already persistent/bounded PCM AudioWorklet.
 * Freeze at 0x evolves spectral phases without repeatedly playing a fixed
 * physical grain. Exact microscopic A/B loops can never recover harmonic
 * content not present in their original samples.
 */
const TAU=2*Math.PI;
const wrapPhase=x=>x-TAU*Math.round(x/TAU);
const finite=x=>typeof x==="number"&&Number.isFinite(x);
export function createSpectralTimePitch({
  sourceSampleRate,outputSampleRate,channelCount=1,
  fftFrames=2048,hopFrames=256,pitchSemitones=0,phaseLock=false,
  mapAnalysisCenter=null
}={}){
  if(!finite(sourceSampleRate)||sourceSampleRate<=0||
    !finite(outputSampleRate)||outputSampleRate<=0||
    !Number.isInteger(channelCount)||channelCount<1||channelCount>2||
    ![1024,2048,4096,8192].includes(fftFrames)||
    !Number.isInteger(hopFrames)||hopFrames<1||
    fftFrames%hopFrames!==0||hopFrames>fftFrames/4||
    typeof phaseLock!=="boolean"||
    mapAnalysisCenter!==null&&typeof mapAnalysisCenter!=="function")
    throw RangeError("invalid spectral source/time configuration");
  const N=fftFrames,H=hopFrames,half=N/2,srcRatio=sourceSampleRate/outputSampleRate;
  const win=spectralHannWindow(N);
  const analysis=Array.from({length:channelCount},()=>({
    re:new Float64Array(N),im:new Float64Array(N)
  }));
  const probe={re:new Float64Array(N),im:new Float64Array(N)};
  const synth=Array.from({length:channelCount},()=>({
    re:new Float64Array(N),im:new Float64Array(N)
  }));
  // Persistent synthesis phase belongs to each channel. Scratch arrays
  // are reused sequentially; independent right-channel carriers must not
  // inherit the left-channel frequency or peak map.
  const channelPhases=Array.from({length:channelCount},()=>new Float64Array(half+1));
  const analysisPhase=Array.from({length:channelCount},()=>new Float64Array(half+1));
  const analysisMagnitude=Array.from({length:channelCount},()=>new Float64Array(half+1));
  const analysisFrequency=Array.from({length:channelCount},()=>new Float64Array(half+1));
  const outputPhase=Array.from({length:channelCount},()=>new Float64Array(half+1));
  const linked=new Int8Array(half+1);
  // Local disagreement of adjacent bin-frequency estimates indicates a
  // mixture, not a reliably isolated partial. Do not link two independently
  // resolved carriers even when they occupy the same FFT bin.
  function frequencyUncertainty(ch,k){
    const m=analysisMagnitude[ch],f=analysisFrequency[ch];
    let sum=0,weight=0;
    for(let j=Math.max(1,k-1);j<=Math.min(half-1,k+1);j++){
      if(j===k)continue;
      const w=Math.min(m[j],m[k]);
      sum+=w*Math.abs(f[j]-f[k]);weight+=w;
    }
    return weight>1e-12?sum/weight:Infinity;
  }
  // Distinct real-time peak-locked PV backend. Coherent neighboring bins
  // preserve source-relative phases; the base spectral model stays unmodified.
  const lockedPhases=new Float64Array(half+1);
  const peaks=new Int32Array(half+1);
  const ringSize=N*4;
  const ola=Array.from({length:channelCount},()=>new Float64Array(ringSize));
  const norm=new Float64Array(ringSize);
  const last=new Float32Array(channelCount);
  const fadeFrom=new Float32Array(channelCount);
  const FADE=128;
  let fadeLeft=0,outputFrames=0,nextStart=-N+H,initialized=false;
  let pitch=0,ratio=1,revision=0;
  function beginTransition(){fadeFrom.set(last);fadeLeft=FADE;}
  function reset({transition=true}={}){
    if(transition)beginTransition();else fadeLeft=0;
    for(const buffer of ola)buffer.fill(0);
    norm.fill(0);outputFrames=0;nextStart=-N+H;initialized=false;
  }
  function setPitch(semitones){
    if(!finite(semitones)||semitones<-12||semitones>12)
      throw RangeError("pitch must be finite in ±12 semitones");
    if(semitones!==pitch){
      pitch=semitones;ratio=2**(pitch/12);revision++;
      // Keep the accumulated phase and already-overlapped OLA frames. A fade
      // from one held sample flattens 128 output frames at every slider edit;
      // the next analysis hops already provide a continuous parameter change.
    }
    return {pitchSemitones:pitch,pitchRatio:ratio,pitchRevision:revision};
  }
  setPitch(pitchSemitones);
  // Sampling is in ORIGINAL source-time frames. The source cache and sample
  // interpolation are the same bounded PCM reader as the existing renderer.
  function sampleAt(ch,pos,_state,read,sourceFrames,missing){
    // A/B constrains the STFT ANALYSIS CENTER, not every sample of its
    // context window. Repeating 1..128 PCM values inside a 2048-sample FFT
    // would synthesize precisely the fixed-period comb the user rejected.
    // A one-sample loop is an exact stationary center surrounded by the
    // original musical context; it does not copy non-existent source notes.
    if(pos<0||pos>=sourceFrames)return 0;
    const index=Math.floor(pos),frac=pos-index;
    const next=frac===0?index:Math.min(sourceFrames-1,index+1);
    const x=read(ch,index),y=frac===0?x:read(ch,next);
    if(!finite(x)||!finite(y)){
      if(missing.first===null)missing.first=!finite(x)?index:next;
      missing.total++;return 0;
    }
    return x+(y-x)*frac;
  }
  function makeFrame(start,sourceCenter,state,read,sourceFrames,missing){
    const center=N/2,probeShift=H/2;
    for(let ch=0;ch<channelCount;ch++){
      const {re,im}=analysis[ch];
      for(let i=0;i<N;i++){
        re[i]=sampleAt(ch,sourceCenter+i-center,state,read,sourceFrames,missing)*win[i];
        im[i]=0;
      }
      fft(re,im);
    }
    for(let ch=0;ch<channelCount;ch++){
      const input=analysis[ch];
      const binPhase=analysisPhase[ch],mags=analysisMagnitude[ch],freqs=analysisFrequency[ch];
      // A source-relative fixed probe gives frequency even when the user holds
      // 0×. It also avoids dividing by a near-zero (or reversed) source hop.
      for(let i=0;i<N;i++){
        probe.re[i]=sampleAt(ch,sourceCenter+probeShift+i-center,
          state,read,sourceFrames,missing)*win[i];
        probe.im[i]=0;
      }
      fft(probe.re,probe.im);
      for(let k=0;k<=half;k++){
        const re=input.re[k],im=input.im[k];
        mags[k]=Math.hypot(re,im);
        const phase=Math.atan2(im,re);
        const phiProbe=Math.atan2(probe.im[k],probe.re[k]);
        const nominal=TAU*k/N;
        // Each spectral bin keeps its real instantaneous angular frequency.
        // phase evolution is in output time, independent of signed source speed.
        const delta=wrapPhase(phiProbe-phase-nominal*probeShift);
        const angular=nominal+delta/probeShift;
        const freq=k===0?0:Math.max(0,Math.min(Math.PI,angular));
        freqs[k]=freq;
        binPhase[k]=phase;
      }
    }
    for(let ch=0;ch<channelCount;ch++){
      const phases=channelPhases[ch],binPhase=analysisPhase[ch],freqs=analysisFrequency[ch];
      for(let k=0;k<=half;k++){
        if(!initialized)phases[k]=binPhase[k];
        else phases[k]+=freqs[k]*H*ratio*srcRatio;
      }
    }
    // For overlapping, frequency-compatible carriers retain the measured
    // interchannel phase difference instead of integrating two biased
    // frequencies indefinitely. Reference the locally more consistent
    // estimate; never use channel zero as a universal carrier clock.
    linked.fill(-1);
    if(channelCount===2){
      const m0=analysisMagnitude[0],m1=analysisMagnitude[1],f0=analysisFrequency[0],f1=analysisFrequency[1];
      const binWidth=TAU/N;
      for(let k=1;k<half;k++){
        const hi=Math.max(m0[k],m1[k]),lo=Math.min(m0[k],m1[k]);
        const diff=Math.abs(f0[k]-f1[k]);
        if(lo<hi*.12||hi<1e-8||diff>binWidth*.38)continue;
        const c0=frequencyUncertainty(0,k),c1=frequencyUncertainty(1,k);
        if(diff>Math.max(binWidth*.004,2*(c0+c1)))continue;
        const ref=c0===c1?(m0[k]>=m1[k]?0:1):(c0<c1?0:1),other=1-ref;
        linked[k]=ref;
        channelPhases[other][k]=channelPhases[ref][k]+wrapPhase(analysisPhase[other][k]-analysisPhase[ref][k]);
      }
    }
    for(let ch=0;ch<channelCount;ch++){
      const phases=channelPhases[ch],binPhase=analysisPhase[ch],mags=analysisMagnitude[ch];
      if(phaseLock){
        // Laroche-Dolson-style identity phase locking: track the real phase of
        // each dominant analysis peak, then preserve nearby bin/peak phase
        // relationships. Unlike regular binwise STFT this suppresses vertical
        // phase dispersion during slowing/freeze without repeating PCM grains.
        let maxMag=0,count=0;
        for(let k=0;k<=half;k++)if(mags[k]>maxMag)maxMag=mags[k];
        for(let k=1;k<half;k++){
          if(mags[k]>=mags[k-1]&&mags[k]>=mags[k+1]&&
             mags[k]>maxMag*.004)peaks[count++]=k;
        }
        if(count===0){
          let best=0;
          for(let k=1;k<=half;k++)if(mags[k]>mags[best])best=k;
          peaks[count++]=best;
        }
        for(let k=0,j=0;k<=half;k++){
          while(j+1<count&&
            Math.abs(peaks[j+1]-k)<Math.abs(peaks[j]-k))j++;
          const peak=peaks[j];
          lockedPhases[k]=Math.abs(peak-k)<=4?
            phases[peak]+wrapPhase(binPhase[k]-binPhase[peak]):phases[k];
        }
      }
      outputPhase[ch].set(phaseLock?lockedPhases:phases);
    }
    // Vertical peak locking can otherwise reintroduce a different L/R
    // phase reference. Keep the same measured stereo offset in the output.
    if(channelCount===2)for(let k=1;k<half;k++){
      const ref=linked[k];if(ref<0)continue;
      const other=1-ref;
      outputPhase[other][k]=outputPhase[ref][k]+wrapPhase(analysisPhase[other][k]-analysisPhase[ref][k]);
    }
    const scale=ratio*srcRatio,binsPerRadian=N/TAU;
    for(let ch=0;ch<channelCount;ch++){
      const dest=synth[ch],mags=analysisMagnitude[ch];
      dest.re.fill(0);dest.im.fill(0);
      for(let k=0;k<=half;k++){
        const mag=mags[k];
        if(mag<1e-12)continue;
        const phase=outputPhase[ch][k];
        const re=mag*Math.cos(phase),im=mag*Math.sin(phase);
        // Translate the window's lobe by the partial's frequency shift.
        // Scaling every bin also scales the analysis window's bandwidth,
        // which is not a property of the pitched partial.
        const frequency=analysisFrequency[linked[k]>=0?linked[k]:ch][k]*binsPerRadian;
        const shifted=frequency*scale;
        // Near DC/Nyquist the positive/negative lobes overlap or truncate.
        // Preserve the existing edge mapping until that boundary is solved.
        const edge=frequency<2||shifted<2||frequency>half-2||shifted>half-2;
        const target=edge?k*scale:k+(shifted-frequency);
        const j=Math.floor(target),x=target-j;
        const polarity=((j-k)&1)?-1:1;
        // Center-aligned interpolation: adjacent FFT carriers have opposite
        // polarity at the Hann window center. Exact integer shifts need
        // only one deposit; the cubic interpolant preserves lobe amplitude
        // better than linear interpolation at fractional displacements.
        if(edge||x===0){
          if(j>=0&&j<=half){
            const gain=polarity*(1-x);
            dest.re[j]+=gain*re;dest.im[j]+=gain*im;
          }
          if(x>0&&j+1>=0&&j+1<=half){
            const gain=-polarity*x;
            dest.re[j+1]+=gain*re;dest.im[j+1]+=gain*im;
          }
        }else{
          if(j-1>=0&&j-1<=half){
            const gain=polarity*x*(x-1)*(x-2)/6;
            dest.re[j-1]+=gain*re;dest.im[j-1]+=gain*im;
          }
          if(j>=0&&j<=half){
            const gain=polarity*(x+1)*(x-1)*(x-2)/2;
            dest.re[j]+=gain*re;dest.im[j]+=gain*im;
          }
          if(j+1>=0&&j+1<=half){
            const gain=polarity*(x+1)*x*(x-2)/2;
            dest.re[j+1]+=gain*re;dest.im[j+1]+=gain*im;
          }
          if(j+2>=0&&j+2<=half){
            const gain=polarity*(x+1)*x*(x-1)/6;
            dest.re[j+2]+=gain*re;dest.im[j+2]+=gain*im;
          }
        }
      }
      for(let k=1;k<half;k++){dest.re[N-k]=dest.re[k];dest.im[N-k]=-dest.im[k];}
      dest.im[0]=0;dest.im[half]=0;
      fft(dest.re,dest.im,true);
    }
    initialized=true;
    for(let i=0;i<N;i++){
      const t=start+i;
      if(t<0)continue;
      const slot=t%ringSize,w=win[i];
      norm[slot]+=w*w;
      for(let ch=0;ch<channelCount;ch++)
        ola[ch][slot]+=synth[ch].re[i]*w;
    }
  }
  return {
    sourceContext:Object.freeze({centerAhead:half,before:half,after:half+H/2+1}),
    get state(){return {pitchSemitones:pitch,pitchRatio:ratio,
      pitchRevision:revision,outputFrames,algorithm:phaseLock?
        "phase-vocoder-peak-locked":"stft-phase-coherent"};},
    setPitch,beginTransition,reset,
    shiftSource(delta){
      if(!finite(delta))throw RangeError("invalid spectral scratch displacement");
      // Audio Time's atomic scrub moves the canonical source cursor. Spectral
      // analysis follows that source frame on the NEXT hop; keep overlap-add
      // and accumulated output phase across every finger movement.
      // Resetting on each scrub event makes audible 256-sample repeats/cuts.
      if(Math.abs(delta)>N/2)beginTransition();
    },
    render(output,state,read,sourceFrames){
      if(!Array.isArray(output)||output.length!==channelCount||
        output.some(ch=>!(ch instanceof Float32Array)||
          ch.length!==output[0].length)||
        !state||typeof read!=="function"||
        !Number.isSafeInteger(sourceFrames)||sourceFrames<1)
        throw RangeError("invalid spectral PCM render");
      const missing={first:null,total:0};
      const base=state.sourceFrame,sourceStep=state.speed*srcRatio;
      // Optional coordinate-only mapping after the canonical transport wrap.
      // The PCM read and frequency probe remain in the original source domain.
      // In particular a reflected transport does not reflect the analysis window.
      const centerAt=position=>{
        const p=loopSourcePosition(position,state);
        if(mapAnalysisCenter===null)return p;
        const center=mapAnalysisCenter(p);
        if(!finite(center))throw RangeError("invalid mapped analysis center");
        return center;
      };
      for(let i=0;i<output[0].length;i++){
        const t=outputFrames+i;
        while(nextStart<=t){
          makeFrame(nextStart,centerAt(
            base+(nextStart+half-outputFrames)*sourceStep),
            state,read,sourceFrames,missing);
          nextStart+=H;
        }
        const slot=t%ringSize,denom=norm[slot];
        for(let ch=0;ch<channelCount;ch++){
          const sample=denom>1e-10?ola[ch][slot]/denom:0;
          const mix=fadeLeft>0?fadeLeft/FADE:0;
          const value=sample*(1-mix)+fadeFrom[ch]*mix;
          output[ch][i]=finite(value)?value:0;
          last[ch]=output[ch][i];ola[ch][slot]=0;
        }
        norm[slot]=0;
        if(fadeLeft>0)fadeLeft--;
      }
      outputFrames+=output[0].length;
      return {missingFrames:missing.total>0?Math.min(output[0].length,missing.total):0,
        firstMissingFrame:missing.first};
    }
  };
}
