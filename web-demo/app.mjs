import {QUALITY,mixWet} from "./dsp.mjs";
import {fullBandPartialOptions} from "./lab-contract.mjs";
import {createModelStream} from "./lab-stream.mjs";
import {createSourcePCMBridge} from "./source-pcm-bridge.mjs";
import {createProgressiveAudioSource} from "./progressive-audio-source.mjs";
import {buildWaveformOverview,drawOverviewPeaks,overviewNeedsResample} from "./waveform-range-peaks.mjs";
import {returnToPlaySpeed,scrubSpeed,releaseScrubSpeed,scaleScrubInertia,scrubReturnDuration} from "./scrub-kinetics.mjs";
import {createPlayerWaveEditor} from "./player-wave-editor.mjs";
import {getWaveformAppearance} from "./waveform-appearance.mjs";
import {initFloatingPanelDrag} from "./visual-editor-interactions.mjs";
import {createDigitWheelPicker} from "./vendor/frequency-warp-ui/digit-wheel-picker.mjs";
import {attachParameterContextMenu} from "./vendor/frequency-warp-ui/parameter-context-menu.mjs";
import {mountRangeStepButtons,incrementCanonical} from "./range-stepper.mjs";
import {toggleSourceMarker,reconcileLoopEndpoint,shiftLoopToFrame,moveSourceMarker,adjacentSourceMarker,nearestMarkerLoop} from "./player-ab-markers.mjs";
import {primaryModelCapability,isContinuousPCMModel} from "./model-route.mjs";
import {SPEED_RAIL_PRESETS,naturalPitchSemitones,validatePlaybackSpeed,validateSpeedRailRange,speedOnRail,formatPlaybackSpeed,shuttlePlaybackSpeed,parseSourceFrameInput,keyboardSourceFrame} from "./source-timeline.mjs";
import {bindPressRepeat} from "./press-repeat.mjs";
import {frequencyFromSlider,sliderFromFrequency,holdFromFrequency,drawCrusherPreview} from "./crusher-visual.mjs";
import {drawFrequencyGraph} from "./graph.mjs";
import {mountDualThumb} from "./dual-thumb.mjs";
import {switchAudioRoute} from "./audio-route.mjs";
import {createAudioOutputLevel,validateOutputLevel} from "./audio-output-level.mjs";
import {engineForInbandCurve} from "./engine-policy.mjs";
import {canExportChannels} from "./export-policy.mjs";
import {mapAtFrequency} from "./harmonics.mjs";
import {harmonicParameters,setFundamentalFromPivot,attachHarmonicPanel,renderHarmonicPanel,resolvedCarrierHz,resetHarmonicControls} from "./harmonics-panel.mjs";
import {defineParameter} from "./parameter-binding.mjs";
import {formatFixedDecimal} from "./parameter-units.mjs";
import {mountFrequencyUnitField,mountParameterUnitField} from "./frequency-unit-field.mjs";
import {reconcileFrequencyBounds} from "./frequency-bounds.mjs";
import {prepareStreamSettings} from "./stream-parameter-contract.mjs";
import {displaySourceFrameFromProgress,formatSourceTime as fmtTime} from "./player-display-clock.mjs";
import {createPlaybackFeedback} from "./playback-feedback.mjs";
import {formatPlaybackStatus,rendererMatchesSelection,
  transportFromReceipt,transportFromPlayer,phaseForModelStart} from "./playback-status.mjs";
import {axisShiftUnits,axisShiftCanonical,axisShiftView} from "./axis-shift-view.mjs";

const $=id=>document.querySelector(id);
const SCRUB_INERTIA_STORAGE_KEY="audio-lab-scrub-inertia";
const validScrubInertia=value=>Number.isFinite(value)?
  Math.max(0,Math.min(300,Math.round(value/10)*10)):150;
let scrubInertia=150;
try{
  const saved=localStorage.getItem(SCRUB_INERTIA_STORAGE_KEY);
  if(saved!==null){
    const stored=Number(saved);
    if(Number.isFinite(stored)&&stored>=0&&stored<=300)
      scrubInertia=validScrubInertia(stored);
  }
}catch{}
// Normal Audio Time uses the real Phase Vocoder; raw PCM remains opt-in.
const PCM_EXPERIMENT=new URLSearchParams(location.search).get("pcmTransport");
const RAW_PCM_EXPERIMENT=PCM_EXPERIMENT==="1"||PCM_EXPERIMENT==="granular";
const GRANULAR_EXPERIMENT=PCM_EXPERIMENT==="granular";
// R4 main playback is a named mode, NOT a stealth rewrite of original audio.
// The existing ?pcmTransport=1 (raw) and ?pcmTransport=granular (prototype)
// remain compatible, and old wet/Rust/models are still explicitly selectable.
const PLAYER_GRANULAR_AVAILABLE=true;
// The pre-existing ?pcmTransport=granular route remains a deliberate
// regression/comparison path. Normal Audio Time uses the real PV route.
// PV is a real peak-locked streaming Worklet unless period-joint is enabled.
const isPCMModel=(mode,individual=lab.individual)=>
  isContinuousPCMModel(mode,{individual});
const initialModel=GRANULAR_EXPERIMENT||
  new URLSearchParams(location.search).get("model")==="granular"?
  "granular":"pv";
const granular={speed:1,pitch:0,railMax:2,linked:false};
let detailWaveEditor=null,detailWaveScrubbing=false;
// Scrub speed temporarily overrides transport; it never edits canonical speed.
let temporaryScrubSpeed=null,scrubMotionToken=0,scrubMotionFrame=0;
const ab={a:0,b:0,enabled:true};
let loopMarkers=[],markerUndo=null;
function mainTab(){
  return document.body.dataset.mainTab==="model"?"model":"player";
}
function preferredWaveMode(){
  return mainTab()==="player"?(isPCMModel(lab.mode)?"player":"wet"):
    GRANULAR_EXPERIMENT?"dry":"wet";
}
let graphMax=2000;
let graphAlphaBeforeZoom=0;
const controls={
  main:$("#play-main"),dry:$("#play-dry"),wet:$("#play-wet"),stop:$("#stop"),
  render:$("#render"),download:$("#download")
};
// The older model-comparison lab keeps its separate Stop action for its
// inherited regression path. The normal player uses only icon transport.
controls.stop.hidden=document.body.dataset.legacyTools!=="1";
controls.dry.hidden=document.body.dataset.legacyTools!=="1";
controls.wet.hidden=document.body.dataset.legacyTools!=="1";
const transportIcons={
  play:'<path d="M6 3.8v16.4L20 12 6 3.8Z"/>',
  pause:'<path d="M5 4h5v16H5zM14 4h5v16h-5z"/>',
  stop:'<path d="M6 6h12v12H6z"/>'
};
function setMainTransportIcon(kind,label){
  controls.main.innerHTML='<svg data-transport-icon viewBox="0 0 24 24" aria-hidden="true">'+
    transportIcons[kind]+'</svg>';
  controls.main.setAttribute("aria-label",label);
  controls.main.title=label;
}
const syncSkipDisabled=()=>{
  const disabled=controls.main.disabled||!hasAudioSource();
  $("#seek-backward").disabled=disabled;
  $("#seek-forward").disabled=disabled;
};
new MutationObserver(syncSkipDisabled).observe(controls.main,
  {attributes:true,attributeFilter:["disabled"]});
const dualControls={};
let lowUnitControl=null,highUnitControl=null,pivotUnitControl=null,aMinUnitControl=null,sineUnitControl=null,slopeUnitControl=null;
const state={
  ctx:null,decoded:null,dry:null,source:null,loadingSource:null,overviewPeaks:null,
  offline:null,offlineWorker:null,
  module:null,workletLoaded:false,player:null,processingRecovery:null,
  position:0,seek:0,
  qualityIndex:0,settingsRevision:0,name:"audio",fileName:"",fileMeta:"音声未選択",processing:false,
  precise:Object.create(null),
  effective:{low:20,high:16000},raf:0,lastStats:null,mathCore:null,wasmPromise:null,rebuildTimer:null,overviewResizeTimer:null,sine:null,loadToken:0,transportEpoch:0
};
// User listening level is independent of transport and temporary seek fades.
// Persist only this small preference, never a source or its PCM.
const OUTPUT_LEVEL_KEY="audio-lab-output-level";
let outputPreference={volume:100,muted:false};
try{
  const saved=localStorage.getItem(OUTPUT_LEVEL_KEY);
  if(saved!==null)outputPreference=validateOutputLevel(JSON.parse(saved));
}catch{}
function refreshOutputLevel(){
  const {volume,muted}=outputPreference;
  $("#player-volume").value=String(volume);
  $("#player-volume-value").textContent=volume+"%";
  const button=$("#player-mute");
  button.setAttribute("aria-pressed",String(muted));
  button.textContent=muted?"消音解除":"消音";
  const toggle=$("#player-volume-toggle");
  toggle.dataset.muted=String(muted);
  toggle.setAttribute("aria-label","マスター音量 "+volume+"%"+(muted?"（消音中）":""));
  toggle.title=toggle.getAttribute("aria-label");
}
function editOutputLevel(next){
  outputPreference=validateOutputLevel(next);
  state.player?.outputLevel?.set(outputPreference);
  refreshOutputLevel();
  try{localStorage.setItem(OUTPUT_LEVEL_KEY,JSON.stringify(outputPreference));}catch{}
}
$("#player-volume").addEventListener("input",event=>{
  editOutputLevel({...outputPreference,volume:Number(event.target.value)});
});
$("#player-mute").addEventListener("click",()=>{
  editOutputLevel({...outputPreference,muted:!outputPreference.muted});
});
// μchordbot hover/focus reveal: the existing panel visibility is the only
// state. Native range input and outputPreference still own volume/mute.
const volumeShell=$("#player-volume-control"),volumeToggle=$("#player-volume-toggle");
const volumePanel=$("#player-volume-panel"),volumeRange=$("#player-volume");
function setVolumePanel(open){
  volumePanel.hidden=!open;
  volumeToggle.setAttribute("aria-expanded",String(open));
}
volumeShell.addEventListener("pointerenter",event=>{
  if(event.pointerType==="mouse")setVolumePanel(true);
});
volumeShell.addEventListener("pointerleave",event=>{
  if(event.pointerType==="mouse"&&!volumeShell.contains(document.activeElement))
    setVolumePanel(false);
});
volumeShell.addEventListener("focusin",()=>setVolumePanel(true));
volumeShell.addEventListener("focusout",event=>{
  if(!volumeShell.contains(event.relatedTarget)&&!volumeShell.matches(":hover"))
    setVolumePanel(false);
});
volumeToggle.addEventListener("click",()=>{
  volumeToggle.focus({preventScroll:true});setVolumePanel(true);
});
document.addEventListener("pointerdown",event=>{
  if(!volumeShell.contains(event.target)){
    if(volumeShell.contains(document.activeElement))document.activeElement.blur();
    setVolumePanel(false);
  }
},true);
volumeShell.addEventListener("keydown",event=>{
  if(event.key==="Escape"){
    event.preventDefault();volumeToggle.focus({preventScroll:true});setVolumePanel(false);
  }
});
volumeRange.addEventListener("pointerdown",()=>volumeRange.focus({preventScroll:true}));
setVolumePanel(false);refreshOutputLevel();
const lab={mode:initialModel,speed:1,semitones:0,fftSize:2048,shortFftSize:512,longFftSize:2048,referenceWindows:8,periodCycles:8,individual:false,processed:null,worker:null,job:0};
function setPlayerProcessingStatus(phase,{transport,model=lab.mode,
  individual=lab.individual,speed=granular.speed,pitch=granular.pitch}={}){
  const status=$("#granular-optin-status");
  if(!status)return;
  const currentPlayer=state.player;
  const resolvedTransport=transport||
    (currentPlayer?.paused?"paused":currentPlayer?"playing":"stopped");
  status.dataset.processingState=phase;
  status.textContent=formatPlaybackStatus({transport:resolvedTransport,
    phase,model,individual,speed,pitch,rateLinked:granular.linked});
}
function setPlayerProcessingDetail(text){
  const detail=$("#rt-telemetry");
  if(detail)detail.textContent=text;
}
const labReady=()=>lab.mode!=="live"&&!isPCMModel(lab.mode)&&
  lab.processed?.model===lab.mode&&lab.processed?.speed===lab.speed&&lab.processed?.semitones===lab.semitones;

// Continuous log bands around 20 Hz: 0..200 resolves 0.001..20 Hz,
// 200..1000 resolves 20..20,000 Hz. Exact typed values remain independent.
const MIN_POSITIVE_HZ=0.001;
const LOW_BREAK=200;
const hzFromScale=value=>{
  const x=clamp(Number(value),0,1000);
  return x<=LOW_BREAK?
    MIN_POSITIVE_HZ*Math.exp(Math.log(20/MIN_POSITIVE_HZ)*x/LOW_BREAK):
    20*Math.exp(Math.log(1000)*(x-LOW_BREAK)/(1000-LOW_BREAK));
};
// 0Hz is its own pivot position; the positive track covers 0.001Hz..20kHz
// with a smooth break at 20Hz to avoid losing sub-bass harmonic links.
const pivotFromScale=value=>{
  const x=clamp(Number(value),0,1000);
  if(x<=0)return 0;
  if(x<=200)return .001*Math.exp(Math.log(20000)*(x-1)/199);
  return 20*Math.exp(Math.log(1000)*(x-200)/800);
};
const scaleFromPivot=hz=>{
  if(hz<=0)return 0;
  if(hz<=20)return 1+Math.round(199*Math.log(Math.max(.001,hz)/.001)/Math.log(20000));
  return 200+Math.round(800*Math.log(Math.min(20000,hz)/20)/Math.log(1000));
};
const scaleFromHz=hz=>{
  const f=clamp(hz,MIN_POSITIVE_HZ,20000);
  return f<=20?
    Math.round(LOW_BREAK*Math.log(f/MIN_POSITIVE_HZ)/Math.log(20/MIN_POSITIVE_HZ)):
    Math.round(LOW_BREAK+(1000-LOW_BREAK)*Math.log(f/20)/Math.log(1000));
};
const hzText=hz=>hz>=1000?(hz/1000).toFixed(hz>=10000?1:2)+" kHz":hz<20?Number(hz.toFixed(3))+" Hz":Math.round(hz)+" Hz";
const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
const round3=value=>Math.round((value+Number.EPSILON)*1000)/1000;
const concise3=value=>Number.isFinite(value)?String(Number(formatFixedDecimal(value,3))):"—";
const displayDigits=()=>Number($("#decimal-digits")?.value||3);
const displayNumber=value=>String(Number(formatFixedDecimal(value,displayDigits())));
const scalar=(name,fallback)=>name==="low"&&lowUnitControl?lowUnitControl.value:
  name==="high"&&highUnitControl?highUnitControl.value:
  name==="axis-pivot"&&pivotUnitControl?pivotUnitControl.value:
  name==="a-min"&&aMinUnitControl?aMinUnitControl.value:
  name==="axis-slope"&&slopeUnitControl?slopeUnitControl.value:(state.precise[name]??fallback());
function refreshAxisShiftView(p,force=false){
  const unitSelector=$("#axis-shift-unit"),field=$("#axis-shift-value");
  const allowed=axisShiftUnits(p.curvature);
  for(const option of unitSelector.options)option.disabled=!allowed.includes(option.value);
  if(!allowed.includes(unitSelector.value))unitSelector.value="coordinate";
  const unit=unitSelector.value,ref=p.axisReference;
  const toView=u=>axisShiftView(u,unit,p.curvature,ref);
  const min=toView(-2),max=toView(2);
  field.min=String(min);field.max=String(max);field.step=unit==="coordinate"?"0.001":"any";
  if(force||document.activeElement!==field)field.value=displayNumber(toView(p.axisShift));
  field.setAttribute("aria-label","移動量 "+unit+"（内部座標u="+concise3(p.axisShift)+"）");
}
function showNumber(id,value){
  const field=$("#"+id);
  if(id==="low-value"&&lowUnitControl){lowUnitControl.refresh();return;}
  if(id==="high-value"&&highUnitControl){highUnitControl.refresh();return;}
  if(id==="axis-pivot-value"&&pivotUnitControl){pivotUnitControl.refresh();return;}
  if(id==="a-min-value"&&aMinUnitControl){aMinUnitControl.refresh();return;}
  if(id==="axis-slope-value"&&slopeUnitControl){slopeUnitControl.refresh();return;}
  if(id==="sine-hz"&&sineUnitControl){sineUnitControl.refresh();return;}
  if(document.activeElement!==field&&Number.isFinite(value))field.value=displayNumber(value);
}
const sourceFrames=()=>state.source?.sourceFrames??state.dry?.[0]?.length??0;
const sourceChannels=()=>state.source?.channelCount??state.dry?.length??0;
const hasAudioSource=()=>Boolean((state.source||state.dry)&&state.decoded);
syncSkipDisabled();
const duration=()=>sourceFrames()&&state.decoded?.sampleRate?
  sourceFrames()/state.decoded.sampleRate:0;
// #36 R3: thin UI over source-timeline + existing granular bridge contracts.
// Presentation rounding and rail visibility must not rewrite canonical values.
function refreshGranular(changedKind=null){
  if(!PLAYER_GRANULAR_AVAILABLE)return;
  if(changedKind===null||changedKind==="speed"){
    const slider=$("#granular-speed"),input=$("#granular-speed-value");
    slider.min=String(-granular.railMax);slider.max=String(granular.railMax);
    slider.value=String(speedOnRail(granular.speed,granular.railMax));
    slider.setAttribute("aria-valuetext",formatPlaybackSpeed(granular.speed)+"倍");
    syncInlineNumber(input,granular.speed);
    $("#granular-speed-output").textContent=formatPlaybackSpeed(granular.speed)+"×";
    const rangeHint="速度レールの範囲：±"+granular.railMax+"倍。右クリック・長押し・Shift+F10で切替";
    const speedMenuHint=rangeHint+"。長押し・右クリック・Shift+F10で範囲設定／速度を1倍に戻す";
    $("#granular-speed-label").title=speedMenuHint;
    $("#granular-speed-label").setAttribute("aria-description",speedMenuHint);
    input.setAttribute("aria-description",rangeHint);
    $("#granular-rail-note").textContent=Math.abs(granular.speed)>granular.railMax?
      "指定速度はレール外です。直接入力した数値は保持されています。":"";
  }
  if(changedKind===null||changedKind==="pitch"||granular.linked){
    const slider=$("#granular-pitch"),input=$("#granular-pitch-value");
    const pitch=granular.linked?naturalPitchSemitones(granular.speed):granular.pitch;
    slider.disabled=granular.linked;input.disabled=granular.linked;
    input.placeholder=pitch===null?"—":"";
    slider.value=String(pitch??0);
    syncInlineNumber(input,pitch);
    $("#granular-pitch-output").textContent=pitch===null?"—":formatFixedDecimal(pitch)+" 半音";
  }
  const link=$("#granular-rate-link");
  link.setAttribute("aria-pressed",String(granular.linked));
  link.title=granular.linked?"速度と音程の連動を解除":"速度と音程を連動（音程補正なし）";
  link.setAttribute("aria-label",link.title);
  link.disabled=lab.individual&&!isPCMModel(lab.mode);
  $("#granular-pitch-label").setAttribute("aria-disabled",String(granular.linked));
}
// All waveform-scrub commands share one queue: an old seek must NEVER apply
// after the gesture's newest speed or after its kinetic release.
function queueScrubCommand(player,speed,frame=null){
  if(state.player!==player)return;
  const held=player.scratchQueued?.frame;
  player.scratchQueued={speed,frame:frame??held??null};
  if(player.scratchBusy)return;
  player.scratchBusy=true;
  void (async()=>{
    while(state.player===player&&player.scratchQueued){
      const next=player.scratchQueued;
      player.scratchQueued=null;
      if(next.frame!==null)
        await player.pcmBridge.scrub(next.frame,next.speed);
      else
        await player.pcmBridge.setSpeed(next.speed);
    }
  })().catch(error=>{
    if(state.player===player)
      message("波形スクラブの音声反映失敗: "+error.message,"error");
  }).finally(()=>{player.scratchBusy=false;});
}
function cancelTemporaryScrub(restore=true,sourceFrame=null){
  scrubMotionToken++;
  if(scrubMotionFrame)cancelAnimationFrame(scrubMotionFrame);
  scrubMotionFrame=0;
  const active=temporaryScrubSpeed!==null,p=state.player;
  const restoreFrame=sourceFrame;
  if(p){
    if(p.scrubSpeedTimer){clearTimeout(p.scrubSpeedTimer);p.scrubSpeedTimer=null;}
    p.scratchQueued=null;
  }
  temporaryScrubSpeed=null;
  if(restore&&active&&p?.rawPCM&&p.granular&&!p.initializing&&!p.paused)
    queueScrubCommand(p,granular.speed,restoreFrame);
}
function setTemporaryScrubSpeed(value,_force=false,frame=null){
  temporaryScrubSpeed=validatePlaybackSpeed(value);
  const p=state.player;
  if(!p?.rawPCM||!p.granular||p.initializing||p.paused)return;
  queueScrubCommand(p,temporaryScrubSpeed,frame);
}
function waveformScrubMotion(speed,phase,sourceFrame=null){
  if(phase==="cancel"){cancelTemporaryScrub();return;}
  // A late gesture/idle callback must not reinstate an override once hidden.
  if(document.hidden)return;
  if(phase==="hold"||phase==="move"){
    // A fresh drag replaces any previous inertia without changing settings.
    if(scrubMotionFrame){
      scrubMotionToken++;cancelAnimationFrame(scrubMotionFrame);scrubMotionFrame=0;
    }
    setTemporaryScrubSpeed(phase==="hold"?0:speed,phase==="hold",sourceFrame);
    return;
  }
  if(phase!=="release")return;
  scrubMotionToken++;
  if(scrubMotionFrame)cancelAnimationFrame(scrubMotionFrame);
  const token=scrubMotionToken,started=performance.now();
  const from=validatePlaybackSpeed(scaleScrubInertia(speed,scrubInertia/100));
  const duration=scrubReturnDuration(from,scrubInertia/100);
  // A held finger eases out from 0x; a quick throw continues in its signed
  // direction and smoothly converges to the user's configured playback speed.
  const frame=()=>{
    if(token!==scrubMotionToken)return;
    if(!hasAudioSource()){cancelTemporaryScrub(false);return;}
    const elapsed=performance.now()-started;
    const target=returnToPlaySpeed(from,granular.speed,elapsed,duration);
    setTemporaryScrubSpeed(target,elapsed>=duration);
    if(elapsed<duration)scrubMotionFrame=requestAnimationFrame(frame);
    else{
      scrubMotionFrame=0;
      temporaryScrubSpeed=null;
      const p=state.player;
      if(p?.rawPCM&&p.granular&&!p.initializing)
        queueScrubCommand(p,granular.speed);
    }
  };
  scrubMotionFrame=requestAnimationFrame(frame);
}
document.addEventListener("visibilitychange",()=>{
  // The display RAF may stop in the background while the audio Worklet
  // continues. End only the temporary override, not the transport.
  if(document.hidden&&(scrubMotionFrame||temporaryScrubSpeed!==null))
    cancelTemporaryScrub();
  if(!document.hidden){
    // Continue the existing source grid, not a new scan of completed bins.
    if(state.source)void sampleSourceOverview(state.source);
    drawAudio();
  }
  refreshPlayhead(true);
});
function editGranular(kind,raw,fromModelTab=false){
  if(kind==="pitch"&&granular.linked)return;
  const input=$("#granular-"+kind+"-value");
  if(!String(raw).trim()){
    input.setCustomValidity("値を入力してください");input.reportValidity();return;
  }
  const value=Number(raw);
  try{
    if(kind==="speed")validatePlaybackSpeed(value);
    else if(!Number.isFinite(value)||value<-12||value>12)
      throw RangeError("音程は±12半音まで");
  }catch(error){
    input.setCustomValidity(error.message);input.reportValidity();return;
  }
  input.setCustomValidity("");
  if(Object.is(granular[kind],value)){refreshGranular(kind);return;}
  granular[kind]=value;refreshGranular(kind);
  const bridge=state.player?.pcmBridge;
  if(!bridge||!isPCMModel(bridge.processingMode)){
    setPlayerProcessingStatus(state.player&&state.player.mode!=="dry"?
      "pending":state.player?"saved":"ready");
    // Keep selected model parameters synchronized even while stopped.
    // This also rechecks a pending model when its requested speed becomes
    // feasible, without changing the canonical value or faking application.
    if(!fromModelTab&&!isPCMModel(lab.mode))
      void labSettingsChanged();
    return;
  }
  if(kind==="speed"&&temporaryScrubSpeed!==null){
    setPlayerProcessingStatus("pending");return;
  }
  setPlayerProcessingStatus("pending");
  void (kind==="speed"?bridge.setSpeed(value):bridge.setPitch(value))
    .catch(error=>{
      if(state.player?.pcmBridge!==bridge)return;
      setPlayerProcessingStatus("failed");
      setPlayerProcessingDetail("PCM設定失敗: "+error.message);
      message("実験音声設定の反映失敗: "+error.message,"error");
    });
  // The previously selected model may have been pending; honor it as soon as
  // its real backend supports the newly entered speed, including during play.
  if(!fromModelTab&&!isPCMModel(lab.mode))
    void labSettingsChanged();
}
if(PLAYER_GRANULAR_AVAILABLE){
  $("#granular-optin-controls").hidden=false;
  $("#granular-rate-link").addEventListener("click",()=>{
    if(lab.individual&&!isPCMModel(lab.mode))return;
    const next=!granular.linked;
    granular.linked=next;refreshGranular();
    const p=state.player;
    if(!p?.rawPCM||!p.granular){setPlayerProcessingStatus("ready");return;}
    setPlayerProcessingStatus("pending");
    void p.pcmBridge.setRateLinked(next).catch(error=>{
      if(state.player!==p||granular.linked!==next)return;
      setPlayerProcessingStatus("failed");
      message("連動設定の反映失敗: "+error.message,"error");
    });
  });
  if(GRANULAR_EXPERIMENT){
    controls.dry.textContent="▶ 粒状音程（実験）";
    controls.dry.title="以前の実験ルートと同一の独立音程再生。";
  }
  // The Frequency Warp wheel owns the entire digit/scroll/cancel lifecycle.
  // This adapter only supplies Audio Lab's existing parameter meaning.
  const wheel=createDigitWheelPicker({onValue:(kind,value)=>{
    if(!Number.isFinite(value)||Math.abs(value)>(kind==="speed"?8:12))return false;
    editGranular(kind,String(value));return true;
  }});
  const wheelPlaces=(kind,value)=>{
    const [mantissa,exponent="0"]=String(Math.abs(value)).split("e");
    const decimalPlaces=(mantissa.split(".")[1]?.length??0)-Number(exponent);
    const precision=Math.min(12,Math.max(4,decimalPlaces));
    return [...(kind==="pitch"?[1,0]:[0]),
      ...Array.from({length:precision},(_,i)=>-i-1)];
  };
  const wheelActions={};
  for(const k of ["speed","pitch"]){
    const slider=$("#granular-"+k),input=$("#granular-"+k+"-value");
    slider.addEventListener("input",()=>editGranular(k,slider.value));
    mountInlineRangeStepper(slider,{onStep:direction=>{
      // Fine steps operate on the accepted precise value, not the clamped
      // rail proxy. The visible range is presentation-only (U05).
      const before=granular[k],limit=k==="speed"?8:12;
      const next=incrementCanonical(before,Number(slider.step),direction,-limit,limit);
      if(Object.is(before,next))return false;
      editGranular(k,String(next));return true;
    }});
    input.addEventListener("change",()=>editGranular(k,input.value));
    if(document.body.dataset.legacyTools==="1")continue;
    input.setAttribute("aria-haspopup","dialog");
    input.setAttribute("aria-controls","vr-wheel-overlay");
    input.setAttribute("aria-expanded","false");
    input.title="ダブルクリックで数値編集。長押し・右クリックでメニュー、Alt+↓で桁ロール";
    const openWheel=()=>{
      if(input.disabled||wheel.isOpen())return;
      wheel.open({key:k,label:k==="speed"?"速度":"音程",
        value:granular[k],places:wheelPlaces(k,granular[k]),
        signed:true,trigger:input});
    };
    wheelActions[k]=openWheel;
    input.addEventListener("keydown",event=>{
      if(input.readOnly&&event.altKey&&event.key==="ArrowDown"){
        event.preventDefault();openWheel();
      }
    });
  }
  // One shared gesture owner. Only the parameter-specific menu items differ.
  const tuneMenuTargets=["speed","pitch"].flatMap(k=>[
    $("#granular-"+k+"-label"),$("#granular-"+k+"-value")]);
  attachParameterContextMenu({doc:document,targets:tuneMenuTargets,
    suppressClickAfterHold:true,getItems:node=>{
      const k=node.id.includes("-speed-")?"speed":"pitch";
      if(k==="pitch"&&granular.linked)return [];
      return [
        ...(k==="speed"?SPEED_RAIL_PRESETS.map(range=>({
          label:"±"+range+"倍",role:"menuitemradio",checked:granular.railMax===range,
          onSelect:()=>{
            granular.railMax=validateSpeedRailRange(range);refreshGranular("speed");
          }
        })):[]),
        {label:k==="speed"?"速度を1倍に戻す":"音程を0半音に戻す",
          onSelect:()=>editGranular(k,k==="speed"?"1":"0")},
        ...(wheelActions[k]?[{label:"桁ロール",onSelect:wheelActions[k]}]:[])
      ];
    }});
  refreshGranular();
}
// One double-activation owner: pointer events qualify the two taps; the
// trusted click performs writable focus synchronously (mobile keyboard).
// Native dblclick is not another activation path.
let directTapCandidate=null;
document.addEventListener("pointerdown",event=>{
  if(directTapCandidate&&!directTapCandidate.node.contains(event.target))directTapCandidate=null;
},true);
function bindDirectActivation(node,activate,isEditing=()=>false){
  let pressed=null,ready=false;
  const clear=()=>{
    if(directTapCandidate?.node===node)directTapCandidate=null;
    pressed=null;ready=false;
  };
  node.addEventListener("pointerdown",event=>{
    ready=false;
    if(event.button!==0||isEditing()){clear();return;}
    pressed={id:event.pointerId,x:event.clientX,y:event.clientY,at:performance.now()};
  });
  node.addEventListener("pointercancel",clear);
  node.addEventListener("pointerup",event=>{
    const p=pressed;pressed=null;
    if(!p||p.id!==event.pointerId||isEditing()){clear();return;}
    const now=performance.now();
    if(now-p.at>350||Math.hypot(event.clientX-p.x,event.clientY-p.y)>10){
      clear();return;
    }
    const first=directTapCandidate;
    if(first?.node===node&&now-first.at<=450&&Math.hypot(event.clientX-first.x,event.clientY-first.y)<=18){
      directTapCandidate=null;ready=true;
    }else directTapCandidate={node,x:event.clientX,y:event.clientY,at:now};
  });
  node.addEventListener("click",event=>{
    if(!ready||event.button!==0||isEditing())return;
    clear();event.preventDefault();activate();
  });
  node.addEventListener("contextmenu",clear);
  node.addEventListener("keydown",event=>{
    if(!isEditing()&&(event.key==="Enter"||event.key==="F2")){
      clear();event.preventDefault();activate();
    }
  });
}
// Shared display/draft contract. data-canonical-value is a projection of
// the consumer's accepted value, not a second DSP state owner.
function renderInlineNumber(input){
  const raw=input.dataset.canonicalValue??"";
  const digits=input.dataset.displayDigits;
  const display=raw===""?"":digits===undefined?raw:
    formatFixedDecimal(Number(raw),Number(digits));
  if(input.value!==display)input.value=display;
}
function syncInlineNumber(input,value){
  input.dataset.canonicalValue=value===null?"":String(value);
  if(input.disabled){
    input.readOnly=true;input.setCustomValidity("");
  }
  if(input.readOnly)renderInlineNumber(input);
}
function mountInlineRangeStepper(slider,options={}){
  const input=document.getElementById(slider.id+"-value");
  return mountRangeStepButtons(slider,{...options,
    onAttempt:()=>finishInlineNumber(input,false)});
}
function finishInlineNumber(input,commit){
  if(input.readOnly)return;
  const valid=input.validity.valid&&input.value.trim()!=="";
  const changed=input.value!==input.dataset.canonicalValue;
  input.readOnly=true;
  // Commit only the explicit draft, never the rounded presentation value.
  if(commit&&valid&&changed)
    input.dispatchEvent(new Event("change",{bubbles:true}));
  input.setCustomValidity("");renderInlineNumber(input);
  if(document.activeElement===input)input.blur();
}
for(const input of document.querySelectorAll(".inline-number input[type=number]")){
  input.readOnly=true;
  if(input.dataset.canonicalValue===undefined)
    syncInlineNumber(input,input.value);
  bindDirectActivation(input,()=>{
    if(input.disabled)return;
    if(document.activeElement===input)input.blur();
    input.readOnly=false;
    input.value=input.dataset.canonicalValue??"";
    input.focus({preventScroll:true});
    try{input.select();}catch{}
  },()=>!input.readOnly);
  // Native change on focus loss is not a commit. Only an explicit Enter
  // dispatches the consumer's change handler, with the exact raw draft.
  input.addEventListener("change",event=>{
    if(!input.readOnly||event.isTrusted)event.stopImmediatePropagation();
  },true);
  input.addEventListener("input",()=>input.setCustomValidity(""));
  for(const eventType of ["pointerdown","contextmenu"])
    input.addEventListener(eventType,event=>{if(!input.readOnly)event.stopImmediatePropagation();},true);
  input.addEventListener("keydown",event=>{
    if(input.readOnly||event.defaultPrevented||event.isComposing)return;
    if(event.key==="Escape"||event.key==="Enter"){
      event.preventDefault();event.stopPropagation();
      finishInlineNumber(input,event.key==="Enter");
    }
  });
  const rail=document.getElementById(input.id.replace(/-value$/,""));
  if(rail?.type==="range")
    for(const type of ["pointerdown","input","change"])
      rail.addEventListener(type,()=>finishInlineNumber(input,false),true);
}
// Playback / model tab navigation owns presentation only. Existing song,
// transport, output node, typed edits, research settings stay mounted.
// Only one transport control group exists. Move that DOM node between tab
// surfaces without re-registering listeners or duplicating player state.
const playerActionsSlot=$("#player-actions-slot");
const modelTransportHost=$("#model-transport-host");
const sharedTransport=playerActionsSlot.querySelector("#shared-transport");
function selectWorkspaceTab(target){
  if(target!=="player"&&target!=="model")return;
  document.body.dataset.mainTab=target;
  (target==="model"?modelTransportHost:playerActionsSlot).appendChild(sharedTransport);
  if(target==="model")$("#model-audio-note").textContent=hasAudioSource()?
    state.fileMeta:"音源は「再生」タブで選択してください。";
  for(const mode of ["player","model"]){
    const btn=$("#main-tab-"+mode);
    btn.setAttribute("aria-selected",String(target===mode));
    btn.tabIndex=target===mode?0:-1;
  }
  requestAnimationFrame(()=>{
    drawAudio();drawCurve();
    // A stopped transport has no periodic display frame to detect the new
    // tab dimensions. The active playback loop still owns its own paint.
    if(!state.raf)paintPlayhead(true);
  });
}
for(const mode of ["player","model"]){
  $("#main-tab-"+mode).addEventListener("click",()=>selectWorkspaceTab(mode));
  $("#main-tab-"+mode).addEventListener("keydown",event=>{
    if(event.key!=="ArrowLeft"&&event.key!=="ArrowRight"&&
       event.key!=="Home"&&event.key!=="End")return;
    event.preventDefault();
    const next=event.key==="Home"?"player":event.key==="End"?"model":
      event.key==="ArrowLeft"?"player":"model";
    selectWorkspaceTab(next);$("#main-tab-"+next).focus();
  });
}
selectWorkspaceTab(mainTab());

function refreshAB(){
  const present=hasAudioSource();
  const panel=$("#player-loop-controls");
  panel.hidden=!present;
  const loopButton=$("#player-loop-toggle");
  loopButton.setAttribute("aria-pressed",String(ab.enabled));
  loopButton.disabled=!present;
  const markerButton=$("#player-marker-toggle");
  markerButton.dataset.markCount=String(loopMarkers.length);
  markerButton.setAttribute("aria-pressed",String(loopMarkers.length>0));
  markerButton.setAttribute("aria-label",loopMarkers.length?
    `目印 ${loopMarkers.length}件`:"目印を追加");
  markerButton.title=loopMarkers.length?
    `目印 ${loopMarkers.length}件・タップで追加/削除、長押しですべて削除`:
    "タップで目印を追加、長押しですべて削除";
  markerButton.setAttribute("aria-description","現在時刻を開くと目印の移動・削除・復元ができます");
  markerButton.title+="。時刻をタップして編集・復元";
  markerButton.disabled=!present;
  if(!present)return;
  const frames=sourceFrames();
  for(const [id,value] of [["a",ab.a],["b",ab.b]]){
    const input=$("#player-loop-"+id);
    input.max=String(id==="a"?frames-1:frames);
    if(document.activeElement!==input)input.value=String(value);
  }
  $("#player-loop-enabled").checked=ab.enabled;
  const workerPlayback=Boolean(state.player?.labStream);
  for(const id of ["player-loop-a","player-loop-b","player-loop-enabled",
    "player-loop-a-now","player-loop-b-now","player-loop-toggle",
    "player-marker-toggle"])
    $("#"+id).disabled=false;
  if(workerPlayback)
    $("#player-loop-hint").textContent=
      "研究WorkerのA/Bは安全な区間境界で反映します。";
  paintPlayhead(true);
}
function syncLoopToPlayer(player=state.player){
  if((!player?.pcmBridge&&!player?.labStream)||player.initializing)return;
  const requested={a:ab.a,b:ab.b,enabled:ab.enabled};
  const same=(x,y)=>x?.a===y.a&&x?.b===y.b&&x?.enabled===y.enabled;
  if(!player.labStream){
    // The bridge owns bounded endpoint preparation. Publish each new intent
    // immediately so an obsolete read cannot send its old loop configuration.
    if(same(player.requestedLoop,requested)||
       (!player.requestedLoop&&same(player.acceptedLoop,requested)))return;
    player.requestedLoop=requested;
    player.loopAwaitingRender=null;
    $("#player-loop-hint").textContent="区間設定を準備中です。";
    void player.pcmBridge.setLoopConfiguration(
      requested.a,requested.b,requested.enabled
    ).then(receipt=>{
      if(state.player!==player||player.requestedLoop!==requested)return;
      if(receipt?.stale)throw Error("区間設定が別の操作で上書きされました");
      player.requestedLoop=null;
      player.acceptedLoop=requested;
      player.loopAwaitingRender={requested,revision:receipt.revision};
      $("#player-loop-hint").textContent="区間設定を受理しました。音声ブロックへの反映待ちです。";
    }).catch(error=>{
      if(state.player!==player||player.requestedLoop!==requested)return;
      player.requestedLoop=null;
      player.acceptedLoop=null;
      $("#player-loop-hint").textContent="区間変更が反映されません: "+error.message;
      message("区間ループ設定の反映失敗: "+error.message,"error");
    });
    return;
  }
  // The optional research stream has its own staged Worker activation.
  if(!player.loopBusy&&!player.pendingLoop&&same(player.acceptedLoop,requested))return;
  player.pendingLoop=requested;
  if(player.loopBusy)return;
  player.loopBusy=true;
  void (async()=>{
    while(state.player===player&&player.pendingLoop){
      const requested=player.pendingLoop;
      player.pendingLoop=null;
      await player.stream.updateLoop(requested);
      if(state.player!==player)return;
      player.acceptedLoop=requested;
    }
    if(state.player===player)
      $("#player-loop-hint").textContent=
        "A/B区間を研究モデルの共通PCM時計へ反映しました。";
  })().catch(error=>{
    if(state.player===player){
      $("#player-loop-hint").textContent="区間変更が反映されません: "+error.message;
      message("区間ループ設定の反映失敗: "+error.message,"error");
    }
  }).finally(()=>{
    player.loopBusy=false;
    if(state.player===player&&player.pendingLoop)syncLoopToPlayer(player);
  });
}
function editAB(edge,raw){
  const input=$("#player-loop-"+edge),frames=sourceFrames();
  const value=Number(raw);
  // The user's chosen endpoint takes precedence. Crossing the OTHER
  // endpoint is a normal interval-edit operation, not an input error:
  // carry the previous duration when possible and clip at source edges.
  if(!frames||String(raw).trim()===""||!Number.isSafeInteger(value)){
    input.setCustomValidity("");
    $("#player-loop-hint").textContent="区間は整数サンプルで指定してください。元の区間を保持しています。";
    return;
  }
  const next=reconcileLoopEndpoint(ab,edge,value,frames);
  if(!next)return;
  const {a:nextA,b:nextB}=next;
  // An end-exclusive interval always includes at least one real sample.
  // These conditions hold even for the first/last frame and a 1-frame A/B.
  if(!(nextA>=0&&nextA<nextB&&nextB<=frames))
    throw Error("invalid A/B interval after automatic adjustment");
  input.setCustomValidity("");
  if(document.activeElement===input)
    input.value=String(edge==="a"?nextA:nextB);
  if(ab.a===nextA&&ab.b===nextB){refreshAB();return;}
  const movedPeer=edge==="a"?nextB!==ab.b:nextA!==ab.a;
  ab.a=nextA;ab.b=nextB;
  $("#player-loop-hint").textContent=movedPeer?
    "指定位置を"+edge.toUpperCase()+"に設定し、もう一方の端点も自動調整しました。":
    "区間の反映を要求しました。";
  refreshAB();syncLoopToPlayer();
}
for(const edge of ["a","b"]){
  const input=$("#player-loop-"+edge);
  input.addEventListener("input",()=>input.setCustomValidity(""));
  input.addEventListener("change",()=>editAB(edge,input.value));
  input.addEventListener("keydown",e=>{if(e.key==="Enter")input.blur();});
}
$("#player-loop-enabled").addEventListener("change",event=>{
  if(!hasAudioSource())return;
  ab.enabled=event.target.checked;
  $("#player-loop-hint").textContent=ab.enabled?
    "区間をループします。":"区間ループをOFFにしました。";
  refreshAB();
  syncLoopToPlayer();
});
function currentSourceFrame(){
  if(!hasAudioSource())return 0;
  return clamp(Math.round(playPosition()*state.decoded.sampleRate),0,sourceFrames());
}
function applyABRange(next,{enabled=ab.enabled,hint="A/B区間を更新しました。"}={}){
  const frames=sourceFrames();
  if(!next||!frames||!Number.isSafeInteger(next.a)||!Number.isSafeInteger(next.b)||
     next.a<0||next.a>=next.b||next.b>frames)return false;
  const changed=ab.a!==next.a||ab.b!==next.b||ab.enabled!==enabled;
  if(!changed){refreshAB();return false;}
  ab.a=next.a;ab.b=next.b;ab.enabled=enabled;
  $("#player-loop-enabled").checked=enabled;
  $("#player-loop-hint").textContent=hint;
  refreshAB();syncLoopToPlayer();
  return true;
}
// One transient precision surface, with a source-fenced draft. No input
// is sent to playback/loop state until the user explicitly applies it.
const precisionPanel=$("#source-precision");
const precisionDrag=initFloatingPanelDrag({host:precisionPanel,head:precisionPanel.querySelector(".settings-head"),storageKey:"audio-lab:precision-position:v1"});
function closePrecision(){
  precisionPanel.hidden=true;precisionPanel.removeAttribute("open");precisionDraft=null;
  $("#position-options").setAttribute("aria-expanded","false");
}
const precisionTarget=$("#precision-target"),precisionSample=$("#precision-sample"),
  precisionTime=$("#precision-time"),precisionApply=$("#precision-apply"),
  precisionInfo=$("#precision-info");
let precisionDraft=null;
function precisionBounds(){
  const {frames,loop}=precisionDraft,target=precisionTarget.value;
  return {min:target==="b"?1:0,max:target==="b"?frames:
    target==="shift"?frames-(loop.b-loop.a):frames-1};
}
function precisionRange(){
  const {frame,frames,loop}=precisionDraft,target=precisionTarget.value;
  return target==="shift"?shiftLoopToFrame(loop,"a",frame,frames):
    target==="a"||target==="b"?reconcileLoopEndpoint(loop,target,frame,frames):loop;
}
function showPrecision(valid=true,origin=null){
  const draft=precisionDraft,target=precisionTarget.value;
  const hasMarker=target!=="marker"||draft.markerFrame!==null;
  const collision=valid&&target==="marker"&&hasMarker&&
    !moveSourceMarker(draft.markers,draft.markerFrame,draft.frame,draft.frames);
  valid=valid&&hasMarker&&!collision;
  draft.valid=valid;
  precisionSample.disabled=precisionTime.disabled=!hasMarker;
  precisionApply.disabled=!valid;
  const {min,max}=precisionBounds();
  for(const [id,direction] of [["#precision-minus",-1],["#precision-plus",1]])
    $(id).disabled=!valid||(direction<0?draft.frame<=min:draft.frame>=max);
  if(!valid){
    precisionInfo.textContent=!hasMarker?"目印がありません。Markで追加できます。":
      collision?"その位置には既に目印があります。別のサンプルを指定してください。":
      "音源内の有効な時刻・整数サンプルを入力してください。";
    return;
  }
  if(origin!=="samples")precisionSample.value=String(draft.frame);
  const digits=Math.min(8,Math.max(3,Math.ceil(Math.log10(draft.rate))+1));
  if(origin!=="time")precisionTime.value=fmtTime(draft.frame/draft.rate,digits);
  if(target==="marker"){
    precisionInfo.textContent="選択した目印だけを移動します。再生位置・A/Bは変更しません。";
    return;
  }
  const next=precisionRange(),length=next.b-next.a;
  precisionInfo.textContent="A "+next.a+" / B "+next.b+" · 長さ "+length+
    " samples（"+fmtTime(length/draft.rate,digits)+"）";
}
function loadPrecisionTarget(){
  const draft=precisionDraft,target=precisionTarget.value,{min,max}=precisionBounds();
  const markerMode=target==="marker";
  $("#precision-markers").hidden=!markerMode;
  if(markerMode){
    const select=$("#precision-marker-select");
    select.replaceChildren(...draft.markers.map(frame=>new Option(fmtTime(frame/draft.rate,5)+" · "+frame, String(frame))));
    const before=adjacentSourceMarker(draft.markers,draft.position,-1),
      after=adjacentSourceMarker(draft.markers,draft.position,1);
    draft.markerFrame=draft.markers.includes(draft.position)?draft.position:
      before===null?after:after===null?before:draft.position-before<=after-draft.position?before:after;
    select.disabled=draft.markerFrame===null;
    if(draft.markerFrame!==null)select.value=String(draft.markerFrame);
    $("#precision-marker-prev").disabled=before===null;
    $("#precision-marker-next").disabled=after===null;
    $("#precision-marker-jump").disabled=$("#precision-marker-remove").disabled=draft.markerFrame===null;
    $("#precision-marker-loop").disabled=!nearestMarkerLoop(draft.markers,draft.position,draft.frames);
    $("#precision-marker-undo").disabled=!markerUndo;
    $("#precision-marker-clear").disabled=!draft.markers.length;
  }
  draft.frame=clamp(target==="seek"?draft.position:target==="marker"?draft.markerFrame??0:
    target==="b"?draft.loop.b:draft.loop.a,min,max);
  precisionSample.min=String(min);precisionSample.max=String(max);
  showPrecision();
}
$("#position-options").addEventListener("click",()=>{
  if(!hasAudioSource())return;
  if(!precisionPanel.hidden){closePrecision();return;}
  precisionDraft={source:state.source||state.dry,frames:sourceFrames(),rate:state.decoded.sampleRate,
    loop:{...ab},markers:loopMarkers,markerFrame:null,position:currentSourceFrame(),frame:0,valid:true};
  precisionTarget.value="seek";loadPrecisionTarget();precisionPanel.hidden=false;precisionPanel.setAttribute("open","");
  precisionDrag.restore();
  $("#position-options").setAttribute("aria-expanded","true");
});
precisionTarget.addEventListener("change",()=>{if(precisionDraft)loadPrecisionTarget();});
$("#precision-marker-select").addEventListener("change",()=>{
  if(!precisionDraft)return;
  const frame=Number($("#precision-marker-select").value);
  if(!precisionDraft.markers.includes(frame))return;
  precisionDraft.markerFrame=precisionDraft.frame=frame;showPrecision();
});
function precisionSourceCurrent(draft){
  return hasAudioSource()&&(state.source||state.dry)===draft.source&&
    sourceFrames()===draft.frames&&state.decoded.sampleRate===draft.rate;
}
function seekPrecisionFrame(frame,rate){
  cancelTemporaryScrub();
  const seconds=frame/rate;
  if(state.player)seek(seconds);else state.seek=seconds;
  refreshStatusSeek();
}
const clockEdit=$("#elapsed-edit");
let clockDraft=null;
function finishClockEdit(commit){
  if(!clockDraft)return;
  const draft=clockDraft;clockDraft=null;
  if(commit&&precisionSourceCurrent(draft)){
    try{
      const frame=parseSourceFrameInput(clockEdit.value,{unit:"time",sourceRate:draft.rate,min:0,max:draft.frames-1});
      seekPrecisionFrame(frame,draft.rate);
    }catch{ /* Invalid edit never changes the transport. */ }
  }
  clockEdit.hidden=true;$("#elapsed").hidden=false;
}
bindDirectActivation($("#elapsed"),()=>{
  if(!hasAudioSource()||clockDraft)return;
  clockDraft={source:state.source||state.dry,frames:sourceFrames(),rate:state.decoded.sampleRate};
  clockEdit.value=fmtTime(currentSourceFrame()/clockDraft.rate,Math.min(8,Math.ceil(Math.log10(clockDraft.rate))+1));
  $("#elapsed").hidden=true;clockEdit.hidden=false;clockEdit.focus();clockEdit.select();
});
clockEdit.addEventListener("keydown",event=>{
  if(event.key==="Enter"||event.key==="Escape"){
    event.preventDefault();finishClockEdit(event.key==="Enter");$("#elapsed").focus();
  }
});
// Losing focus does not implicitly commit or dismiss the position draft.
function precisionMarkerCommand(command){
  const draft=precisionDraft;
  if(!draft||!precisionSourceCurrent(draft)||draft.markers!==loopMarkers){
    precisionInfo.textContent="音源または目印が変更されました。閉じて開き直してください。";
    precisionApply.disabled=true;return;
  }
  if(command==="undo"){
    if(!markerUndo)return;
    loopMarkers=markerUndo;markerUndo=null;refreshAB();
  }else if(command==="clear"){
    clearLoopMarkers();
  }else if(command==="remove"){
    if(draft.markerFrame===null)return;
    replaceLoopMarkers(loopMarkers.filter(frame=>frame!==draft.markerFrame));
  }else if(command==="loop"){
    const next=nearestMarkerLoop(loopMarkers,draft.position,draft.frames);
    if(!next||ab.a!==draft.loop.a||ab.b!==draft.loop.b)return;
    applyABRange(next);
  }else{
    const frame=command==="jump"?draft.markerFrame:adjacentSourceMarker(loopMarkers,draft.position,command==="prev"?-1:1);
    if(frame===null)return;
    seekPrecisionFrame(frame,draft.rate);
  }
  closePrecision();
}
for(const command of ["prev","next","jump","remove","loop","undo","clear"])
  $("#precision-marker-"+command).addEventListener("click",()=>precisionMarkerCommand(command));
function readPrecisionInput(unit){
  if(!precisionDraft)return;
  try{
    precisionDraft.frame=parseSourceFrameInput(unit==="samples"?precisionSample.value:precisionTime.value,
      {unit,sourceRate:precisionDraft.rate,...precisionBounds()});
    showPrecision(true,unit);
  }catch{showPrecision(false,unit);}
}
precisionSample.addEventListener("input",()=>readPrecisionInput("samples"));
precisionTime.addEventListener("input",()=>readPrecisionInput("time"));
for(const [id,direction] of [["#precision-minus",-1],["#precision-plus",1]])
  $(id).addEventListener("click",()=>{
    if(!precisionDraft?.valid)return;
    const {min,max}=precisionBounds();
    precisionDraft.frame=incrementCanonical(precisionDraft.frame,1,direction,min,max);
    showPrecision();
  });
$("#precision-cancel").addEventListener("click",()=>closePrecision());
document.addEventListener("keydown",event=>{
  if(event.key==="Escape"&&!precisionPanel.hidden){closePrecision();event.preventDefault();}
});
$("#precision-form").addEventListener("submit",event=>{
  event.preventDefault();
  const draft=precisionDraft,target=precisionTarget.value;
  if(!draft?.valid)return;
  if(!precisionSourceCurrent(draft)||
     (target==="marker"?draft.markers!==loopMarkers:
      target!=="seek"&&(ab.a!==draft.loop.a||ab.b!==draft.loop.b))){
    precisionInfo.textContent="音源または区間が変更されました。閉じて開き直してください。";
    precisionApply.disabled=true;return;
  }
  if(target==="seek"){
    seekPrecisionFrame(draft.frame,draft.rate);
  }else if(target==="marker"){
    const next=moveSourceMarker(loopMarkers,draft.markerFrame,draft.frame,draft.frames);
    if(!next)return;
    replaceLoopMarkers(next);
  }else if(target==="shift"){
    applyABRange(precisionRange());
  }else editAB(target,String(draft.frame));
  closePrecision();
});
function setLoopEndpoint(edge,frame=currentSourceFrame()){
  if(!hasAudioSource())return;
  editAB(edge,String(frame));
}
function replaceLoopMarkers(next){
  if(next.length===loopMarkers.length&&next.every((frame,index)=>frame===loopMarkers[index]))return;
  markerUndo=loopMarkers;loopMarkers=next;refreshAB();
}
function toggleMarkerAtCurrentFrame(frame=currentSourceFrame()){
  if(!hasAudioSource())return;
  replaceLoopMarkers(toggleSourceMarker(loopMarkers,clamp(frame,0,sourceFrames()-1)));
}
function clearLoopMarkers(){
  replaceLoopMarkers([]);
}
function resetFullTrackLoop(){
  if(!hasAudioSource())return;
  const frames=sourceFrames();
  if(!frames)return;
  applyABRange({a:0,b:frames},{enabled:false,hint:"全体区間へ戻し、ループをOFFにしました。"});
}
function toggleLoop(){
  const input=$("#player-loop-enabled");
  input.checked=!input.checked;
  input.dispatchEvent(new Event("change",{bubbles:true}));
}
function installAudioStretchAction(element,{single,long}){
  let captured=null;
  const contextAt=event=>({sourceFrame:Number.isSafeInteger(event?.sourceFrame)?
    event.sourceFrame:currentSourceFrame()});
  // Shared press lifecycle owns cancellation, blur, visibility and capture.
  // Preserve source time captured on pointer-down and the one-shot 520ms hold.
  bindPressRepeat(element,{delay:520,exitMargin:8,
    onPress:event=>{captured=contextAt(event);if(event.pointerType==="mouse")element.focus({preventScroll:true});},
    onTap:event=>single(event?.type==="click"?contextAt(event):captured??contextAt(event)),
    onHoldStart:()=>{long(captured??contextAt());return false;}
  });
}
installAudioStretchAction($("#player-marker-toggle"),{
  single:({sourceFrame})=>toggleMarkerAtCurrentFrame(sourceFrame),
  long:clearLoopMarkers
});
installAudioStretchAction($("#player-loop-a-now"),{
  single:({sourceFrame})=>setLoopEndpoint("a",sourceFrame),
  long:()=>{if(hasAudioSource())editAB("a","0");}
});
installAudioStretchAction($("#player-loop-b-now"),{
  single:({sourceFrame})=>setLoopEndpoint("b",sourceFrame),
  long:()=>{if(hasAudioSource())editAB("b",String(sourceFrames()));}
});
installAudioStretchAction($("#player-loop-toggle"),{
  single:toggleLoop,
  long:resetFullTrackLoop
});
function message(text,type="info"){
  const node=$("#status");
  if(node.textContent!==text)node.textContent=text;
  if(node.dataset.kind!==type)node.dataset.kind=type;
}
function indicator(text){
  const node=$("#rt-indicator");
  if(node.textContent!==text)node.textContent=text;
}
function bounds(changed=""){
  const cap=state.decoded?Math.min(20000,state.decoded.sampleRate*.45):20000;
  // Reconcile physical Hz ONCE. Previously the computed peer correction was
  // overwritten by scalar() re-reading stale canonical binding values.
  const {low,high}=reconcileFrequencyBounds({
    low:scalar("low",()=>hzFromScale($("#low").value)),
    high:scalar("high",()=>hzFromScale($("#high").value)),
    cap,changed
  });
  if(lowUnitControl){
    if(!Object.is(lowUnitControl.value,low))lowUnitControl.setCanonical(low);
  }else $("#low").value=String(scaleFromHz(low));
  if(highUnitControl){
    if(!Object.is(highUnitControl.value,high))highUnitControl.setCanonical(high);
  }else $("#high").value=String(scaleFromHz(high));
  // Even with both exact values unchanged, refresh coarse handles/ARIA.
  state.effective={low,high};
  const min=$("#processing-min-hz");if(min&&document.activeElement!==min)min.value=String(low);
  showNumber("low-value",low);
  showNumber("high-value",high);
  const rail=$("#dual-range");
  rail.style.setProperty("--lo",($("#low").value/10)+"%");
  rail.style.setProperty("--hi",($("#high").value/10)+"%");
  dualControls.bounds?.sync();
  return state.effective;
}
const isHarmonicPivotLinked=()=>$("#harmonic-pivot-link").checked;
const pivotLinkTarget=()=>$("#pivot-link-target").value;
let rationalEnabledByLink=false;
function restoreRationalAfterUnlink(){
  if(rationalEnabledByLink)$("#rational-enabled").checked=false;
  rationalEnabledByLink=false;
}
function linkFeedback(reason=""){
  const note=$("#harmonic-pivot-link-note");
  note.hidden=!reason;
  note.textContent=reason;
}
function syncHarmonicToPivot(){
  const {F,m,r}=harmonicParameters(),target=pivotLinkTarget();
  const H=r*F/m;
  const pivot=target==="F"?F:H;
  if(!Number.isFinite(pivot)||pivot<0||(pivot>0&&pivot<.001)||pivot>20000){
    // Theoretical F may exceed the physical pivot rail; F belongs to the
    // harmonic controls, and must NEVER be rewritten to make P fit.
    $("#harmonic-pivot-link").checked=false;
    restoreRationalAfterUnlink();
    linkFeedback("連動解除："+(target==="F"?"元基音 F=":"仮想基音 H=")+concise3(pivot)+
      " Hz は物理起点Pの操作可能域（0Hz、または0.001〜20,000 Hz）の範囲外です。Fの値と起点Pは保持しました。");
    return scalar("axis-pivot",()=>pivotFromScale($("#axis-pivot").value));
  }
  linkFeedback("");
  if(pivotUnitControl){
    pivotUnitControl.setCanonical(pivot);
    return pivotUnitControl.value;
  }
  state.precise["axis-pivot"]=pivot;$("#axis-pivot").value=String(scaleFromPivot(pivot));
  return pivot;
}
function syncPivotToHarmonic(){
  const P=scalar("axis-pivot",()=>pivotFromScale($("#axis-pivot").value));
  const result=setFundamentalFromPivot(P,pivotLinkTarget());
  if(!result)return;
  if(pivotUnitControl)pivotUnitControl.setCanonical(result.pivot);
  else {state.precise["axis-pivot"]=result.pivot;$("#axis-pivot").value=String(scaleFromPivot(result.pivot));}
}
function settings(){
  const {low,high}=bounds();
  const qualityIndex=({eco:0,standard:1,high:2}[$("#quality").value]);
  const runtimeSampleRate=state.ctx?.sampleRate||state.decoded?.sampleRate||48000;
  const crusherRateHz=clamp(scalar("crusher-hold",()=>frequencyFromSlider($("#crusher-hold").value,runtimeSampleRate)),0,runtimeSampleRate);
  const harmonic=harmonicParameters();
  const value={
    low,high,curvature:scalar("curvature",()=>Number($("#curvature").value)),
    invert:scalar("invert",()=>Number($("#invert").value)),
    mode:$("#mode").value,outside:$("#outside").value,qualityIndex,
    engine:Number($("#engine").value),hopDiv:Number($("#overlap").value),
    pitchRatio:harmonic.r,
    shiftHz:harmonic.n*harmonic.r*harmonic.F/harmonic.m,
    carrierHz:harmonic.c,zeroMode:0,
    zeroReflectGain:scalar("zero-reflect",()=>Number($("#zero-reflect").value)/100),
    zeroReflectDecay:scalar("zero-decay",()=>Number($("#zero-decay").value)/100),
    axisShift:scalar("axis-shift",()=>Number($("#axis-shift").value)),
    axisReference:harmonic.r*harmonic.F,
    axisPivot:scalar("axis-pivot",()=>pivotFromScale($("#axis-pivot").value)),
    axisSlope:scalar("axis-slope",()=>Number($("#axis-slope").value)),
    sampleRate:runtimeSampleRate,
    wet:scalar("wet",()=>Number($("#wet").value)),
    ringEnabled:$("#ring-enabled").checked,
    rationalEnabled:$("#rational-enabled").checked,
    crusherBits:$("#crusher-enabled").checked?scalar("crusher-bits",()=>Number($("#crusher-bits").value)):0,
    crusherRateHz,
    crusherHold:holdFromFrequency(crusherRateHz,runtimeSampleRate),
    aMinHz:scalar("a-min",()=>hzFromScale($("#a-min").value)),
    aReverb:scalar("a-reverb",()=>Number($("#a-reverb").value)/100),
    aBandBins:Number($("#a-band").value),
    aQuality:Number($("#a-quality").value)
  };
  // The source-time Rust renderer reads the original sample clock directly;
  // its pitch ratio is independent of signed transport speed.
  if(lab.mode==="live"&&primaryModelCapability("live",lab.speed).supported){
    const ratio=2**(lab.semitones/12);
    Object.assign(value,{engine:3,rationalEnabled:true,pitchRatio:ratio,shiftHz:0,
      ...fullBandPartialOptions(runtimeSampleRate),
      curvature:1,invert:0,mode:"blend",outside:"pass",axisShift:0,axisReference:350,
      axisPivot:350,axisSlope:1,ringEnabled:false,wet:1});
    return value;
  }
  // Evaluate the effective curve that is drawn, not just the raw invert
  // mapping. Signed 0-Hz Reflect can reverse the displayed slope even when
  // Invert=0; the auto engine must agree with that change.
  if($("#engine-auto").checked && state.mathCore){
    // Ring sidebands are additional effects, not the base warp direction.
    // The green underlying transformed curve is the automatic A/B criterion.
    const coreCurve={...value,ringEnabled:false,
      allReflectionGain:allReflectionFor(value)};
    const {warp,translate}=mathCallbacksFor(coreCurve);
    value.engine=engineForInbandCurve(coreCurve,f=>
      mapAtFrequency(f,coreCurve,warp,translate).outputs[0]);
  }
  return value;
}
function labels(id=""){
  bounds(id);
  const p=settings();
  showNumber("curvature-value",p.curvature);
  showNumber("axis-pivot-value",p.axisPivot);
  showNumber("axis-slope-value",p.axisSlope);
  showNumber("invert-value",100*p.invert);
  showNumber("zero-reflect-value",100*p.zeroReflectGain);
  showNumber("zero-decay-value",100*p.zeroReflectDecay);
  dualControls.reflection?.sync();
  dualControls.shape?.sync();
  $("#zero-reflect-status").textContent="合成 "+displayNumber(100*p.zeroReflectGain)+
    "% / 反射 "+displayNumber(100*p.zeroReflectDecay)+"%";
  // Trusted finite scalars only; mathematical notation is native MathML.
  $("#zero-reflect-formula").innerHTML='<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow>'+
    '<mi>A</mi><mo>=</mo><mn>'+displayNumber(p.zeroReflectGain)+'</mn>'+
    '<msup><mrow><mo>(</mo><mn>1</mn><mo>−</mo><mn>'+displayNumber(p.zeroReflectDecay)+'</mn><mo>)</mo></mrow>'+
    '<mfrac><mi>d</mi><mrow><mn>'+displayNumber(p.axisReference)+'</mn><mi>Hz</mi></mrow></mfrac></msup>'+
    '</mrow></math> 折返し点からの距離 d に適用（単なる負の傾きは対象外）。';
  showNumber("wet-value",100*p.wet);
  refreshAxisShiftView(p);
  showNumber("a-min-value",p.aMinHz);
  showNumber("a-band-value",p.aBandBins);
  showNumber("a-quality-value",p.aQuality);
  const profile=[{count:6,floor:.09},{count:10,floor:.045},{count:18,floor:.025}][p.qualityIndex];
  const budget=profile.count+Math.floor(profile.count*3*p.aQuality/100);
  const floor=(profile.floor*(1-.9*p.aQuality/100)*100).toFixed(2);
  $("#a-quality-info").textContent="品質 "+p.aQuality+"/100 · 最大ピーク "+budget+"本/窓（基準 "+profile.count+"本）・候補閾値 "+floor+"%（窓内最大値比）。算術演算量の上限は基準の約 "+(budget/profile.count).toFixed(1)+"倍。実CPU時間は再生中のステータスへ表示。残差補完 "+p.aQuality+"%（実験）を適用。フォルマント・過渡の完全復元は未検証です。";
  showNumber("a-reverb-value",100*p.aReverb);
  showNumber("crusher-bits-value",p.crusherBits||Number($("#crusher-bits").value));
  $("#crusher-hold-value").max=String(p.sampleRate);
  showNumber("crusher-hold-value",p.crusherRateHz);
  $("#crusher-rate-explainer").textContent=p.crusherHold===0?
    "指定 0 Hz → 標本更新停止（最初の量子化値を保持・ゼロHz/DC）":
    "指定 "+displayNumber(p.crusherRateHz)+" Hz → 実効 "+displayNumber(p.sampleRate/p.crusherHold)+" Hz（"+p.crusherHold+"サンプル保持）"+(p.crusherBits?" · "+p.crusherBits+" bit 量子化":" · 加工OFF");
  const fxActive=p.crusherBits>0||p.ringEnabled;
  $("#fx-wave-preview").hidden=!fxActive;
  if(fxActive){
    $("#fx-wave-caption").textContent=p.ringEnabled&&p.crusherBits>0?
      "リング変調 → ビットクラッシャー（合成単音モデル）":
      p.ringEnabled?"リング変調：入力×搬送波（合成単音モデル）":
      "ビットクラッシャー：標本保持・量子化（合成単音モデル）";
    drawCrusherPreview($("#crusher-preview"),{
      bits:p.crusherBits,hold:p.crusherHold,sampleRate:p.sampleRate,
      ringEnabled:p.ringEnabled,carrierHz:resolvedCarrierHz(foldPoint)
    });
  }
  const u=p.axisShift,ref=p.axisReference;
  $("#axis-mode-hint").textContent=p.invert>0?"反転も適用中":"";
  const modeCode=p.mode==="blend"?1:p.mode==="fold-l"?2:p.mode==="reciprocal"?3:0;
  const hz=state.mathCore?.warp_invert_reference_frequency?.(p.low,p.high,p.curvature,p.invert,modeCode);
  $("#invert-reference-hz").textContent=p.mode==="blend"?"反転 "+displayNumber(p.invert*100)+"%":
    (p.mode==="reciprocal"?"反転固定点 ":p.mode==="fold-l"?"L折返し ":"H折返し ")+
    (Number.isFinite(hz)?displayNumber(hz)+" Hz":"—");
  const pText=displayNumber(p.curvature);
  $("#curvature-log-formula").innerHTML='<math xmlns="http://www.w3.org/1998/Math/MathML">'+
    '<mrow><mi>p</mi><mo>=</mo><mn>'+pText+'</mn><mo>;</mo>'+
    '<msub><mi>S</mi><mn>0</mn></msub><mo>(</mo><mi>f</mi><mo>)</mo><mo>=</mo>'+
    '<mi>ln</mi><mo>(</mo><mfrac><mi>f</mi><mi>L</mi></mfrac><mo>)</mo>'+
    '</mrow></math>'+
    '<math><mrow><msub><mi>S</mi><mi>p</mi></msub><mo>(</mo><mi>f</mi><mo>)</mo>'+
    '<mo>=</mo><mfrac><mrow><msup><mrow><mo>(</mo><mfrac><mi>f</mi><mi>L</mi></mfrac><mo>)</mo></mrow><mi>p</mi></msup><mo>−</mo><mn>1</mn></mrow><mi>p</mi></mfrac></mrow></math>';
  $("#axis-explainer").textContent=p.curvature===0?
    "移動倍率 ×"+displayNumber(Math.exp(u)):p.curvature===1?
    "移動 "+displayNumber(u*ref)+" Hz":"移動 "+displayNumber(u)+"（中間尺度）";
}

function foldPoint(){
  const core=state.mathCore;
  if(!core)return NaN;
  const p=settings();
  if(p.mode!=="fold-l"&&p.mode!=="fold-h")return NaN;
  return core.warp_fold_frequency(p.low,p.high,p.curvature,p.invert,
    p.mode==="fold-l"?2:0);
}
function axisMarker(f){
  const core=state.mathCore;
  if(!core||!(f>0))return NaN;
  const p=settings();
  const {warp,translate}=mathCallbacks();
  const result=mapAtFrequency(f,p,warp,translate);
  return result.raw??NaN;
}
function mathCallbacksFor(p){
  const core=state.mathCore,reference=p.axisReference;
  return {
    warp:(f,l,h,curvature,invert,mode)=>
      core.warp_map_frequency(f,l,h,curvature,invert,mode==="blend"?1:mode==="fold-l"?2:mode==="reciprocal"?3:0),
    translate:(f,pivot,curvature,shift,slope,anchor)=>
      core.warp_translate_frequency_anchored(f,anchor,pivot,slope,reference,curvature,shift)
  };
}
function allReflectionFor(p){
  const core=state.mathCore;
  const mode=p.mode==="blend"?1:p.mode==="fold-l"?2:p.mode==="reciprocal"?3:0;
  return (f,signed,anchor)=>{
    const args=[f,signed,p.low,p.high,p.curvature,p.invert,mode,
      p.rationalEnabled?1:0,p.pitchRatio,p.shiftHz,anchor,
      p.axisPivot,p.axisSlope,p.axisReference,p.axisShift];
    return {
      distance:core.warp_all_reflection_distance(...args),
      gain:core.warp_all_reflection_gain(...args,p.zeroReflectGain,p.zeroReflectDecay)
    };
  };
}
function mathCallbacks(){return mathCallbacksFor(settings());}
function updateListeningGuide(){
  if(!state.mathCore)return;
  const p=settings(),{warp,translate}=mathCallbacks();
  const pivot=Math.max(20,p.axisPivot);
  const input=500,point=mapAtFrequency(input,p,warp,translate);
  const output=point.outputs[0];
  const diff=Number.isFinite(output)?12*Math.log2(output/input):NaN;
  const hz=n=>Number.isFinite(n)?displayNumber(n)+"Hz":"—";
  const effect=Number.isFinite(diff)?(diff>=0?"+":"")+displayNumber(diff)+"半音":"範囲外";
  $("#listening-guide").textContent=point.outputs.length?
    "500Hz → "+hz(output)+"  ·  "+effect:"500Hz → "+point.reason;
  const warpPivot=warp(pivot,p.low,p.high,p.curvature,p.invert,p.mode);
  const details=[250,500,1000].map(f=>{
    const x=mapAtFrequency(f,p,warp,translate);
    return f+"Hz → "+(x.outputs.length?x.outputs.map(hz).join(" / "):x.reason);
  });
  // Mathematical descriptions and actual variables are rendered in
  // the separate semantic grid, not poured into a status paragraph.
}

function drawCurve(){
  const canvas=$("#curve");
  if(!state.mathCore){
    const width=Math.max(160,Math.round(canvas.getBoundingClientRect().width||260));
    canvas.width=width;canvas.height=width;return;
  }
  const p=settings();
  const shown={...p,carrierHz:resolvedCarrierHz(foldPoint),
    allReflectionGain:allReflectionFor(p)};
  const {warp,translate}=mathCallbacks();
  const alpha=Number($("#graph-log").value)/100;
  drawFrequencyGraph(canvas,shown,warp,translate,graphMax,alpha);
  let hasReflect=false;
  for(let i=0;i<=24;i++){
    const f=p.low+(p.high-p.low)*i/24;
    if(mapAtFrequency(f,shown,warp,translate).reflected){hasReflect=true;break;}
  }
  $("#reflection-activity").textContent=hasReflect?
    "反射区間あり · 2つのつまみは音声・グラフに即時反映":
    "現在は反射区間なし。反転や移動で反射が発生すると有効になります。";
  $("#graph-log-formula").innerHTML='<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow>'+
    '<mi>α</mi><mo>=</mo><mn>'+displayNumber(alpha)+'</mn>'+
    '<mo>;</mo><mi>x</mi><mo>(</mo><mi>f</mi><mo>)</mo><mo>=</mo>'+
    '<mo>(</mo><mn>1</mn><mo>−</mo><mi>α</mi><mo>)</mo>'+
    '<mfrac><mi>f</mi><mi>M</mi></mfrac><mo>+</mo><mi>α</mi>'+
    '<msub><mi>g</mi><mtext>log</mtext></msub><mo>(</mo><mi>f</mi><mo>)</mo>'+
    '</mrow></math> M＝表示上限。低域拡大では 0.001Hz 起点の対数尺度。';
  const isCrushed=p.crusherBits>0&&(p.crusherHold>1||p.crusherHold===0);
  $("#crusher-alias-legend").hidden=!isCrushed;
  $("#crusher-alias-note").hidden=p.crusherBits===0;
  if(p.crusherBits>0)$("#crusher-alias-note").textContent=p.crusherHold===0?
    "更新 0 Hz：開始値を保持。出力はDCのみで元周波数の周期音は消えます。":
    (p.crusherHold===1?"間引き無し。振幅量子化による追加倍音は入力音の振幅・位相に依存します。":
    "実効更新 "+displayNumber(p.sampleRate/p.crusherHold)+" Hz。y="+displayNumber(p.sampleRate/p.crusherHold/2)+" Hzは実効ナイキスト折返し境界。実線＝単一正弦波の標本保持から生じる理論スペクトル像、透明度＝理想応答ゲイン（振幅量子化でさらに変化）。");
  updateListeningGuide();
  $("#graph-title").textContent=graphMax===20?"0.001〜20Hz":graphMax===2000?"〜2kHz":"〜20kHz";
}
async function ensureSharedCore(){
  if(!state.wasmPromise){
    state.wasmPromise=(async()=>{
      const response=await fetch("./dsp_core.wasm");
      if(!response.ok)throw Error("Rust/WASM "+response.status);
      const bytes=await response.arrayBuffer();
      const instance=new WebAssembly.Instance(new WebAssembly.Module(bytes),{});
      const core=instance.exports;
      if(typeof core.warp_fold_frequency!=="function"||
        typeof core.warp_map_frequency!=="function"||
        typeof core.warp_translate_frequency_anchored!=="function"||
        typeof core.warp_invert_reference_frequency!=="function"||
        typeof core.warp_zero_reflection_amplitude!=="function"||
        typeof core.warp_all_reflection_distance!=="function"||
        typeof core.warp_all_reflection_gain!=="function")throw Error("共通数式APIがありません");
      state.module=bytes;state.mathCore=core;
      labels(); // populate visible Rust/WASM fold/fixed-point Hz after async core boot
      drawCurve();renderHarmonicPanel(foldPoint,axisMarker,settings);
      if($("#engine-auto").checked){updateEngineInfo();updateParams("engine-auto");}
      return bytes;
    })().catch(error=>{
      state.wasmPromise=null;
      message("共通DSPの読み込みに失敗: "+error.message,"error");
      throw error;
    });
  }
  return state.wasmPromise;
}
function updateEngineInfo(){
  const s=settings(),q=QUALITY[$("#quality").value],rate=state.ctx?.sampleRate||48000;
  const latency=1000*(q.fftSize-1)/rate;
  const names=["A · 部分音再合成","B · STFT変換","C · Ring Mod","LIVE · Rust 音程/速度"];
  const explain=[
    "部分音追跡と発振器による実験的な再合成方式です。残差や過渡音は完全に復元されません。",
    "FFTビン再配置による実験的な再合成方式です。位相・離散格子誤差に注意してください。"
  ];
  explain.push("Ring Mod実験方式。","Rustの部分音追跡で速度による音高変化を相殺する実験的リアルタイム方式。");
  const automatic=$("#engine-auto").checked;
  $("#engine").disabled=automatic;
  $("#engine").hidden=automatic;
  $("#engine-manual-label").hidden=automatic;
  $("#engine-auto-result").hidden=!automatic;
  $("#engine-auto-result").textContent="自動選択："+names[s.engine];
  $("#engine-a-settings").hidden=s.engine!==0;
  $("#engine-description").textContent=explain[s.engine]+
    (s.ringEnabled?" / Ring Mod ON":"")+(s.rationalEnabled?" / #24倍音配置 ON":"");
  $("#engine-summary").textContent=names[s.engine]+($("#engine-auto").checked?"（反転連動）":"");
  $("#engine-stats").textContent=
    "方式: "+names[s.engine]+" ｜FFT窓 "+q.fftSize+
    " ｜内部hop "+Math.round(q.fftSize/s.hopDiv)+
    " ｜理論DSP遅延 "+latency.toFixed(1)+"ms（"+Math.round(rate)+"Hz）"+
    " ｜AudioWorklet量子 128 samples（固定）";
}

function syncWaveformAppearance(){
  const palette=getWaveformAppearance(),style=document.documentElement.style;
  style.setProperty("--atf-wave-background",palette.background);
  style.setProperty("--atf-overview-background",palette.overviewBackground);
  style.setProperty("--atf-wave-label",palette.label);
}
syncWaveformAppearance();
window.addEventListener("atf:waveform-appearance",()=>{
  syncWaveformAppearance();drawAudio();detailWaveEditor?.refresh(true);
});
function drawAudio(){
  if(document.hidden)return;
  drawOverviewPeaks($("#wave"),state.overviewPeaks,{source:state.source,
    distinguishUnavailable:true,
    channelView:detailWaveEditor?.getChannelView()??"aggregate"});
}
async function sampleSourceOverview(source){
  return buildWaveformOverview(source,{
    isSourceCurrent:()=>state.source===source&&!document.hidden,
    onStart:peaks=>{state.overviewPeaks=peaks;},
    onBins:(start,end,bin)=>{drawAudio();detailWaveEditor?.refreshOverview(start,end,bin);},
    onComplete:()=>{drawAudio();detailWaveEditor?.refreshOverview();}
  });
}
let activeWavePointer=null;
function playPosition(){
  // During a native gesture the latest finger/mouse position is the UI source
  // of truth; callback progress/command ACK can lag behind the dragged point.
  if(activeWavePointer!==null||detailWaveScrubbing)return state.seek;
  if(!state.player||!state.ctx||!duration())return state.seek;
  if(state.player.labStream)return state.player.stream.sourcePositionAt();
  if(state.player.rawPCM){
    // The command-acknowledged paused source position is canonical. A stale
    // asynchronous progress event must not drag the fixed playhead backward.
    if(state.player.paused)return state.seek;
    const progress=state.player.pcmBridge.latest;
    // Worklet render receipts can arrive before its next 8-quantum progress
    // event. Never repaint the head at an OLD progress frame after a precise
    // seek has already been applied by the audio processor.
    const applied=state.player.lastAppliedFrame;
    const samples=applied&&(!progress||!Number.isSafeInteger(progress.revision)||
      progress.revision<applied.revision)?
      applied.frame:progress?.sourceFrame;
    return Number.isFinite(samples)?samples/state.decoded.sampleRate:state.player.offset;
  }
  return (state.player.offset+Math.max(0,state.ctx.currentTime-state.player.at)*(state.player.sourceTimeRate||1))%duration();
}
// Only paint-time consumers use extrapolation. playPosition() remains the
// authoritative received source frame for model changes, seeks, A/B and
// transport control: a prediction must NEVER become a seek command.
function displayPlayPosition(){
  const p=state.player;
  if(activeWavePointer!==null||detailWaveScrubbing||
     !p?.rawPCM||p.paused||!state.ctx||!state.decoded||!hasAudioSource())
    return playPosition();
  const progress=p.pcmBridge?.latest;
  const applied=p.lastAppliedFrame;
  if(applied&&(!progress||!Number.isSafeInteger(progress.revision)||
     progress.revision<applied.revision))return playPosition();
  const sample=displaySourceFrameFromProgress(progress,{
    audioTime:state.ctx.currentTime,
    sourceRate:state.decoded.sampleRate,
    sourceFrames:sourceFrames()
  });
  return Number.isFinite(sample)?sample/state.decoded.sampleRate:playPosition();
}
function paintPlayhead(force=false){
  if(document.hidden)return;
  // Read the display clock once. Intent/receipt/transport remain owned by
  // playPosition, displayPlayPosition and the existing seek queues.
  const seconds=displayPlayPosition(),length=duration();
  const clock=$("#elapsed");
  const time=fmtTime(seconds);
  if(clock.textContent!==time){
    clock.textContent=time;
    clock.setAttribute("aria-label","再生位置："+time);
  }
  if(clock.disabled!==!hasAudioSource())clock.disabled=!hasAudioSource();
  $("#position-options").disabled=clock.disabled;
  const overview=$("#wave"),n=sourceFrames();
  for(const [name,value] of [["aria-valuemax",String(Math.max(0,n-1))],
    ["aria-valuenow",String(clamp(Math.round(seconds*(state.decoded?.sampleRate||48000)),0,Math.max(0,n-1)))],
    ["aria-valuetext",time]])if(overview.getAttribute(name)!==value)overview.setAttribute(name,value);
  const durationLabel=$("#duration"),durationText=fmtTime(length);
  if(durationLabel.textContent!==durationText)durationLabel.textContent=durationText;
  $("#playhead").style.left=(length?clamp(seconds/length,0,1)*100:0)+"%";
  detailWaveEditor?.refresh(force,seconds);
}
function refreshPlayhead(force=false){
  // Only advancing transport needs a periodic display clock. A paused or
  // stopped source is updated by existing interaction and data-arrival paths.
  const advancing=!document.hidden&&Boolean(state.player&&!state.player.paused);
  if(!advancing&&state.raf){
    cancelAnimationFrame(state.raf);state.raf=0;
  }
  if(document.hidden||state.raf)return;
  if(advancing)state.raf=requestAnimationFrame(()=>{
    state.raf=0;refreshPlayhead();
  });
  paintPlayhead(force);
}
function waveFrameFromPointer(e){
  if(!hasAudioSource())return 0;
  const rect=$("#wave").getBoundingClientRect();
  const fraction=clamp((e.clientX-rect.left)/rect.width,0,.999999);
  return Math.min(sourceFrames()-1,
    Math.max(0,Math.round(fraction*sourceFrames())));
}
function playheadFromPointer(e,startIfStopped=true,scrub=false){
  if(!hasAudioSource())return;
  const rect=$("#wave").getBoundingClientRect();
  const frac=clamp((e.clientX-rect.left)/rect.width,0,.999999);
  state.seek=frac*duration();
  if(state.player){
    // Detailed and overview gestures own a single atomic scratch cursor+
    // speed transaction. Do not send an extra reset-heavy seek-window.
    if((!scrub||!state.player.rawPCM||!state.player.granular||
        state.player.paused)&&!state.player.initializing)seek(state.seek);
  }else if(startIfStopped){
    const launchAt=state.seek;
    void play(preferredWaveMode(),launchAt)
      .catch(err=>message("再生失敗: "+err.message,"error"));
  }
  refreshStatusSeek();
}
function refreshStatusSeek(){
  paintPlayhead(true);
}
// The WHOLE-TRACK overview and detailed fixed-playhead editor must share the
// same atomic scratch behavior; before #66 this overview still called seek()
// on every pointermove and erased granular overlap even after detail was fixed.
let overviewGesture=null;
const waveSurface=$("#wave");
waveSurface.addEventListener("pointerdown",e=>{
  if(!hasAudioSource()||(e.pointerType==="mouse"&&e.button!==0))return;
  if(activeWavePointer!==null)return;
  if((GRANULAR_EXPERIMENT||mainTab()==="player"&&isPCMModel(lab.mode))&&e.isTrusted&&
     (!state.player||(state.player.rawPCM&&state.player.granular))){
    cancelTemporaryScrub(false);
    activeWavePointer=e.pointerId;
    const frame=waveFrameFromPointer(e),now=performance.now();
    overviewGesture={frame,lastFrame:frame,lastTime:now,lastMovedAt:-Infinity,
      startX:e.clientX,dragStarted:false,velocity:0,idleTimer:null};
    // For a tap while stopped, select the frame but never launch sound.
    // Existing playback may be held at 0x for hands-on scratching.
    if(state.player)waveformScrubMotion(0,"hold",frame);
    try{waveSurface.setPointerCapture(e.pointerId);}catch{}
    playheadFromPointer(e,false,true);
  }else{
    // Other model modes still seek on tap, but a tap alone must never
    // start either the Rust/Worker or original PCM playback path.
    playheadFromPointer(e,false);
  }
});
if(PLAYER_GRANULAR_AVAILABLE){
  waveSurface.style.touchAction="none";
  $("#wave-hint").textContent="波形を押したまま動かしてスクラブ";
  waveSurface.addEventListener("pointermove",e=>{
    if(activeWavePointer!==e.pointerId||!overviewGesture)return;
    const g=overviewGesture,now=performance.now(),frame=waveFrameFromPointer(e);
    // A touch tap and sub-3px jitter are not intent to start playback.
    // True dragging still previews signed source motion.
    if(!g.dragStarted){
      if(Math.abs(e.clientX-g.startX)<=3)return;
      g.dragStarted=true;
      if(!state.player){
        state.seek=frame/state.decoded.sampleRate;
        void play(preferredWaveMode(),state.seek)
          .catch(err=>message("スクラブ試聴を開始できません: "+err.message,"error"));
      }
    }
    const speed=scrubSpeed(g.lastFrame,frame,now-g.lastTime,
      state.decoded.sampleRate);
    g.velocity=speed;g.lastMovedAt=now;g.lastTime=now;g.lastFrame=frame;
    clearTimeout(g.idleTimer);
    g.idleTimer=setTimeout(()=>{
      if(activeWavePointer===e.pointerId&&overviewGesture===g){
        g.velocity=0;
        waveformScrubMotion(0,"hold",g.lastFrame);
      }
    },90);
    waveformScrubMotion(speed,"move",frame);
    playheadFromPointer(e,false,true);
    e.preventDefault();
  });
  const finishWave=e=>{
    if(activeWavePointer!==e.pointerId)return;
    const g=overviewGesture;
    if(g){
      clearTimeout(g.idleTimer);
      if(e.type==="pointerup"){
        playheadFromPointer(e,false,true);
        if(g.dragStarted)
          waveformScrubMotion(releaseScrubSpeed(g.velocity,
            performance.now()-g.lastMovedAt),"release");
        else cancelTemporaryScrub(true,waveFrameFromPointer(e));
        // A tap has no throw velocity. It must not leave 480ms of
        // artificial inertia or an audible hold pending after pointerup.
      }else waveformScrubMotion(0,"cancel");
    }
    overviewGesture=null;activeWavePointer=null;
    try{
      if(waveSurface.hasPointerCapture(e.pointerId))
        waveSurface.releasePointerCapture(e.pointerId);
    }catch{}
  };
  for(const type of ["pointerup","pointercancel","lostpointercapture"])
    waveSurface.addEventListener(type,finishWave);
}
// Dedicated detail viewport: zoomed waveform moves under a fixed central
// playhead; original #wave remains a full-track overview and legacy test API.
detailWaveEditor=createPlayerWaveEditor({
  canvas:$("#wave-detail"),wrap:document.querySelector(".wave-detail-wrap"),
  overviewSelection:$("#wave-overview-selection"),overviewViewport:$("#wave-overview-viewport"),
  channelToggle:$("#wave-channel-toggle"),onChannelViewChange:drawAudio,
  markerA:$("#wave-a-marker"),markerB:$("#wave-b-marker"),
  zoomIn:$("#wave-zoom-in"),zoomOut:$("#wave-zoom-out"),
  zoomLabel:$("#wave-zoom-label"),
  rulerTicks:[...document.querySelectorAll(".wave-detail-ruler [data-ruler-tick]")],
  continuousRefresh:()=>Boolean(state.raf),
  isDisplayActive:()=>!document.hidden,
  getPosition:()=>displayPlayPosition(),
  getMarkers:()=>loopMarkers,
  onScrubMotion:waveformScrubMotion,
  onScrubState:active=>{
    // Running Worklet source time can be ahead of the last commanded seek.
    // Capture it BEFORE selecting gesture-owned state.seek, or the central
    // playhead would jump backward at the start of every drag/tap/pinch.
    if(active&&!detailWaveScrubbing)state.seek=playPosition();
    detailWaveScrubbing=active;
  },
  onStart:seconds=>{
    if(!hasAudioSource()||state.player)return;
    // A pressed gesture begins audible preview only after actual movement.
    // Start at its moved sample, not the stale pre-touch cursor.
    void play(preferredWaveMode(),Number.isFinite(seconds)?seconds:state.seek)
      .catch(error=>message("スクラブ再生失敗: "+error.message,"error"));
  },
  onPosition:(seconds,{scrub=false}={})=>{
    if(!hasAudioSource())return;
    state.seek=clamp(seconds,0,Math.max(0,duration()-1/state.decoded.sampleRate));
    // Scratch already sends cursor+velocity atomically to the Worklet.
    // The old extra seek-window here reset grains on every pointermove.
    if(state.player&&!state.player.initializing&&
       (!scrub||!state.player.rawPCM||!state.player.granular||
        state.player.paused))seek(state.seek);
    else refreshStatusSeek();
  },
  onAB:(edge,frame)=>{
    if(!edge)return {...ab};
    editAB(edge,String(frame));
  }
});
$("#wave").addEventListener("keydown",e=>{
  if(!hasAudioSource()||e.ctrlKey||e.metaKey||e.altKey)return;
  if(e.key==="Enter"||e.key===" "){
    e.preventDefault();$("#position-options").click();return;
  }
  const rate=state.decoded.sampleRate,frame=keyboardSourceFrame(e.key,currentSourceFrame(),sourceFrames(),2*rate);
  if(frame===null)return;
  e.preventDefault();seekPrecisionFrame(frame,rate);
});
$("#wave-detail").addEventListener("keydown",e=>{
  if(!hasAudioSource()||e.ctrlKey||e.metaKey||e.altKey)return;
  if(e.key==="Enter"||e.key===" "){e.preventDefault();$("#position-options").click();}
});
async function context(){
  try{if(navigator.audioSession)navigator.audioSession.type="playback";}catch{}
  if(!state.ctx)state.ctx=new AudioContext();
  await state.ctx.resume();return state.ctx;
}
async function prepareCore(){
  indicator("AudioContextを初期化中…");
  const ctx=await context();
  indicator("AudioContext稼働中 · AudioWorkletの登録中…");
  if(!state.workletLoaded){
    await ctx.audioWorklet.addModule("./realtime.worklet.js");
    state.workletLoaded=true;
  }
  indicator("AudioWorklet登録済み · Rust/WASMの準備中…");
  if(!state.module)await ensureSharedCore();
  indicator("Rust/WASM準備完了 · DSP起動中…");
  return {ctx,module:state.module};
}
function makeBuffer(useLab=false){
  const ctx=state.ctx;
  const channels=useLab&&labReady()?lab.processed.channels:state.dry;
  if(!channels)throw Error("この音源は段階読込中です。共有Playerから再生してください。");
  const audio=ctx.createBuffer(channels.length,channels[0].length,state.decoded.sampleRate);
  channels.forEach((ch,i)=>audio.copyToChannel(ch,i));
  return audio;
}
function tuneWet(){
  const p=state.player;
  // A direct original-audio transport must never derive its level from DSP.
  if(!p||p.directDry)return;
  const now=state.ctx.currentTime,wet=p.mode==="wet"?settings().wet:0;
  p.wet.gain.setTargetAtTime(wet,now,.012);
  p.dry.gain.setTargetAtTime(1-wet,now,.012);
}
function playerMessage(node,p){
  return ({data})=>{
    if(state.player!==p)return;
    if(data.type==="error"){
      if(p.feedback.fail(data.revision,data.message)){
        indicator("DSP設定反映失敗"+(data.revision!==undefined?" · "+data.revision:""));
        message("共通DSP: "+data.message,"error");
      }
      if(data.fatal&&!p.fatalDryRecovery){
        // The Worklet discarded an untrustworthy partially-mutated stream.
        // Always preserve the loaded original when no DSP recovery is safe.
        p.fatalDryRecovery=true;
        const where=playPosition();
        void (async()=>{
          if(state.player!==p)return;
          await stop();
          if(state.player)return;
          await play("dry",where);
          if(state.player?.directDry){
            indicator("変換復旧失敗 · 原音再生中");
            message("変換の復旧に失敗したため、原音再生へ退避しました。"+data.message,"error");
          }
        })();
      }
    }
    if(data.type==="parameters-applied"){
      if(p.feedback.ack(data.revision)){
        p.appliedRevision=data.revision;
        // Keep nonvisual ACK evidence for host regression tests; the text is
        // stable after the first successful update, never toggled to
        // "updating..." for each slider tick.
        $("#rt-indicator").dataset.appliedRevision=String(data.revision);
        indicator("稼働中 · Rust/WASM 128 samples/block · 操作反映済み");
      }
    }
    if(data.type==="stats"){
      state.lastStats=data;
      const wet=Number(data.outputRms)||0,dry=Number(data.inputRms)||0;
      $("#signal-diagnostic").textContent=dry>.002&&wet<dry*.01?
        "⚠ 変換音が小さい":wet>0.003?"変換音：出力中":"再生中";
      $("#signal-diagnostic").title="DSP処理の直近 "+Number(data.windowSeconds||0).toFixed(2)+" 秒｜入力 "+dry.toFixed(3)+" / 変換 "+wet.toFixed(3)+" RMS";
      $("#signal-diagnostic").dataset.silent=dry>.002&&wet<dry*.01?"yes":"no";
      const latency=1000*data.latencyFrames/state.ctx.sampleRate;
      // Periodic telemetry is passive: it must not overwrite pending,
      // rejected or failed audio-parameter feedback (A14).
      $("#rt-telemetry").textContent="DSP遅延 "+latency.toFixed(1)+" ms · 約 "+
        data.averageBlockMs.toFixed(2)+" ms/block / 予算超過 "+data.overBudgetBlocks;
    }
  };
}
function startSource(p,offset){
  if(p.source){try{p.source.stop();}catch{}p.source.disconnect();}
  if(p.worklet)p.worklet.port.postMessage({type:"reset"});
  const src=state.ctx.createBufferSource();
  src.buffer=p.buffer;src.loop=true;src.connect(p.worklet||p.dry);
  // UI requests may be newer than the applied Rust/processed stream.
  const appliedRate=(p.labRealtime||p.labProcessed)?
    (p.appliedSpeed??lab.speed):1;
  p.sourceTimeRate=appliedRate;
  src.playbackRate.value=p.labRealtime?appliedRate:1;
  const inputOffset=p.labProcessed?offset/appliedRate:offset;
  const when=state.ctx.currentTime+.025;
  src.start(when,clamp(inputOffset,0,Math.max(0,p.buffer.duration-.001)));
  p.source=src;p.offset=offset;p.at=when;state.seek=offset;
}
function schedulePCMSeek(p,frame){
  // One atomic bounded window transfer may be in flight; subsequent drag
  // positions replace one pending destination instead of accumulating copies.
  p.queuedSeekFrame=frame;
  if(p.seekInFlight)return;
  p.seekInFlight=true;
  void (async()=>{
    while(state.player===p&&p.queuedSeekFrame!==null){
      const target=p.queuedSeekFrame;
      p.queuedSeekFrame=null;
      await p.pcmBridge.seek(target);
    }
  })().catch(error=>{
    p.queuedSeekFrame=null;
    if(state.player===p)
      message("PCM実験シーク未反映: "+error.message,"error");
  }).finally(()=>{
    p.seekInFlight=false;
    if(state.player===p&&p.queuedSeekFrame!==null)
      schedulePCMSeek(p,p.queuedSeekFrame);
  });
}
function seek(seconds){
  const p=state.player;
  // Legacy source/buffer playback keeps its historical millisecond guard.
  // PCM sample transport instead accepts the FINAL decoded source frame,
  // including [N-48..N-1] for 48kHz, without silent 1ms shortening.
  const rightEdge=(!p||p.rawPCM||p.labStream)&&state.decoded?
    duration()-1/state.decoded.sampleRate:duration()-.001;
  const where=clamp(seconds,0,Math.max(0,rightEdge));
  state.seek=where;mediaStatus(Boolean(p&&!p.paused));
  if(!p)return;
  if(p.labStream){
    p.offset=where;
    scheduleModelSeek(p,Math.min(sourceFrames()-1,
      Math.max(0,Math.round(where*state.decoded.sampleRate))));
    return;
  }
  if(p.rawPCM){
    p.offset=where;
    schedulePCMSeek(p,Math.min(sourceFrames()-1,
      Math.max(0,Math.round(where*state.decoded.sampleRate))));
    return;
  }
  // Short host mute covers state reset and rebuffering at the new position.
  const now=state.ctx.currentTime;
  p.master.gain.cancelScheduledValues(now);
  p.master.gain.setTargetAtTime(0,now,.008);
  startSource(p,where);
  p.master.gain.setTargetAtTime(1,now+.040,.02);
  message("波形位置 "+fmtTime(where)+" から再生します。","info");
}
function scheduleModelSeek(player,frame){
  player.queuedSeekFrame=frame;
  if(player.seekInFlight)return;
  player.seekInFlight=true;
  void (async()=>{
    while(state.player===player&&player.queuedSeekFrame!==null){
      const target=player.queuedSeekFrame;
      player.queuedSeekFrame=null;
      await player.stream.seek(target);
    }
  })().catch(error=>{
    player.queuedSeekFrame=null;
    if(state.player===player)
      message("Workerモデルのシーク後に再バッファできません: "+error.message,"error");
  }).finally(()=>{
    player.seekInFlight=false;
    if(state.player===player&&player.queuedSeekFrame!==null)
      scheduleModelSeek(player,player.queuedSeekFrame);
  });
}
// Reuse the existing persistent PCM Worklet rather than stopping/rebuilding
// the main player on every play/pause. This is user-facing transport, not an
// audio-quality investigation or a new DSP implementation.
async function setMainPlayerPaused(paused){
  const p=state.player;
  if(!p?.rawPCM||p.mode!=="player"||p.initializing||
     p.pauseBusy||Boolean(p.paused)===paused)return;
  if(paused)cancelTemporaryScrub();
  const epoch=state.transportEpoch;
  p.pauseBusy=true;
  controls.main.disabled=true;
  try{
    const receipt=paused?await p.pcmBridge.pause():await p.pcmBridge.play();
    if(state.player!==p||state.transportEpoch!==epoch)return;
    p.paused=paused;
    if(paused&&Number.isFinite(receipt.sourceFrame))
      state.seek=clamp(receipt.sourceFrame/state.decoded.sampleRate,0,duration());
    setMainTransportIcon(paused?"play":"pause",paused?"再生":"一時停止");
    mediaStatus(!paused);
    setPlayerProcessingStatus(paused?"saved":"applied",
      {transport:paused?"paused":"playing"});
    indicator(paused?"一時停止中 · 再生位置と設定を保持":"再生中 · 速度/音程・区間を保持");
    refreshStatusSeek();
  }catch(error){
    if(state.player===p&&state.transportEpoch===epoch)
      message("再生/一時停止の切替失敗: "+error.message,"error");
  }finally{
    p.pauseBusy=false;
    if(state.player===p&&state.transportEpoch===epoch)
      controls.main.disabled=false;
  }
}
function toggleMainPlayer(){
  const p=state.player,mode=isPCMModel(lab.mode)?"player":"wet";
  if(p?.rawPCM&&p.mode==="player"&&mode==="player")
    return setMainPlayerPaused(!Boolean(p.paused));
  // The chunked model stream and the legacy Rust graph have no in-place
  // pause equivalent. Main toolbar explicitly stops rather than pretending
  // to pause/resume one of those DSPs.
  if(p&&p.mode==="wet"&&mode==="wet")return stop();
  return play(mode);
}
function mediaStatus(playing){
  // Display scheduling must also work without the optional Media Session API.
  refreshPlayhead();
  const session=navigator.mediaSession;
  if(!session)return;
  try{
    if(typeof MediaMetadata==="function")session.metadata=new MediaMetadata({title:state.name||"Audio Time–Frequency Lab"});
    session.playbackState=playing?"playing":"paused";
  }catch{}
}
function installMediaControls(){
  const session=navigator.mediaSession;
  if(!session?.setActionHandler)return;
  for(const [name,fn] of [
    ["play",()=>state.player?.rawPCM&&state.player.mode==="player"
      ?setMainPlayerPaused(false):play(state.player?.mode||"wet",state.seek)],
    ["pause",()=>state.player?.rawPCM&&state.player.mode==="player"
      ?setMainPlayerPaused(true):stop()],
    ["stop",()=>stop()],
    ["seekto",event=>seek(event.seekTime||0)]
  ])try{session.setActionHandler(name,fn);}catch{}
}
installMediaControls();
async function mediaBridge(player){
  const element=$("#background-output");
  if(!element||!state.ctx?.createMediaStreamDestination)return;
  let node;
  try{
    node=state.ctx.createMediaStreamDestination();
    player.bridgeRoute=state.ctx.createGain();
    player.bridgeRoute.gain.value=0.0001;
    player.master.connect(player.bridgeRoute);
    player.bridgeRoute.connect(node);
    element.srcObject=node.stream;
    const fallback=()=>{if(state.player===player)switchAudioRoute(player,state.ctx,false);};
    element.onpause=fallback;
    element.onwaiting=fallback;
    element.onstalled=fallback;
    element.onerror=fallback;
    element.onplaying=()=>{
      if(state.player===player)switchAudioRoute(player,state.ctx,true);
    };
    await element.play();
    if(state.player!==player){
      // stop/new play already owns the shared HTMLMediaElement. A delayed
      // old play() completion must not pause or clear the NEW media stream.
      try{player.bridgeRoute?.disconnect();}catch{}
      player.bridgeRoute=null;
      return;
    }
    if(!element.paused)switchAudioRoute(player,state.ctx,true);
    player.mediaBridge=node;
  }catch{
    switchAudioRoute(player,state.ctx,false);
    try{player.bridgeRoute?.disconnect();}catch{}
    player.bridgeRoute=null;
    // The rejected promise may belong to an obsolete player. Only its
    // CURRENT owner may mutate this shared element's media output.
    if(state.player===player){
      try{element.pause();element.srcObject=null;}catch{}
    }
  }
}
async function stop(){
  cancelTemporaryScrub(false);
  // Fence any pending async AudioContext/WASM/Worklet launch. A successful
  // file replacement and explicit stop must never be undone by an old click.
  state.transportEpoch++;
  setMainTransportIcon("play","再生");
  activeWavePointer=null;
  if(state.rebuildTimer){clearTimeout(state.rebuildTimer);state.rebuildTimer=null;}
  const p=state.player;
  if(!p){
    controls.stop.disabled=true;
    controls.main.disabled=!hasAudioSource();
    mediaStatus(false);
    indicator("停止中");
    setPlayerProcessingStatus("saved",{transport:"stopped"});
    return;
  }
  state.seek=playPosition();
  state.player=null;
  if(p.labStream){
    p.stream.stop();mediaStatus(false);controls.stop.disabled=true;refreshAB();
    $("#rt-telemetry").textContent="";indicator("停止中");
    setPlayerProcessingStatus("saved",{transport:"stopped"});
    refreshStatusSeek();return;
  }
  if(p.rawPCM){
    p.pcmBridge.dispose();
    try{p.master.disconnect();p.directRoute.disconnect();p.bridgeRoute?.disconnect();}catch{}
    try{const el=$("#background-output");el.pause();el.srcObject=null;}catch{}
    mediaStatus(false);controls.stop.disabled=true;
    $("#rt-telemetry").textContent="";
    delete $("#rt-telemetry").dataset.pcmTransport;
    indicator("停止中 · PCM実験経路を終了");
    if(p.granular)setPlayerProcessingStatus("saved",{transport:"stopped"});
    refreshStatusSeek();return;
  }
  try{p.source?.stop();}catch{}
  try{p.source?.disconnect();p.worklet?.disconnect();p.wet?.disconnect();
    p.dry.disconnect();p.outputLevel?.node.disconnect();p.master.disconnect();p.directRoute.disconnect();
    p.bridgeRoute?.disconnect();}catch{}
  try{p.worklet?.port.postMessage({type:"dispose"});}catch{}
  try{const el=$("#background-output");el.pause();el.srcObject=null;}catch{}
  mediaStatus(false);
  if(p.worklet)p.worklet.port.onmessage=null;
  controls.stop.disabled=true;
  $("#rt-telemetry").textContent="";
  indicator("停止中 · Rust / WASM AudioWorklet");
  setPlayerProcessingStatus("saved",{transport:"stopped"});
  refreshStatusSeek();
}
async function recoverPlaybackAfterFailure({player,mode,frame,reason,restart}){
  if(!player||player.failureRecoveryStarted)return false;
  player.failureRecoveryStarted=true;
  // A play ACK timeout can occur before playRequested is set. The user's
  // still-current explicit play intent permits the same bounded recovery,
  // but a crash during preparation does not imply playback ever started.
  const startTimedOut=player.startingPlay===true&&
    reason==="AudioWorklet command response timed out: play";
  const wasPlaying=Boolean((player.playRequested||startTimedOut)&&!player.paused);
  const source=state.source;
  if(!wasPlaying){
    const epochBeforeStop=state.transportEpoch;
    await stop();
    if(state.source!==source||state.player||
       state.transportEpoch!==epochBeforeStop+1)return false;
    controls.main.disabled=!hasAudioSource();
    controls.dry.disabled=!hasAudioSource();
    controls.wet.disabled=!hasAudioSource();
    setPlayerProcessingStatus("failed",{transport:"stopped",model:lab.mode});
    setPlayerProcessingDetail("");
    indicator("処理失敗 · 再生停止");
    message("処理に失敗しました。音源は保持されています: "+reason,"error");
    return false;
  }
  const previous=state.processingRecovery;
  const repeated=previous?.source===source&&previous?.mode===mode;
  if(!repeated)state.processingRecovery={source,mode};
  const epochBeforeStop=state.transportEpoch;
  await stop();
  const recoveryEpoch=state.transportEpoch;
  if(state.source!==source||!hasAudioSource()||state.player||
     recoveryEpoch!==epochBeforeStop+1)return false;
  if(repeated){
    setPlayerProcessingStatus("failed",{transport:"stopped",model:lab.mode});
    setPlayerProcessingDetail("");
    controls.main.disabled=!hasAudioSource();
    controls.dry.disabled=!hasAudioSource();
    controls.wet.disabled=!hasAudioSource();
    indicator("処理失敗 · 再生停止");
    message("音声処理が再度失敗したため停止しました。音源と位置は保持されています: "+reason,"error");
    return false;
  }
  state.seek=clamp(frame,0,Math.max(0,duration()-1/state.decoded.sampleRate));
  message("音声処理を復旧しています…","warning");
  try{
    await restart();
    if(state.source!==source||state.transportEpoch!==recoveryEpoch+1)return false;
    const resumed=state.player;
    if(resumed?.playRequested){
      indicator("処理エラーから再生を自動復旧しました");
      message("再生を自動復旧しました。","info");
      setTimeout(()=>{
        if(state.processingRecovery?.source===source&&
           state.processingRecovery.mode===mode&&state.player===resumed)
          state.processingRecovery=null;
      },5000);
      return true;
    }
  }catch{}
  setPlayerProcessingStatus("failed",{transport:"stopped",model:lab.mode});
  setPlayerProcessingDetail("");
  indicator("処理失敗 · 再生停止");
  message("処理を復旧できませんでした。音源と再生位置は保持されています: "+reason,"error");
  return false;
}
function showPCMRoute(mode){
  $("#rt-telemetry").dataset.pcmTransport=({
    live:"rust-engine3-source-time",spectral:"spectral-realtime",pv:"pv-phase-locked",
    wsola:"wsola-source-time",dual:"dual-transient-source-time",am:"am-envelope-source-time",
    granular:"granular-experimental",raw:"raw-experimental"
  })[mode];
}
async function play(mode="wet",offset=null){
  if(!hasAudioSource())return;
  if(mode==="wet"&&isPCMModel(lab.mode))return play("player",offset);
  if(mode==="wet"&&!primaryModelCapability(lab.mode,granular.speed,{individual:lab.individual}).supported){
    const note=primaryModelCapability(lab.mode,granular.speed,{individual:lab.individual}).reason;
    labStatusText(note);
    message("選択したモデルはこの速度にまだ対応していません。指定値は保持されています: "+note,"warning");return;
  }
  if(lab.mode!=="live"&&mode==="wet")return startModelPlayback(offset);
  if(state.player?.labStream){const where=offset??playPosition();await stop();return play(mode,where);}
  if(state.player?.rawPCM){
    if(mode===state.player.mode){
      if(offset!==null)seek(offset);
      return;
    }
    // Validate only when leaving an existing audio stream for the old wet
    // DSP; switching to the named main player/original never needs this.
    if(mode==="wet"){
      const check=prepareStreamSettings(settings());
      if(!check.ok){
        indicator("再生中 · モデル設定未反映 · "+check.field);
        message("再生を継続中。変換設定は未反映: "+check.message,"error");
        return;
      }
    }
    const where=offset??playPosition();
    await stop();return play(mode,where);
  }
  const offlineRequest=lab.mode!=="live"&&mode==="wet";
  if(offlineRequest&&!labReady()){
    message("モデルを先に計算してください。原音再生は利用できます。","error");
    return;
  }
  if(mode==="dry"&&state.player?.labRealtime){
    const at=offset??playPosition();await stop();return play("dry",at);
  }
  if(state.player&&(state.player.labProcessed||offlineRequest)){
    const want=offlineRequest&&labReady();
    if(Boolean(state.player.labProcessed)!==want){
      const at=offset??playPosition();
      await stop();return play(mode,at);
    }
  }
  if(state.player?.directDry&&mode==="wet"&&!offlineRequest){
    // A rejected wet request must not destroy a currently audible original.
    const check=prepareStreamSettings(settings());
    if(!check.ok){
      indicator("原音再生中 · 変換設定未反映 · "+check.field);
      message("原音再生を継続中。変換設定は未反映: "+check.message,"error");
      return;
    }
    const position=offset===null?playPosition():offset;
    const nextEpoch=state.transportEpoch+1;
    await stop();
    if(state.transportEpoch!==nextEpoch)return;
    return play("wet",position);
  }
  if(state.player&&mode==="player"){
    const at=offset??playPosition();await stop();return play("player",at);
  }
  if(state.player){
    if(offset!==null)seek(offset);
    state.player.mode=mode;
    tuneWet();
    message(offlineRequest?"計算済みモデルを再生中。":mode==="wet"?"リアルタイム音声処理中。パラメータは即時適用されます。":"原音を連続再生中。");
    return;
  }
  const launchEpoch=++state.transportEpoch;
  controls.main.disabled=true;controls.dry.disabled=true;controls.wet.disabled=true;
  if(mode==="player"||mode==="dry"){
    // Existing Worklet owns the same signed source clock for both renderers.
    // p.granular is the legacy boolean meaning "PCM time/pitch synth active".
    const granularActive=mode==="player"||GRANULAR_EXPERIMENT;
    const activeSynthMode=mode==="player"?lab.mode:"granular";
    if(granularActive)setPlayerProcessingStatus("pending",{
      transport:"playing",model:activeSynthMode});
    // The main player is an explicit independent pitch/time engine. The
    // original button retains its prior semantics and mode identity.
    let bridge=null;
    try{
      const ctx=await context();
      if(launchEpoch!==state.transportEpoch)return;
      const sourceRate=state.decoded.sampleRate;
      const at=clamp(offset===null?state.seek:offset,0,Math.max(0,duration()-1/sourceRate));
      // Preserve the values supplied to an asynchronous Worklet startup; user
      // edits during addModule() must be replayed before starting playback.
      const initialSpeed=granularActive?(temporaryScrubSpeed??granular.speed):1;
      const initialPitch=granularActive?granular.pitch:0;
      const initialLink=granularActive&&granular.linked;
      const initialLoop={...ab};
      let wasmBytes=null,rustSettings=null;
      if(granularActive&&activeSynthMode==="live"){
        wasmBytes=await ensureSharedCore();
        rustSettings=settings();
      }
      bridge=await createSourcePCMBridge({
        ctx,source:state.source,sourceChannels:state.dry,
        sourceSampleRate:sourceRate,
        speed:initialSpeed,
        processingMode:granularActive?activeSynthMode:"raw",
        pitchSemitones:initialPitch,rateLinked:initialLink,
        wasmBytes,rustSettings,
        wsolaWindowFrames:lab.shortFftSize,
        dualShortFrames:lab.shortFftSize,
        dualLongFrames:lab.longFftSize,
        startFrame:Math.round(at*sourceRate),loopEnabled:initialLoop.enabled,
        loopStartFrame:initialLoop.a,loopEndFrame:initialLoop.b||sourceFrames(),
        onEvent:data=>{
          if(data.type==="render-applied"&&state.player?.pcmBridge===bridge&&
             Number.isSafeInteger(data.revision)&&Number.isFinite(data.sourceFrame)){
            const player=state.player;
            if(!player.lastAppliedFrame||data.revision>=player.lastAppliedFrame.revision)
              player.lastAppliedFrame={revision:data.revision,frame:data.sourceFrame};
            // A later speed/pitch command can supersede the loop-specific
            // receipt while retaining its bounds. Observe the actual loop
            // snapshot in the rendered block, not just a command identifier.
            const waiting=player.loopAwaitingRender;
            if(waiting&&data.revision>=waiting.revision&&
               data.loopStartFrame===waiting.requested.a&&
               data.loopEndFrame===waiting.requested.b&&
               data.loopEnabled===waiting.requested.enabled&&
               ab.a===waiting.requested.a&&ab.b===waiting.requested.b&&
               ab.enabled===waiting.requested.enabled){
              player.loopAwaitingRender=null;
              $("#player-loop-hint").textContent=data.running?
                "区間設定の音声ブロックへの反映が完了しました。":
                "区間設定の音声ブロックへの反映が完了しました（停止中）。";
            }
          }
          if(granularActive&&state.player?.pcmBridge===bridge){
            const status=$("#granular-optin-status");
            if(data.type==="render-applied"&&data.processingMode&&mode==="player"){
              const p=state.player;
              if(p.appliedLabMode!==data.processingMode){
                p.appliedLabMode=data.processingMode;
                showPCMRoute(data.processingMode);
                if(data.running)indicator(({live:"Rust",spectral:"STFT",pv:"PV",wsola:"WSOLA",
                  dual:"Dual",am:"AM",granular:"Granular"}[data.processingMode]||"再生")+" · 再生中");
              }
            }
            if(data.type==="command-accepted"&&!data.stale){
              setPlayerProcessingStatus("pending");
              setPlayerProcessingDetail("PCM命令 #"+data.requestId+
                " · revision "+data.revision+" · 音声ブロック反映待ち");
            }else if(data.type==="render-applied"){
              status.dataset.renderRevision=String(data.revision);
              status.dataset.renderPitch=String(data.rateLinked?naturalPitchSemitones(data.speed):data.pitchSemitones);
              status.dataset.renderRateLinked=String(data.rateLinked===true);
              status.dataset.renderDirectPCM=String(data.directPCM===true);
              status.dataset.renderSpeed=String(data.speed);
              status.dataset.renderFrame=String(data.sourceFrame);
              status.dataset.renderRunning=String(data.running);
              status.dataset.renderLoopStart=String(data.loopStartFrame);
              status.dataset.renderLoopEnd=String(data.loopEndFrame);
              status.dataset.renderLoopEnabled=String(data.loopEnabled);
              const matchesSelection=granular.linked?
                data.rateLinked===true&&data.speed===granular.speed&&
                data.processingMode===(mode==="player"?lab.mode:activeSynthMode):
                data.rateLinked!==true&&rendererMatchesSelection({
                processingMode:data.processingMode,
                selectedMode:mode==="player"?lab.mode:activeSynthMode,
                individual:mode==="player"&&lab.individual,speed:data.speed,
                selectedSpeed:granular.speed,
                pitchSemitones:data.pitchSemitones,
                selectedPitch:granular.pitch
              });
              if(matchesSelection){
                setPlayerProcessingStatus("applied",{
                  transport:transportFromReceipt({
                    paused:state.player?.paused===true,running:data.running
                  })});
              }else if(!["unsupported","failed"].includes(
                status.dataset.processingState)){
                setPlayerProcessingStatus("pending");
              }
              setPlayerProcessingDetail("PCM revision "+data.revision+
                " · sourceFrame "+data.sourceFrame+
                " · cache不足 "+data.missingFramesInBlock);
            }else if(data.type==="render-superseded"){
              setPlayerProcessingStatus("pending");
              setPlayerProcessingDetail("PCM命令 #"+data.requestId+
                " は反映前に上書き · revision "+data.revision);
            }
          }
          if(data.type==="progress"&&state.player?.pcmBridge===bridge){
            $("#rt-telemetry").textContent="PCM実験経路 · 元音源時刻 "+
              (data.sourceFrame/sourceRate).toFixed(3)+"s · cache不足 "+data.missingFrames;
          }else if(data.type==="fatal-error"&&state.player?.pcmBridge===bridge){
            const failedPlayer=state.player;
            const resumeAt=playPosition();
            void recoverPlaybackAfterFailure({player:failedPlayer,
              mode:failedPlayer.mode,frame:resumeAt,reason:data.message,
              restart:()=>play(failedPlayer.mode,resumeAt)});
          }
        }
      });
      if(launchEpoch!==state.transportEpoch){bridge.dispose();return;}
      // Raw PCM has no host seek fade. Reuse its existing master as the
      // level node instead of adding another unity stage.
      const outputLevel=createAudioOutputLevel(ctx,outputPreference);
      const master=outputLevel.node,directRoute=ctx.createGain();
      directRoute.gain.value=1;bridge.connect(master);
      master.connect(directRoute);directRoute.connect(ctx.destination);
      const player={rawPCM:true,directDry:true,pcmBridge:bridge,mode,granular:granularActive,appliedLabMode:granularActive?activeSynthMode:null,
        labRealtime:false,labProcessed:false,master,outputLevel,directRoute,bridgeRoute:null,
        outputRoute:"direct",offset:at,at:ctx.currentTime,
        paused:false,pauseBusy:false,initializing:granularActive};
      state.player=player;
      if(granularActive){
        // Assign ownership first: later edits now go straight to this bridge.
        // Commands issued here precede the play command; never silently start
        // with an obsolete captured speed/pitch while the UI shows new values.
        if(!Object.is(initialSpeed,temporaryScrubSpeed??granular.speed))
          await bridge.setSpeed(temporaryScrubSpeed??granular.speed);
        if(launchEpoch!==state.transportEpoch||state.player!==player)return;
        if(!Object.is(initialPitch,granular.pitch))
          await bridge.setPitch(granular.pitch);
        if(launchEpoch!==state.transportEpoch||state.player!==player)return;
        if(initialLink!==granular.linked)
          await bridge.setRateLinked(granular.linked);
        if(launchEpoch!==state.transportEpoch||state.player!==player)return;
      }
      // Sample-exact interval edits may arrive WHILE an earlier loop-config
      // command is waiting for its AudioWorklet acknowledgment. Re-snapshot
      // after every response; never begin audible playback at stale A/B.
      let installedLoop=initialLoop;
      const sameLoop=(x,y)=>x.a===y.a&&x.b===y.b&&x.enabled===y.enabled;
      for(let pass=0;granularActive&&pass<8&&!sameLoop(installedLoop,ab);pass++){
        const requested={...ab};
        const receipt=await bridge.setLoopConfiguration(
          requested.a,requested.b,requested.enabled);
        if(launchEpoch!==state.transportEpoch||state.player!==player)return;
        if(receipt?.stale)continue;
        installedLoop=requested;
      }
      // UI text edits are finite events. If repeatedly interrupted, stop
      // rather than falsely claiming the first audible quantum uses latest A/B.
      if(granularActive&&!sameLoop(installedLoop,ab))
        throw Error("区間変更が連続したため開始位置を確定できません。操作後に再生してください。");
      player.acceptedLoop=installedLoop;
      // If the user scrubbed while the AudioWorklet was registering, the
      // latest source location must be in the Worklet BEFORE audio starts.
      // No outdated grain may be emitted as the first audible quantum.
      let initializedAt=at;
      // Bounded startup synchronization: keep the Worklet paused while
      // reconciling at most two positions, so a continuously moving finger
      // cannot starve audio startup indefinitely.
      for(let pass=0;granularActive&&pass<2&&state.seek!==initializedAt;pass++){
        const latestAt=state.seek;
        await bridge.seek(Math.min(sourceFrames()-1,
          Math.max(0,Math.round(latestAt*sourceRate))));
        if(launchEpoch!==state.transportEpoch||state.player!==player)return;
        initializedAt=latestAt;
      }
      player.startingPlay=true;
      await bridge.play();
      if(launchEpoch!==state.transportEpoch||state.player!==player)return;
      player.startingPlay=false;
      player.initializing=false;
      player.playRequested=true;
      if(granularActive){
        // During async initialization the final finger location is
        // reconciled before play; afterwards only the atomic scratch queue
        // owns simultaneous velocity/position updates.
        const desired=temporaryScrubSpeed??granular.speed;
        if(!Object.is(desired,initialSpeed))
          queueScrubCommand(player,desired);
        syncLoopToPlayer(player);
      }
      // If the pointer continued moving during the final async await,
      // follow it immediately through the bounded live scrub queue.
      if(granularActive&&state.seek!==initializedAt)seek(state.seek);
      mediaStatus(true);void mediaBridge(player);
      controls.stop.disabled=false;
      setMainTransportIcon(mode==="player"?"pause":"play",
        mode==="player"?"一時停止":"再生");
      controls.main.disabled=false;
      const telemetry=$("#rt-telemetry");
      showPCMRoute(granularActive?activeSynthMode:"raw");
      telemetry.dataset.pcmNodeStarts=String(
        Number(telemetry.dataset.pcmNodeStarts||0)+1
      );
      const shortMode={live:"Rust",spectral:"STFT",pv:"PV",wsola:"WSOLA",
        dual:"Dual",am:"AM",granular:"Granular"}[activeSynthMode]||"再生";
      indicator(granularActive?shortMode+" · 再生中":"原音再生中");
      message(granularActive?"再生中":"原音再生中");
    }catch(err){
      if(launchEpoch!==state.transportEpoch){bridge?.dispose();return;}
      await stop();
      // stop() fences this failed launch by incrementing transportEpoch.
      // Restore controls only if no newer launch/replacement has taken over.
      if(state.transportEpoch===launchEpoch+1){
        controls.main.disabled=!hasAudioSource();controls.dry.disabled=!hasAudioSource();
        controls.wet.disabled=!hasAudioSource();
      }
      if(granularActive){
        setPlayerProcessingStatus("failed",{transport:"stopped",model:activeSynthMode});
        setPlayerProcessingDetail("");
      }
      message("PCM実験経路の起動失敗（原音再生に自動置換しません）: "+err.message,"error");
    }finally{
      if(launchEpoch===state.transportEpoch){
        controls.main.disabled=!hasAudioSource();controls.dry.disabled=!hasAudioSource();controls.wet.disabled=!hasAudioSource();
      }
    }
    return;
  }
  if(mode==="dry"||offlineRequest){
    indicator(offlineRequest?"モデル再生を起動中…":"原音を起動中…");
    try{
      // Browser native buffer playback; even a broken/unavailable wet WASM
      // engine or an invalid theoretical F cannot block original audition.
      const ctx=await context();
      if(launchEpoch!==state.transportEpoch)return;
      const dry=ctx.createGain(),master=ctx.createGain(),directRoute=ctx.createGain();
      const outputLevel=createAudioOutputLevel(ctx,outputPreference);
      dry.gain.value=1;master.gain.value=1;directRoute.gain.value=1;
      dry.connect(outputLevel.node);outputLevel.node.connect(master);
      master.connect(directRoute);directRoute.connect(ctx.destination);
      const player={
        directDry:true,worklet:null,dry,wet:null,master,outputLevel,directRoute,
        labProcessed:offlineRequest,labRealtime:false,
        bridgeRoute:null,outputRoute:"direct",buffer:makeBuffer(offlineRequest),
        source:null,mode:offlineRequest?"wet":"dry",at:ctx.currentTime,offset:0
      };
      state.player=player;
      startSource(player,offset===null?state.seek:offset);
      setPlayerProcessingStatus(offlineRequest?"applied":"saved",
        {transport:"playing"});
      mediaStatus(true);
      void mediaBridge(player);
      controls.stop.disabled=false;
      $("#rt-telemetry").textContent="";
      indicator(offlineRequest?"計算済みモデル再生中":"原音再生中 · 変換DSPから独立");
      message(offlineRequest?"計算済みの"+lab.mode+"モデルを再生中。":"原音再生中。変換設定にかかわらず音源を再生しています。");
    }catch(error){
      if(launchEpoch!==state.transportEpoch)return;
      await stop();
      message("原音再生準備失敗: "+error.message,"error");
      indicator("原音起動失敗");
    }finally{
      if(launchEpoch===state.transportEpoch){
        controls.main.disabled=!hasAudioSource();
        controls.dry.disabled=!hasAudioSource();
        controls.wet.disabled=!hasAudioSource();
      }
    }
    return;
  }
  indicator("共通Rust/WASM DSPの起動中…");
  try{
    const {ctx,module}=await prepareCore();
    if(launchEpoch!==state.transportEpoch)return;
    const preflight=prepareStreamSettings(settings());
    if(!preflight.ok)throw Error("設定が現行DSPに非対応: "+preflight.message);
    const current=preflight.settings;
    const worklet=new AudioWorkletNode(ctx,"frequency-warp-rust",{
      numberOfInputs:1,numberOfOutputs:2,
      outputChannelCount:[sourceChannels(),sourceChannels()]
    });
    const dry=ctx.createGain(),wet=ctx.createGain(),master=ctx.createGain();
    const outputLevel=createAudioOutputLevel(ctx,outputPreference);
    worklet.connect(wet,0);worklet.connect(dry,1);
    dry.connect(outputLevel.node);wet.connect(outputLevel.node);outputLevel.node.connect(master);
    const directRoute=ctx.createGain();
    directRoute.gain.value=1;
    master.connect(directRoute);directRoute.connect(ctx.destination);
    master.gain.value=1;
    const player={
      worklet,dry,wet,master,outputLevel,directRoute,bridgeRoute:null,outputRoute:"direct",
      buffer:makeBuffer(),source:null,labRealtime:lab.mode==="live",labProcessed:false,
      appliedLabMode:lab.mode,appliedSpeed:lab.mode==="live"?lab.speed:1,
      mode,quality:current.qualityIndex,engine:current.engine,hopDiv:current.hopDiv,at:ctx.currentTime,
      offset:0,appliedRevision:0,feedback:createPlaybackFeedback(),
      notice:preflight.warnings.join(" ")
    };
    state.player=player;
    worklet.port.onmessage=playerMessage(worklet,player);
    worklet.addEventListener("processorerror",()=>message("AudioWorklet処理エラーが発生しました。再度再生してください。","error"));
    const ready=new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error("AudioWorkletの起動が時間切れです。")),10000);
      const handler=worklet.port.onmessage;
      worklet.port.onmessage=event=>{
        if(event.data.type==="ready"){clearTimeout(timeout);worklet.port.onmessage=handler;resolve(event.data);}
        else if(event.data.type==="error"){clearTimeout(timeout);reject(Error(event.data.message));}
      };
    });
    // AudioWorklet may remain unscheduled without an active connected input.
    // Start the input before waiting for the processor's ready message.
    const start=offset===null?state.seek:offset;
    startSource(player,start);
    mediaStatus(true);
    void mediaBridge(player);
    worklet.port.postMessage({type:"init",bytes:module,channels:sourceChannels(),settings:current});
    const result=await ready;
    if(state.player!==player||launchEpoch!==state.transportEpoch)return;
    player.feedback.ready();
    tuneWet();
    controls.stop.disabled=false;
    if(mode==="wet"){
      setMainTransportIcon("stop","選択した処理モデルを停止");
    }
    indicator("稼働中 · Rust/WASM AudioWorklet · "+(1000*result.latencyFrames/ctx.sampleRate).toFixed(1)+" ms DSP遅延");
    message(player.notice ||
      (mode==="wet"?"128サンプル単位でリアルタイム変換中。ツマミ操作で曲全体を再計算しません。":"原音再生中。"),
      player.notice?"warning":"info");
  }catch(error){
    if(launchEpoch!==state.transportEpoch)return;
    // DSP failure must not prevent listening to the already loaded source.
    // Retain the requested position and fall back to direct original audio.
    const resume=state.player?playPosition():(offset===null?state.seek:offset);
    await stop();
    await play("dry",resume);
    if(state.player?.directDry) {
      indicator("原音再生中 · 変換DSPは一時不使用");
      message("変換DSPは適用できませんでした。原音を継続再生します: "+
        error.message,"warning");
    }else{
      message("音声再生準備失敗: "+error.message,"error");
      indicator("起動失敗");
    }
  }finally{
    if(launchEpoch===state.transportEpoch){
      controls.main.disabled=!hasAudioSource();
      controls.dry.disabled=!hasAudioSource();
      controls.wet.disabled=!hasAudioSource();
    }
  }
}
function updateParams(changed){
  // L is a cutoff; P is a coordinate anchor. Keep them independent unless
  // the user explicitly enabled a minimum bound for P, preserving P=0.
  if($("#pivot-follow-low").checked){
    const low=bounds(changed).low;
    const pivot=scalar("axis-pivot",()=>pivotFromScale($("#axis-pivot").value));
    if(pivot>0&&pivot<low){
      pivotUnitControl.setCanonical(low);
      if(isHarmonicPivotLinked())syncPivotToHarmonic();
    }
  }
  labels(changed);drawCurve();renderHarmonicPanel(foldPoint,axisMarker,settings);
  state.offline=null;controls.download.disabled=true;
  // Export runs on a separate worker with a frozen parameter snapshot. Never
  // let a completed render from old controls be presented as current output.
  if(state.offlineWorker){
    state.offlineWorker.terminate();state.offlineWorker=null;
    controls.render.disabled=!state.dry;
    $("#progress").value=0;
    message("設定を変更したため、前のWAV変換を中止しました。");
  }
  const p=state.player;
  if(!p)return;
  const preflight=prepareStreamSettings(settings());
  const current=preflight.settings;
  if(p.directDry){
    // Preview keeps playing; the user can fix the wet settings in place.
    if(!preflight.ok){
      indicator("原音再生中 · 変換設定未反映 · "+preflight.field);
      message("原音再生中。変換設定は未反映: "+preflight.message,"error");
    }else{
      indicator("原音再生中 · 変換再生に切替可能");
      message("原音再生中。変換設定を反映するには「変換して再生」を選択してください。");
    }
    return;
  }
  if(!preflight.ok){
    if(state.rebuildTimer){clearTimeout(state.rebuildTimer);state.rebuildTimer=null;}
    p.feedback.reject(preflight.message);
    message("音声処理へ未反映: "+preflight.message,"error");
    indicator("設定未反映 · "+preflight.field);
    return;
  }
  if(current.qualityIndex!==p.quality||current.hopDiv!==p.hopDiv||current.engine!==p.engine){
    // Debounce costly stream rebuilds while the user is selecting; keep
    // current playback position rather than stopping on every input event.
    if(state.rebuildTimer)clearTimeout(state.rebuildTimer);
    state.rebuildTimer=setTimeout(async()=>{
      state.rebuildTimer=null;
      const active=state.player;if(!active)return;
      const offset=playPosition(),mode=active.mode;
      const nextEpoch=state.transportEpoch+1;
      await stop();
      if(state.transportEpoch!==nextEpoch)return;
      await play(mode,offset);
    },180);
    p.feedback.rebuild();
    indicator("設定を反映するため音声処理を切替中…");
    return;
  }
  // A rapid switch A→B→A (or FFT selection rollback) must not leave a
  // pending rebuild after the current processor already matches settings.
  if(state.rebuildTimer){clearTimeout(state.rebuildTimer);state.rebuildTimer=null;}
  const nextNotice=preflight.warnings.join(" ");
  if(p.notice!==nextNotice||$("#status").dataset.kind==="error"){
    p.notice=nextNotice;
    message(nextNotice||"リアルタイム音声処理中。",
      nextNotice?"warning":"info");
  }
  const revision=++state.settingsRevision;
  p.feedback.request(revision);
  p.worklet.port.postMessage({
    type:"params",settings:current,activeQualityIndex:p.quality,revision
  });
  // ACK/pending state is tracked internally; no per-gesture banner churn.
}
// #79 M1 first vertical slice: one physical-Hz control using the shared
// canonical binding. The existing #low source remains the dual-thumb gesture
// proxy, not a second physical/DSP authority.
const lowNormalizedFromHz=hz=>hz<=20?
  .2*Math.log(hz/MIN_POSITIVE_HZ)/Math.log(20/MIN_POSITIVE_HZ):
  .2+.8*Math.log(hz/20)/Math.log(1000);
lowUnitControl=mountFrequencyUnitField({
  descriptor:defineParameter({
    id:"low",min:MIN_POSITIVE_HZ,max:20000,defaultValue:20,
    units:["hz","note","percent"],
    rail:{toPosition:lowNormalizedFromHz,fromPosition:t=>hzFromScale(t*1000)},
    digits:3,
    snap:{unit:"note",mode:"step",step:1,thresholdPx:6,during:["slider"]}
  }),
  field:$("#low-value"),select:$("#low-unit"),
  slider:$("#low"),railRoot:$("#dual-range"),
  getDigits:displayDigits,
  initialValue:hzFromScale($("#low").value),
  onValueChange:()=>{updateParams("low");updateEngineInfo();}
});
// The upper H frequency shares exactly the same descriptor/interaction
// contract as L, retaining the existing dual-thumb event transport.
highUnitControl=mountFrequencyUnitField({
  descriptor:defineParameter({
    id:"high",min:MIN_POSITIVE_HZ,max:20000,defaultValue:16000,
    units:["hz","note","percent"],
    rail:{toPosition:lowNormalizedFromHz,fromPosition:t=>hzFromScale(t*1000)},
    digits:3,
    snap:{unit:"note",mode:"step",step:1,thresholdPx:6,during:["slider"]}
  }),
  field:$("#high-value"),select:$("#high-unit"),
  slider:$("#high"),railRoot:$("#dual-range"),
  getDigits:displayDigits,
  initialValue:hzFromScale($("#high").value),
  onValueChange:()=>{updateParams("high");updateEngineInfo();}
});
// Pivot P has an explicit 0-Hz rail position; positive frequencies begin at
// 0.001 Hz and retain the original piecewise logarithmic gesture scale.
// 0 Hz has no musical pitch; keep the selected note view, displaying “—” instead.
const pivotNormalizedFromHz=hz=>hz<=0?0:hz<=20?
  (1+199*Math.log(Math.max(.001,hz)/.001)/Math.log(20000))/1000:
  (200+800*Math.log(Math.min(20000,hz)/20)/Math.log(1000))/1000;
const pivotHzFromNormalized=t=>t<=0?0:pivotFromScale(Math.max(1,t*1000));
pivotUnitControl=mountFrequencyUnitField({
  descriptor:defineParameter({
    id:"axis-pivot",min:0,max:20000,defaultValue:350,
    units:["hz","note","percent"],
    rail:{toPosition:pivotNormalizedFromHz,fromPosition:pivotHzFromNormalized},
    digits:3,
    snap:{unit:"note",mode:"step",step:1,thresholdPx:6,during:["slider"]}
  }),
  field:$("#axis-pivot-value"),select:$("#pivot-unit"),
  slider:$("#axis-pivot"),railRoot:$("#axis-pivot"),
  getDigits:displayDigits,initialValue:350,
  onValueChange:()=>{
    if(isHarmonicPivotLinked())syncPivotToHarmonic();
    updateParams("axis-pivot");updateEngineInfo();
  }
});
// Engine A extraction floor has the same nonzero Hz log rail as L/H.
aMinUnitControl=mountFrequencyUnitField({
  descriptor:defineParameter({
    id:"a-min",min:MIN_POSITIVE_HZ,max:20000,defaultValue:20,
    units:["hz","note","percent"],
    rail:{toPosition:lowNormalizedFromHz,fromPosition:t=>hzFromScale(t*1000)},
    digits:3,
    snap:{unit:"note",mode:"step",step:1,thresholdPx:6,during:["slider"]}
  }),
  field:$("#a-min-value"),select:$("#a-min-unit"),
  slider:$("#a-min"),railRoot:$("#a-min"),
  getDigits:displayDigits,initialValue:20,
  onValueChange:()=>{updateParams("a-min");updateEngineInfo();}
});
// Signed slope s has no pitch or Hz interpretation: only signed × and the
// original linear physical rail%, with optional anchors −1, 0, +1.
slopeUnitControl=mountParameterUnitField({
  descriptor:defineParameter({
    id:"axis-slope",min:-4,max:4,defaultValue:1,
    units:["ratio","percent"],
    rail:{toPosition:value=>(value+4)/8,fromPosition:t=>8*t-4},
    digits:3,
    snap:{unit:"ratio",mode:"targets",targets:[-1,0,1],
          thresholdPx:6,during:["slider"]}
  }),
  field:$("#axis-slope-value"),select:$("#axis-slope-unit"),
  slider:$("#axis-slope"),
  railRoot:$("#axis-slope"),getDigits:displayDigits,initialValue:1,
  onValueChange:()=>{updateParams("axis-slope");updateEngineInfo();}
});
// Other controls retain the legacy input binding until independently migrated.
const inline={
  "a-band-value":["a-band",v=>v,"a-band",1,8],
  "a-quality-value":["a-quality",v=>v,"a-quality",0,100],
  "a-reverb-value":["a-reverb",v=>v,"a-reverb",0,100],
  "invert-value":["invert",v=>v/100,"invert",0,100],
  "zero-reflect-value":["zero-reflect",v=>v,"zero-reflect",0,100],
  "zero-decay-value":["zero-decay",v=>v,"zero-decay",0,100],
  "curvature-value":["curvature",v=>v,"curvature",0,1],
  "axis-shift-value":["axis-shift",v=>v,"axis-shift",-2,2],
  "wet-value":["wet",v=>v/100,"wet",0,100],
  "crusher-bits-value":["crusher-bits",v=>v,"crusher-bits",2,16],
  "crusher-hold-value":["crusher-hold",v=>sliderFromFrequency(v,state.ctx?.sampleRate||state.decoded?.sampleRate||48000),"crusher-hold",0,192000]
};
for(const [id,[range,convert,changed,min,max]] of Object.entries(inline)){
  if(id==="axis-shift-value")continue; // dynamic u/%/Hz/ratio projection below
  const field=$("#"+id);
  const integer=range==="crusher-bits"||range==="a-band"||range==="a-quality";
  const normalized=value=>{
    const v=clamp(value,min,max);
    return integer?Math.round(v):round3(v);
  };
  const toDsp=value=>range==="invert"||range==="zero-reflect"||range==="zero-decay"||range==="wet"||range==="a-reverb"?
    value/100:normalized(value);
  const apply=()=>{
    if(field.value.trim()==="")return;
    const raw=Number(field.value);
    if(!Number.isFinite(raw))return;
    const value=normalized(raw);
    // Slider is only a coarse visual/gesture proxy. The exact value is
    // kept separately and sent to Rust instead of reading snapped range.value.
    state.precise[range]=toDsp(value);
    $("#"+range).value=String(convert(value));
    if(range==="axis-pivot"&&isHarmonicPivotLinked())syncPivotToHarmonic();
    if(range==="wet"){labels();tuneWet();drawCurve();}
    else {updateParams(changed);updateEngineInfo();}
  };
  field.addEventListener("focus",()=>{
    if(state.precise[range]!==undefined){
      const number=state.precise[range];
      const typed=range==="invert"||range==="zero-reflect"||range==="zero-decay"||range==="wet"||range==="a-reverb"?
        number*100:number;
      field.value=String(round3(typed));
    }
    field.select();
  });
  field.addEventListener("input",apply);
  field.addEventListener("change",apply);
  field.addEventListener("blur",()=>{
    apply();
    // The interface rounds to 2 decimals, but the DSP value remains 3-decimal exact.
    const native=state.precise[range];
    const human=range==="invert"||range==="zero-reflect"||range==="zero-decay"||range==="wet"||range==="a-reverb"?native*100:native;
    if(Number.isFinite(human))showNumber(id,human);
  });
  field.addEventListener("keydown",event=>{if(event.key==="Enter")field.blur();});
}
// The move slider stores canonical u. Notation is conditional on curvature p,
 // and only a valid inverse conversion may update the DSP control.
 const moveField=$("#axis-shift-value"),moveUnit=$("#axis-shift-unit");
 const parseMove=()=>{
   if(moveField.value.trim()==="")return;
   const value=Number(moveField.value);
   if(!Number.isFinite(value))return;
   const p=settings();
   try{
     const u=axisShiftCanonical(value,moveUnit.value,p.curvature,p.axisReference);
     state.precise["axis-shift"]=u;
     $("#axis-shift").value=String(round3(u));
     updateParams("axis-shift");updateEngineInfo();
   }catch{moveField.dataset.invalid="true";return;}
   delete moveField.dataset.invalid;
 };
 moveField.addEventListener("input",parseMove);
 moveField.addEventListener("change",parseMove);
 moveField.addEventListener("focus",()=>{refreshAxisShiftView(settings(),true);moveField.select();});
 moveField.addEventListener("blur",()=>{parseMove();refreshAxisShiftView(settings(),true);});
 moveField.addEventListener("keydown",e=>{if(e.key==="Enter")moveField.blur();});
 moveUnit.addEventListener("change",()=>refreshAxisShiftView(settings(),true));
 $("#pivot-follow-low").addEventListener("change",()=>{updateParams("low");updateEngineInfo();});
 // Compact shared rails. Actual parameter updates still use the same
// source ranges and existing native Rust AudioWorklet/WAV bindings.
dualControls.bounds=mountDualThumb($("#dual-range"),["low","high"],[
  v=>hzText(lowUnitControl?.value??hzFromScale(v)),v=>hzText(highUnitControl?.value??hzFromScale(v))
]);
dualControls.reflection=mountDualThumb($("#reflection-dual"),
  ["zero-reflect","zero-decay"],[
    v=>"合成率 "+v+"%",v=>"反射率 "+v+"%"
  ]);
dualControls.shape=mountDualThumb($("#shape-dual"),
  ["invert","curvature"],[
    v=>"反転 "+Number((v*100).toFixed(1))+"%",
    v=>"移動尺度 p="+v+"（0=対数、1=線形）"
  ]);
function cycleGraphView(){
  const next=graphMax===2000?20000:graphMax===20000?20:2000;
  const scale=$("#graph-log");
  if(next===20){
    graphAlphaBeforeZoom=Number(scale.value);
    scale.value="100"; // 0.001Hz to 20Hz requires logarithmic visual resolution.
  }else if(graphMax===20){
    scale.value=String(graphAlphaBeforeZoom);
  }
  graphMax=next;drawCurve();
}
$("#curve").addEventListener("click",()=>{cycleGraphView();});
$("#curve").addEventListener("keydown",event=>{
  if(event.key==="Enter"||event.key===" "){event.preventDefault();cycleGraphView();}
});
for(const name of ["low","high","curvature","invert","zero-reflect","zero-decay","axis-shift","axis-pivot","axis-slope","a-min","a-band","a-quality","a-reverb","ring-enabled","rational-enabled"]){
  $("#"+name).addEventListener("input",()=>{
    if(name==="low"){lowUnitControl.fromSlider();return;}
    if(name==="high"){highUnitControl.fromSlider();return;}
    if(name==="axis-pivot"){pivotUnitControl.fromSlider();return;}
    if(name==="a-min"){aMinUnitControl.fromSlider();return;}
    if(name==="axis-slope"){slopeUnitControl.fromSlider();return;}
    delete state.precise[name];
    if(name==="rational-enabled"&&!$("#rational-enabled").checked&&isHarmonicPivotLinked()){
      $("#harmonic-pivot-link").checked=false;
      rationalEnabledByLink=false;
      linkFeedback("有理数シフトをOFFにしたため、H↔P＋音声適用の連動を解除しました。");
    }
    if(name==="axis-pivot"&&isHarmonicPivotLinked())syncPivotToHarmonic();
    updateParams(name);updateEngineInfo();
  });
}
// Native mobile selectors dispatch CHANGE; do not wait for a slider gesture.
for(const name of ["mode","outside","quality","overlap","engine"]){
  $("#"+name).addEventListener("change",()=>{updateParams(name);updateEngineInfo();});
}
$("#engine-auto").addEventListener("change",()=>{updateParams("engine-auto");updateEngineInfo();});
$("#graph-log").addEventListener("input",drawCurve);
$("#processing-min-hz").addEventListener("change",event=>{
  const v=Number(event.target.value);
  if(!Number.isFinite(v)||v<.001||v>20000){event.target.value=String(lowUnitControl.value);return;}
  lowUnitControl.setCanonical(v);updateParams("low");updateEngineInfo();
});
$("#decimal-digits").addEventListener("change",()=>{
  labels();drawCurve();renderHarmonicPanel(foldPoint,axisMarker,settings);
  lowUnitControl.refresh();
  highUnitControl.refresh();
  pivotUnitControl.refresh();
  aMinUnitControl.refresh();
  slopeUnitControl.refresh();
  updateSineLabel();
});
$("#wet").addEventListener("input",()=>{delete state.precise.wet;labels();tuneWet();drawCurve();});
$("#slope-one").addEventListener("click",()=>{
  slopeUnitControl.setCanonical(1);
  updateParams("axis-slope");updateEngineInfo();
});
$("#axis-zero").addEventListener("click",()=>{
  delete state.precise["axis-shift"];
  $("#axis-shift").value="0";
  updateParams("axis-shift");
  updateEngineInfo();
});

for(const id of ["crusher-enabled","crusher-bits","crusher-hold"]){
  $("#"+id).addEventListener("input",()=>{
    delete state.precise[id];
    $("#crusher-bits-value").value=$("#crusher-bits").value;
    $("#crusher-hold-value").value=String(Math.round(frequencyFromSlider($("#crusher-hold").value,state.ctx?.sampleRate||state.decoded?.sampleRate||48000)));
    updateParams(id);updateEngineInfo();
  });
}

controls.main.addEventListener("click",()=>{
  state.processingRecovery=null;
  void toggleMainPlayer();
});
let heldTransport=null,heldTransportToken=0;
function beginTransportHold(direction,event){
  if(!hasAudioSource()||heldTransport||
     !isPCMModel(lab.mode)||lab.individual)return;
  event.preventDefault();
  const speed=shuttlePlaybackSpeed(granular.speed,direction);
  // A queued inertia frame must not overwrite the held shuttle speed.
  cancelTemporaryScrub(false);
  const existing=state.player;
  const hold={token:++heldTransportToken,speed,
    wasPlaying:Boolean(existing&&!existing.paused),
    wasPaused:Boolean(existing?.paused),pointerId:event.pointerId??null,
    starting:null,released:false};
  heldTransport=hold;
  setTemporaryScrubSpeed(speed,true);
  if(existing?.rawPCM&&existing.mode==="player"){
    hold.starting=existing.paused?
      existing.pcmBridge.setSpeed(speed).then(()=>setMainPlayerPaused(false)):
      Promise.resolve(queueScrubCommand(existing,speed));
  }else if(!existing){
    hold.starting=play("player",playPosition());
  }else{
    heldTransport=null;cancelTemporaryScrub(false);
    message("早送り・巻き戻しは連続再生中のPV/STFT/WSOLA/Dual/Rustで使えます。","warning");
    return;
  }
  if(event.pointerId!==undefined){
    try{event.currentTarget.setPointerCapture(event.pointerId);}catch{}
  }
}
function endTransportHold(event){
  const hold=heldTransport;
  if(!hold||(event.pointerId!==undefined&&hold.pointerId!==null&&
      event.pointerId!==hold.pointerId))return;
  heldTransport=null;hold.released=true;
  const restore=()=>{
    if(hold.token!==heldTransportToken)return;
    cancelTemporaryScrub(true);
    const player=state.player;
    if(!hold.wasPlaying&&player?.rawPCM&&player.mode==="player")
      void setMainPlayerPaused(true);
  };
  if(hold.starting)void Promise.resolve(hold.starting).then(restore,restore);
  else restore();
  try{
    if(event.pointerId!==undefined&&event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  }catch{}
}
for(const [id,direction] of [["seek-backward",-1],["seek-forward",1]]){
  const button=$("#"+id);
  button.addEventListener("pointerdown",event=>beginTransportHold(direction,event));
  for(const type of ["pointerup","pointercancel","lostpointercapture"])
    button.addEventListener(type,endTransportHold);
  button.addEventListener("contextmenu",event=>event.preventDefault());
  button.addEventListener("click",event=>event.preventDefault());
  button.addEventListener("keydown",event=>{
    if(event.repeat||![" ","Enter"].includes(event.key))return;
    beginTransportHold(direction,event);
  });
  button.addEventListener("keyup",event=>{
    if([" ","Enter"].includes(event.key))endTransportHold(event);
  });
}
window.addEventListener("blur",event=>endTransportHold(event));
const scrubInertiaInput=$("#scrub-inertia");
const scrubInertiaOutput=$("#scrub-inertia-value");
function updateScrubInertia(raw=scrubInertiaInput.value){
  scrubInertia=validScrubInertia(Number(raw));
  scrubInertiaInput.value=String(scrubInertia);
  syncInlineNumber(scrubInertiaOutput,scrubInertia);
  try{localStorage.setItem(SCRUB_INERTIA_STORAGE_KEY,String(scrubInertia));}catch{}
}
scrubInertiaInput.value=String(scrubInertia);
updateScrubInertia(scrubInertia);
scrubInertiaInput.addEventListener("input",()=>updateScrubInertia());
scrubInertiaOutput.addEventListener("change",()=>updateScrubInertia(scrubInertiaOutput.value));
mountInlineRangeStepper(scrubInertiaInput);
controls.dry.addEventListener("click",()=>{
  state.processingRecovery=null;
  void play("dry");
});
controls.wet.addEventListener("click",()=>{
  state.processingRecovery=null;
  void play("wet");
});
controls.stop.addEventListener("click",()=>{
  state.processingRecovery=null;
  void stop();
});
window.addEventListener("resize",()=>{
  drawCurve();drawAudio();paintPlayhead(true);
  const source=state.source;
  // Resize only redraws the existing source grid. A completed partial
  // build may retry missing bins, without discarding any successful peak.
  const shouldResample=overviewNeedsResample(source);
  if(state.overviewResizeTimer){clearTimeout(state.overviewResizeTimer);state.overviewResizeTimer=null;}
  if(!shouldResample)return;
  state.overviewResizeTimer=setTimeout(()=>{
    state.overviewResizeTimer=null;
    if(state.source)void sampleSourceOverview(state.source);
  },180);
});
window.addEventListener("pagehide",event=>{
  if(state.overviewResizeTimer){clearTimeout(state.overviewResizeTimer);state.overviewResizeTimer=null;}
  if(event.persisted){
    ++state.loadToken;
    state.loadingSource?.dispose();state.loadingSource=null;
    stop();
    return;
  }
  if(state.rebuildTimer)clearTimeout(state.rebuildTimer);
  stop();state.loadingSource?.dispose();state.source?.dispose();
  if(state.offlineWorker)state.offlineWorker.terminate();
});
async function load(file){
  if(!file)return;
  // A declined selection has no effect on the current or pending source.
  if(file.size>75_000_000&&!window.confirm(
    `この音源は ${(file.size/1_000_000).toFixed(0)} MB です。\n`+
    "再生位置を優先して段階読込します。続けますか?"))return;
  const token=++state.loadToken;
  state.loadingSource?.dispose();state.loadingSource=null;
  const previousReady=hasAudioSource();
  let candidate=null;
  try{
    $("#file-meta").hidden=false;
    $("#file-meta").textContent=file.name+" · 読み込み中"+(previousReady?"（現在の音声は保持）":"");
    $("#audio-picker-label").textContent="読み込み中…";
    $("#drop").setAttribute("aria-label",previousReady?"音源を変更":"音源を選ぶ");
    message("音声を開いています…"+(previousReady?" 現在の音声はそのまま使えます。":""));
    candidate=await createProgressiveAudioSource(file);
    // A slower, superseded metadata read must not replace the newer
    // candidate's cancellation handle.
    if(token!==state.loadToken)return;
    state.loadingSource=candidate;
    // Probe the first PCM range before replacing the last playable source.
    await candidate.read(0,Math.min(4096,candidate.sourceFrames),
      {priority:"playback"});
    if(token!==state.loadToken)return;

    // Commit only after format, duration and a real PCM window all validate.
    await stop();
    if(token!==state.loadToken)return;
    if(state.rebuildTimer){clearTimeout(state.rebuildTimer);state.rebuildTimer=null;}
    if(state.offlineWorker){state.offlineWorker.terminate();state.offlineWorker=null;}
    const previousSource=state.source;
    finishClockEdit(false);
    state.source=candidate;state.loadingSource=null;
    state.processingRecovery=null;candidate=null;
    previousSource?.dispose();
    state.offline=null;state.decoded={sampleRate:state.source.sampleRate};
    lab.job++;lab.worker?.terminate();lab.worker=null;lab.processed=null;
    state.dry=null;state.overviewPeaks=null;
    state.seek=0;
    ab.a=0;ab.b=state.source.sourceFrames;ab.enabled=true;
    loopMarkers=[];markerUndo=null;
    detailWaveEditor?.setSource(state.source,state.source.sampleRate);
    refreshAB();
    labRefresh();state.lastStats=null;
    state.name=file.name.replace(/\.[^.]+$/,"");
    state.fileName=file.name;
    mediaStatus(false);
    state.fileMeta=file.name+" · "+state.source.sampleRate+"Hz · "+
      state.source.channelCount+"ch";
    $("#file-meta").textContent=state.fileMeta;
    $("#audio-picker-label").textContent=file.name;
    $("#drop").title=file.name;
    $("#drop").setAttribute("aria-label","音源を変更");
    labels("high");drawCurve();drawAudio();refreshStatusSeek();
    controls.main.disabled=false;controls.dry.disabled=false;controls.wet.disabled=false;
    controls.stop.disabled=true;
    controls.render.disabled=true;controls.download.disabled=true;
    $("#progress").value=0;
    indicator("停止中 · 音声選択済み");
    message("読み込み完了。再生できます。");
    void sampleSourceOverview(state.source);
  }catch(error){
    if(token!==state.loadToken)return;
    $("#file-meta").hidden=false;
    $("#file-meta").textContent=previousReady?state.fileMeta:"読み込み失敗（ファイルを選び直せます）";
    $("#audio-picker-label").textContent=previousReady?state.fileName:"音源を選ぶ";
    $("#drop").title=previousReady?state.fileName:"音源を選ぶ";
    $("#drop").setAttribute("aria-label",previousReady?"音源を変更":"音源を選び直す");
    message("音声を開けませんでした: "+error.message+
      (previousReady?"。以前の音声は保持しています。":""),"error");
  }finally{
    // Only this request's uncommitted source belongs to this cleanup.
    // A newer selection can already own state.loadingSource.
    if(candidate){
      if(state.loadingSource===candidate)state.loadingSource=null;
      candidate.dispose();
    }
  }
}

$("#audio-file").addEventListener("change",e=>{const file=e.target.files[0];e.target.value="";void load(file);});
const drop=$("#drop");
// The full-surface native file input opens via an actual tap. Do not
// programmatically click it from a delegated handler: iOS/WebKit can
// reject synthetic picker activation, especially when modules load late.
drop.addEventListener("keydown",e=>{
  if(e.target.id!=="audio-file"&&(e.key==="Enter"||e.key===" ")){
    e.preventDefault();$("#audio-file").click();
  }
});
// Accept OS file drags anywhere in the workspace, not only over the
// small picker. Keep the existing source replacement/validation owner.
const isFileDrag=e=>Array.from(e.dataTransfer?.types??[]).includes("Files");
document.addEventListener("dragover",e=>{
  if(!isFileDrag(e))return;
  e.preventDefault();e.dataTransfer.dropEffect="copy";drop.classList.add("hover");
});
document.addEventListener("dragleave",e=>{
  if(!e.relatedTarget)drop.classList.remove("hover");
});
document.addEventListener("drop",e=>{
  if(!isFileDrag(e))return;
  e.preventDefault();drop.classList.remove("hover");
  const file=e.dataTransfer.files[0];if(file)void load(file);
});

// WAV export deliberately stays OFFLINE; not required by live playback.
controls.render.addEventListener("click",()=>{
  if(!state.dry||state.offlineWorker)return;
  // Reject oversized export BEFORE constructing a Worker, so the button
  // remains usable for a subsequent shorter file after rejection.
  if(!canExportChannels(state.dry)){
    message("10分の試聴は可能です。WAV一括書出しはメモリ保護のため合計4000万サンプルまでです。","warning");
    return;
  }
  const preflight=prepareStreamSettings({
    ...settings(),sampleRate:state.decoded.sampleRate
  });
  const renderSettings=preflight.settings;
  if(!preflight.ok){
    message("WAV書出し設定未反映: "+preflight.message,"error");
    return;
  }
  state.offline=null;controls.download.disabled=true;controls.render.disabled=true;
  $("#progress").value=0;
  message("WAV書出し用オフライン処理中（試聴とは独立）…"+
    (preflight.warnings.length?" "+preflight.warnings.join(" "):""),
    preflight.warnings.length?"warning":"info");
  const worker=new Worker(new URL("./processor.worker.mjs",import.meta.url),{type:"module"});
  state.offlineWorker=worker;
  worker.onmessage=({data})=>{
    if(state.offlineWorker!==worker)return;
    if(data.type==="progress")$("#progress").value=Math.round(data.value*100);
    else if(data.type==="done"){
      state.offline=data.channels;
      controls.download.disabled=false;
      controls.render.disabled=false;worker.terminate();state.offlineWorker=null;
      $("#progress").value=100;
      message("オフライン書出し用の変換が完了しました。"+
        (preflight.warnings.length?" "+preflight.warnings.join(" "):""),
        preflight.warnings.length?"warning":"info");
    }else if(data.type==="error"){
      controls.render.disabled=false;worker.terminate();state.offlineWorker=null;
      message("オフライン書出し失敗: "+data.message,"error");
    }
  };
  worker.onerror=e=>{
    if(state.offlineWorker!==worker)return;
    controls.render.disabled=false;worker.terminate();state.offlineWorker=null;
    message("オフライン処理失敗: "+e.message,"error");
  };
  const copies=state.dry.map(c=>new Float32Array(c));
  worker.postMessage({
    type:"process",channels:copies,sampleRate:state.decoded.sampleRate,settings:renderSettings
  },copies.map(c=>c.buffer));
});
function makeWav(channels,rate){
  const n=channels[0].length,count=channels.length;
  const ab=new ArrayBuffer(44+n*count*2),view=new DataView(ab);
  const write=(o,s)=>{for(let i=0;i<s.length;i++)view.setUint8(o+i,s.charCodeAt(i));};
  write(0,"RIFF");view.setUint32(4,36+n*count*2,true);write(8,"WAVE");
  write(12,"fmt ");view.setUint32(16,16,true);view.setUint16(20,1,true);
  view.setUint16(22,count,true);view.setUint32(24,rate,true);
  view.setUint32(28,rate*count*2,true);view.setUint16(32,count*2,true);
  view.setUint16(34,16,true);write(36,"data");view.setUint32(40,n*count*2,true);
  let offset=44;
  for(let i=0;i<n;i++)for(let c=0;c<count;c++){
    const sample=clamp(channels[c][i],-1,1);
    view.setInt16(offset,sample<0?Math.round(sample*32768):Math.round(sample*32767),true);
    offset+=2;
  }
  return new Blob([ab],{type:"audio/wav"});
}
controls.download.addEventListener("click",()=>{
  if(!state.offline)return;
  const mixed=state.offline.map((ch,i)=>mixWet(state.dry[i],ch,settings().wet));
  const url=URL.createObjectURL(makeWav(mixed,state.decoded.sampleRate));
  const el=document.createElement("a");el.href=url;el.download=state.name+"-frequency-warp.wav";
  document.body.append(el);el.click();el.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
});
// Settings are part of the same live parameter model as the front-panel knobs.
// Modal entry/exit lives in the minimal, separately loaded entry-controls.js.
// It remains available even when a Rust/DSP module import fails.
$("#settings-reset").addEventListener("click",()=>{
  const defaults={
    low:"200",high:"974",curvature:"1",invert:"0",wet:"1","axis-shift":"0",
    engine:"1",mode:"reciprocal",outside:"pass",quality:"eco",
    overlap:"4","zero-reflect":"100","zero-decay":"0","harmonic-count":"5","decimal-digits":"3","graph-log":"0","a-band":"1","a-quality":"0"
  };
  state.precise=Object.create(null);
  lowUnitControl.reset();
  highUnitControl.reset();
  pivotUnitControl.reset();
  aMinUnitControl.reset();
  slopeUnitControl.reset();
  resetHarmonicControls();
  // Reference sine is an independent monitor: leave its frequency/playback
  // alone, but restore the default ON snap preference of its unit control.
  sineUnitControl?.setSnapEnabled(true);
  for(const [id,value] of Object.entries(defaults))$("#"+id).value=value;
  $("#ring-enabled").checked=false;$("#rational-enabled").checked=false;
  $("#carrier-link").checked=false;
  $("#harmonic-pivot-link").checked=false;
  $("#pivot-link-target").value="H";
  restoreRationalAfterUnlink();
  $("#pivot-follow-low").checked=false;
  $("#axis-shift-unit").value="coordinate";
  linkFeedback("");
  $("#engine-auto").checked=false;
  $("#a-reverb").value="0";
  $("#a-reverb-value").value="0";$("#a-band-value").value="1";$("#a-quality-value").value="0";
  $("#crusher-enabled").checked=false;
  $("#crusher-bits").value="8";$("#crusher-hold").value="880";
  $("#crusher-bits-value").value="8";
  $("#crusher-hold-value").value="12000";
  labels();tuneWet();updateParams("settings-reset");updateEngineInfo();
  // Controls resetting is not proof that Rust/WASM has acknowledged them.
  // Preserve any validation error and wait for the latest revision's ACK.
  const phase=state.player?.feedback?.current?.phase;
  if(!state.player)
    message("操作値を初期値へ戻しました。再生位置は保持されます。");
  else if(state.player.directDry)
    message("操作値を初期値へ戻しました。原音は再生中（変換DSP未使用）です。");
  else if(phase==="pending"||phase==="rebuilding")
    message("操作値を初期値へ戻しました。音声への反映確認中…再生位置は保持されます。");
});
function showTab(tab){
  const math=tab==="math";
  // Keep graph and 3-harmonic summary visible when the full formula panel is open.
  $("#view-map").hidden=false;$("#view-math").hidden=!math;
  $("#tab-map").setAttribute("aria-selected",String(!math));
  $("#tab-math").setAttribute("aria-selected",String(math));
  $("#tab-map").tabIndex=math?-1:0;
  $("#tab-math").tabIndex=math?0:-1;
  requestAnimationFrame(drawCurve);
}
$("#tab-map").addEventListener("click",()=>showTab("map"));
$("#tab-math").addEventListener("click",()=>showTab("math"));
$("#mini-expand").addEventListener("click",()=>showTab("math"));
for(const [node,tab] of [["#tab-map","map"],["#tab-math","math"]]){
  $(node).addEventListener("keydown",e=>{
    if(e.key!=="ArrowLeft"&&e.key!=="ArrowRight")return;
    e.preventDefault();const next=tab==="map"?"math":"map";
    showTab(next);$("#tab-"+next).focus();
  });
}
// WebAudio reference sine is a monitoring aid, not a competing DSP engine.
const NOTE_NAMES=["C","C♯","D","D♯","E","F","F♯","G","G♯","A","A♯","B"];
const sineHzAtMidi=midi=>440*2**((midi-69)/12);
const sineMidiAtHz=hz=>69+12*Math.log2(hz/440);
sineUnitControl=mountFrequencyUnitField({
  descriptor:defineParameter({
    id:"sine-hz",min:sineHzAtMidi(36),max:sineHzAtMidi(96),
    defaultValue:440,units:["hz","note","percent"],
    rail:{toPosition:hz=>(sineMidiAtHz(hz)-36)/60,
          fromPosition:t=>sineHzAtMidi(36+60*t)},
    digits:3,
    snap:{unit:"note",mode:"step",step:1,thresholdPx:6,during:["slider"]}
  }),
  field:$("#sine-hz"),select:$("#sine-unit"),
  slider:$("#sine-pitch"),railRoot:$("#sine-pitch"),
  getDigits:displayDigits,initialValue:440,
  onValueChange:()=>updateSineLabel()
});
const sinePitch=()=>sineMidiAtHz(sineUnitControl.value);
const sineFrequency=()=>sineUnitControl.value;
function updateSineLabel(){
  const value=sinePitch(),nearest=Math.round(value);
  const note=NOTE_NAMES[((nearest%12)+12)%12]+(Math.floor(nearest/12)-1);
  // Only the visible cents readout is integer; the oscillator stays Float64.
  const cents=Math.round((value-nearest)*100);
  $("#sine-note").textContent=note;
  showNumber("sine-cent",cents);
  showNumber("sine-hz",sineFrequency());
  if(state.sine&&state.ctx)state.sine.osc.frequency.setTargetAtTime(sineFrequency(),state.ctx.currentTime,.012);
}
function stopSine(){
  const sine=state.sine;state.sine=null;
  if(!sine)return;
  try{sine.osc.stop();sine.osc.disconnect();sine.gain.disconnect();}catch{}
}
// The reference oscillator, MIDI rail and cents field are views of exactly
// one canonical Hz value. MIDI's .01 source step remains a coarse gesture.
$("#sine-pitch").addEventListener("input",()=>sineUnitControl.fromSlider());
$("#sine-cent").addEventListener("input",()=>{
  if($("#sine-cent").value==="")return;
  const cents=clamp(Number($("#sine-cent").value),-50,50);
  if(!Number.isFinite(cents))return;
  const root=Math.round(sinePitch());
  const pitch=clamp(root+cents/100,36,96);
  sineUnitControl.setCanonical(sineHzAtMidi(pitch));
  updateSineLabel();
});
$("#sine-cent").addEventListener("focus",()=>{$("#sine-cent").value=String(Math.round((sinePitch()-Math.round(sinePitch()))*100));});
$("#sine-cent").addEventListener("blur",()=>showNumber("sine-cent",Math.round((sinePitch()-Math.round(sinePitch()))*100)));
$("#sine-volume").addEventListener("input",()=>{
  const v=Number($("#sine-volume").value);
  $("#sine-volume-value").textContent=v+"%";
  if(state.sine&&state.ctx)state.sine.gain.gain.setTargetAtTime(v/100*.32,state.ctx.currentTime,.012);
});
$("#sine-enabled").addEventListener("change",async()=>{
  if(!$("#sine-enabled").checked){stopSine();return;}
  try{
    const ctx=await context();
    if(!$("#sine-enabled").checked)return;
    stopSine();
    const osc=ctx.createOscillator(),gain=ctx.createGain();
    osc.type="sine";osc.frequency.value=sineFrequency();
    gain.gain.value=Number($("#sine-volume").value)/100*.32;
    osc.connect(gain);gain.connect(ctx.destination);
    osc.start();state.sine={osc,gain};updateSineLabel();
  }catch(error){
    stopSine();$("#sine-enabled").checked=false;
    message("補助サイン波の起動失敗: "+error.message,"error");
  }
});
window.addEventListener("pagehide",stopSine);
updateSineLabel();
$("#harmonic-pivot-link").addEventListener("change",()=>{
  if(isHarmonicPivotLinked()){
    // This is now an explicitly labelled audible link, not a decorative
    // H→P constraint with an unrelated silent rational stage.
    rationalEnabledByLink=!$("#rational-enabled").checked;
    $("#rational-enabled").checked=true;
    syncHarmonicToPivot();
  }else{
    restoreRationalAfterUnlink();
    linkFeedback("");
  }
  updateParams("harmonic-pivot-link");updateEngineInfo();
});
$("#pivot-link-target").addEventListener("change",()=>{
  if(isHarmonicPivotLinked())syncHarmonicToPivot();
  updateParams("pivot-link-target");updateEngineInfo();
});
attachHarmonicPanel(id=>{
  if(isHarmonicPivotLinked()&&["fundamental","denominator","pitch-ratio"].includes(id)){
    syncHarmonicToPivot();
  }else if(["fundamental","denominator","pitch-ratio"].includes(id)){
    linkFeedback("");
  }
  updateParams(id);updateEngineInfo();
},foldPoint,axisMarker,settings);
labels();drawCurve();updateEngineInfo();refreshPlayhead();
ensureSharedCore().catch(()=>{});
// Set only after all interactive controls have registered successfully.
document.documentElement.dataset.fwBoot="ready";

/** Audio Lab controls: imported frequency-warp-vst transport and Rust DSP own
 * live playback. JS phase-vocoder / WSOLA / dual / AM are separately rendered
 * on demand, never claimed to be real-time or physically identifiable.
 */
const labModel=$("#lab-model");
labModel.value=lab.mode;
const labShort=$("#lab-short"),labLong=$("#lab-long"),labWindows=$("#lab-windows"),labStatus=$("#lab-status"),labIndividual=$("#lab-individual-periods");
const labPeriod=$("#lab-period-cycles"),labPeriodField=$("#lab-period-cycles-field");
const labShortValue=$("#lab-short-value"),labLongValue=$("#lab-long-value"),
  labWindowsValue=$("#lab-windows-value"),labPeriodValue=$("#lab-period-cycles-value");
// One window readout projection for both accepted settings and rail input.
// Hidden outputs remain for the inherited/legacy compatibility contract.
function renderLabWindowValues(short,long,windows,period){
  for(const [slider,input,value,unit] of [
    [labShort,labShortValue,short," samples"],
    [labLong,labLongValue,long," samples"],
    [labWindows,labWindowsValue,windows," 窓"],
    [labPeriod,labPeriodValue,period,"周期"]
  ]){
    input.disabled=slider.disabled;
    syncInlineNumber(input,value);
    const output=$("#"+slider.id+"-output"),label=String(value)+unit;
    if(output.textContent!==label)output.textContent=label;
  }
}
const selectedPeriodCycles=()=>2**Number(labPeriod.value);
function labStatusText(text){labStatus.textContent=text;}
function labSettingsPending(applied){
  return Boolean(applied&&(
    applied.mode!==lab.mode||applied.speed!==lab.speed||
    applied.semitones!==lab.semitones||applied.individual!==lab.individual||
    applied.fftSize!==lab.fftSize||applied.shortFftSize!==lab.shortFftSize||
    applied.longFftSize!==lab.longFftSize||
    applied.referenceWindows!==lab.referenceWindows||
    applied.periodCycles!==lab.periodCycles));
}
function labRefresh(){
  labPeriodField.hidden=!lab.individual||isPCMModel(lab.mode);
  labPeriod.disabled=!lab.individual||isPCMModel(lab.mode);
  // The PV+period-joint research combination remains selectable; it uses
  // the old Worker, not the signed realtime PV processor.
  labIndividual.disabled=["spectral","granular"].includes(lab.mode);
  // Model selection is independent from the frequency-specific window option.
  labModel.disabled=false;
  labModel.querySelector('option[value="live"]').disabled=lab.individual;
  labShort.disabled=!["wsola","dual"].includes(lab.mode);
  // Native Dual has TWO meaningful DSP windows, unlike native PV/WSOLA.
  labLong.disabled=lab.mode==="wsola"||
    (isPCMModel(lab.mode)&&lab.mode!=="dual"&&lab.mode!=="live");
  labWindows.disabled=lab.mode==="live"||isPCMModel(lab.mode)||lab.individual;
  labLong.max=lab.mode==="live"?"12":"13";
  renderLabWindowValues(lab.shortFftSize,lab.longFftSize,
    lab.referenceWindows,lab.periodCycles);
  $("#lab-window-note").textContent=lab.mode==="spectral"?
    "窓サイズと個別波長設定は使いません。":
    lab.mode==="pv"&&!lab.individual?
    "個別波長ON時は先読みWorkerへ切り替わります。":
    lab.mode==="am"&&!lab.individual?
    "個別波長ON時は先読みWorkerへ切り替わります。":
    lab.mode==="wsola"&&!lab.individual?
    "短窓を使います。個別波長ON時は先読みWorkerへ切り替わります。":
    lab.mode==="dual"&&!lab.individual?
    "短窓は打音、長窓は持続音に使います。":
    lab.mode==="granular"?
    "FFT・個別波長の設定は使いません。":
    lab.individual?
    "周波数別に部分音と残差を推定します。":
    lab.mode==="dual"?
    "短窓は打音、長窓は持続音に使います。":
    lab.mode==="wsola"?"短窓を使います。":
    lab.mode==="live"?"部分音と残差を合成します。":
    "長窓を使います。";
  const notes={
    spectral:"周波数ごとの位相を保って伸縮します。",
    granular:"波形片を重ねる比較用モデルです。",
    live:"Rust/WASMで部分音と残差を再合成します。",
    pv:"位相関係を保って伸縮します。",
    wsola:"波形の似た位置をつないで伸縮します。",
    dual:"短窓WSOLAで打音、長窓PVで持続音を処理します。",
    am:"PVに音量包絡を反映します。",
    "period-joint":"周波数別の部分音を推定し、残差と合わせて再生します。"
  };
  $("#lab-model-description").textContent=lab.individual&&!isPCMModel(lab.mode)?
    "個別波長（"+lab.periodCycles+"周期）＋"+lab.mode.toUpperCase()+"：共通部分音を個別波長で再合成し、残差を選択モデルで処理します。部分音・残差の帰属は推定であり、完全な音源分離は保証しません。":
    notes[lab.mode];
  const cap=primaryModelCapability(lab.mode,granular.speed,
    {individual:lab.individual});
  $("#lab-model-compatibility").textContent=cap.signed?"":
    cap.sampleAB?"Worker: 正方向0.5〜2倍 · A/B対応 · 即時スクラブは未対応":
      (cap.reason||"Workerは正方向0.5〜2倍です。");
  if(!state.player?.labStream)labStatusText(!cap.supported?
    "未適用: "+cap.reason:lab.mode==="live"?
    "Rust/WASMの部分音処理 · 選択時に主再生へ適用":
    isPCMModel(lab.mode)?lab.mode.toUpperCase()+" · 主再生・選択モデル一致":
    (lab.individual?"個別波長＋":"")+lab.mode.toUpperCase()+" · 自動先読み処理。実音切替はバッファ待ちあり");
}
function labInvalidate(){lab.job++;lab.worker?.terminate();lab.worker=null;lab.processed=null;}
let modelSelectionEpoch=0;
async function labSettingsChanged(changedControl=null){
  const ticket=++modelSelectionEpoch;
  const previous=lab.mode,previousIndividual=lab.individual;
  const previousSpeed=lab.speed,previousSemi=lab.semitones;
  const previousShort=lab.shortFftSize,previousLong=lab.longFftSize;
  const currentTime=playPosition();
  const nextIndividual=labIndividual.checked;
  let nextMode=labModel.value;
  if(nextIndividual&&nextMode==="live"){
    nextMode="pv";labModel.value="pv";
    message("Rust/WASMは個別波長窓に非対応のため、PV＋個別波長を選択しました。","warning");
  }
  const nextSpeed=granular.speed,nextSemi=granular.pitch;
  let nextShort=2**Number(labShort.value),nextLong=2**Number(labLong.value);
  const nextWindows=Number(labWindows.value),nextCycles=selectedPeriodCycles();
  if(nextMode==="dual"&&nextShort>=nextLong){
    if(changedControl===labShort||document.activeElement===labShort||document.activeElement===labShortValue)nextLong=Math.min(8192,nextShort*2);
    else nextShort=Math.max(256,nextLong/2);
    labShort.value=String(Math.log2(nextShort));
    labLong.value=String(Math.log2(nextLong));
  }
  if(nextMode==="live"&&nextLong>4096){nextLong=4096;labLong.value="12";}
  if(nextMode===lab.mode&&nextSpeed===lab.speed&&nextSemi===lab.semitones&&
     nextShort===lab.shortFftSize&&nextLong===lab.longFftSize&&
     nextWindows===lab.referenceWindows&&nextCycles===lab.periodCycles&&
     nextIndividual===lab.individual){labRefresh();return;}
  const capability=primaryModelCapability(nextMode,nextSpeed,
    {individual:nextIndividual});
  lab.mode=nextMode;lab.speed=nextSpeed;lab.semitones=nextSemi;
  lab.shortFftSize=nextShort;lab.longFftSize=nextLong;
  lab.fftSize=Math.min(4096,nextLong);
  lab.referenceWindows=nextWindows;lab.periodCycles=nextCycles;
  // A disabled model-incompatible checkbox is not an active DSP request.
  // Retain the checkbox setting as a draft for later compatible models.
  lab.individual=nextIndividual&&!isPCMModel(nextMode,nextIndividual);
  if(lab.individual&&granular.linked){
    granular.linked=false;
    const prior=state.player;
    if(prior?.rawPCM&&prior.granular)
      void prior.pcmBridge.setRateLinked(false).catch(error=>{
        if(state.player===prior)message("連動解除の反映失敗: "+error.message,"error");
      });
    message("個別波長処理を選択したため速度・音程の連動を解除しました。","warning");
  }
  refreshGranular();
  $("#quality").value=lab.fftSize===1024?"eco":lab.fftSize===2048?"standard":"high";
  labInvalidate();
  labRefresh();
  if(!capability.supported){
    // A pending model request must not destroy the last-good audio stream.
    // Keep the requested canonical speed and model; do not silently start a
    // different DSP or claim that an unsupported render was applied.
    const player=state.player;
    const playing=Boolean(player&&player.mode!=="dry");
    const transport=transportFromPlayer({paused:player?.paused===true,
      active:playing});
    const active=state.player?.labStream?(state.player.appliedLabMode||previous):
      state.player?.labRealtime?"live":
      state.player?.rawPCM&&state.player.granular?
        (state.player.appliedLabMode||"granular"):previous;
    const explanation="この処理モデルは現在の指定速度にまだ対応していません。"+
      "指定値とモデル選択は保持します。"+(playing?
      "再生中の"+active+"を維持し、モデル切替は保留しています。":"");
    setPlayerProcessingStatus("unsupported",{
      transport,model:nextMode,
      individual:lab.individual,speed:nextSpeed,pitch:nextSemi});
    setPlayerProcessingDetail("モデル未対応: "+capability.reason);
    labStatusText("適用待ち: "+explanation);
    message(explanation,"warning");
    return;
  }
  const player=state.player;
  const activePlayer=Boolean(player&&player.mode!=="dry");
  setPlayerProcessingStatus(activePlayer?"pending":"ready",{
    transport:activePlayer?"playing":undefined,model:nextMode,
    individual:lab.individual,speed:nextSpeed,pitch:nextSemi});
  if(!activePlayer&&player?.mode==="dry")
    setPlayerProcessingStatus("ready",{transport:"playing",model:nextMode,
      individual:lab.individual,speed:nextSpeed,pitch:nextSemi});
  if(player&&player.mode!=="dry"){
    if(player.labStream&&!isPCMModel(nextMode,nextIndividual)){
      const nextConfig=Object.freeze({mode:nextMode,speed:nextSpeed,
        semitones:nextSemi,individual:nextIndividual,fftSize:lab.fftSize,
        shortFftSize:nextShort,longFftSize:nextLong,
        referenceWindows:nextWindows,periodCycles:nextCycles});
      await player.stream.updateSettings({
        frame:Math.max(0,Math.min(sourceFrames()-1,
          Math.round(currentTime*state.decoded.sampleRate))),
        speed:nextSpeed,semitones:nextSemi,
        model:nextIndividual?"period-joint":nextMode,
        jointBackend:nextIndividual?nextMode:null,
        fftSize:nextConfig.fftSize,shortFftSize:nextShort,
        longFftSize:nextLong,referenceWindows:nextWindows,
        periodCycles:nextCycles
      });
      if(ticket!==modelSelectionEpoch||state.player!==player)return;
      player.appliedConfig=nextConfig;player.appliedLabMode=nextMode;
      player.sourceTimeRate=nextSpeed;player.offset=currentTime;
      setPlayerProcessingStatus("applied",{transport:"playing",model:nextMode,
        individual:lab.individual,speed:nextSpeed,pitch:nextSemi});
    }else if(previous!==nextMode||
       (nextMode==="wsola"&&!nextIndividual&&previousShort!==nextShort)||
       (nextMode==="dual"&&!nextIndividual&&
         (previousShort!==nextShort||previousLong!==nextLong))||
       (nextMode==="live"&&!previousIndividual&&!lab.individual&&
         previousLong!==nextLong)||
       (isPCMModel(nextMode,nextIndividual)&&!player.rawPCM)||
       (!isPCMModel(nextMode,nextIndividual)&&player.rawPCM)){
      const wasPaused=Boolean(player.paused);
      if(!wasPaused&&!player.initializing&&player.mode==="player"&&player.rawPCM&&
         isPCMModel(nextMode,nextIndividual)&&isPCMModel(player.pcmBridge.processingMode)){
        try{
          const config={wsolaWindowFrames:nextShort,dualShortFrames:nextShort,dualLongFrames:nextLong};
          if(nextMode==="live"){
            config.rustSettings=settings();
            config.wasmModule=await WebAssembly.compile(await ensureSharedCore());
          }
          if(ticket!==modelSelectionEpoch||state.player!==player)return;
          await player.pcmBridge.switchModel(nextMode,config);
        }catch(error){
          if(ticket!==modelSelectionEpoch||state.player!==player)return;
          setPlayerProcessingStatus("failed",{transport:"playing",model:nextMode});
          message("モデル切替に失敗しました。現在の再生を維持しています: "+error.message,"error");
        }
        return;
      }
      await stop();
      if(ticket!==modelSelectionEpoch)return;
      state.seek=currentTime;
      if(wasPaused){
        // Model selection is not a Play action. Retire the paused old
        // backend but keep the exact stopped cursor; the explicit next Play
        // initializes the selected backend from this position.
        setPlayerProcessingStatus("ready",{transport:"paused",model:nextMode,
          individual:lab.individual,speed:nextSpeed,pitch:nextSemi});
        indicator("一時停止中 · 再生位置と設定を保持");
        refreshStatusSeek();
        return;
      }
      void play(isPCMModel(nextMode,nextIndividual)?"player":"wet",currentTime);
    }else if(nextMode==="live"&&previous==="live"&&!previousIndividual&&
             !lab.individual&&player.rawPCM&&player.pcmBridge){
      if(nextSpeed!==previousSpeed)await player.pcmBridge.setSpeed(nextSpeed);
      if(ticket!==modelSelectionEpoch||state.player!==player)return;
      if(nextSemi!==previousSemi)await player.pcmBridge.setPitch(nextSemi);
    }else if(nextMode==="live"&&previous==="live"&&!previousIndividual&&
             !lab.individual&&player.labRealtime){
      const p=player;p.offset=currentTime;p.at=state.ctx.currentTime;
      p.sourceTimeRate=lab.speed;
      p.appliedSpeed=lab.speed;
      p.source?.playbackRate.setValueAtTime(lab.speed,state.ctx.currentTime);
      updateParams("lab");
      setPlayerProcessingStatus("applied",{transport:"playing",model:nextMode,
        individual:lab.individual,speed:nextSpeed,pitch:nextSemi});
    }else if(!isPCMModel(nextMode,nextIndividual)){
      await stop();
      if(ticket!==modelSelectionEpoch)return;
      state.seek=currentTime;void play("wet",currentTime);
    }
  }
  if(hasAudioSource()&&lab.mode==="live"&&!state.player)updateParams("lab");
}
[labModel,labShort,labLong,labWindows,labIndividual,labPeriod]
  .forEach(node=>node.addEventListener("change",()=>void labSettingsChanged(node)));
function liveSliderValue(){
  const short=2**Number(labShort.value),long=2**Number(labLong.value),
    windows=Number(labWindows.value),period=selectedPeriodCycles();
  renderLabWindowValues(short,long,windows,period);
}
[labShort,labLong,labWindows,labPeriod].forEach(node=>node.addEventListener("input",liveSliderValue));
[labShort,labLong,labWindows,labPeriod].forEach(node=>mountInlineRangeStepper(node));
for(const [input,slider,allowed,toSlider] of [
  [labShortValue,labShort,[256,512,1024,2048],value=>Math.log2(value)],
  [labLongValue,labLong,[1024,2048,4096,8192],value=>Math.log2(value)],
  [labWindowsValue,labWindows,[2,4,6,8,10,12,14,16],value=>value],
  [labPeriodValue,labPeriod,[.5,1,2,4,8,16,32],value=>Math.log2(value)]
]){
  input.addEventListener("change",()=>{
    if(input.disabled)return;
    const value=Number(input.value);
    if(input.value.trim()===""||!allowed.includes(value)){
      input.setCustomValidity("指定可能な値: "+allowed.join(", "));
      input.reportValidity();return;
    }
    input.setCustomValidity("");
    slider.value=String(toSlider(value));
    liveSliderValue();
    void labSettingsChanged(slider);
  });
}
async function startModelPlayback(offset=null,appliedOverride=null){
  // A seek must not replace the active Worker config with a requested but
  // unapplied model/speed. Capture the actual renderer settings at launch.
  const applied=appliedOverride||Object.freeze({
    mode:lab.mode,speed:lab.speed,semitones:lab.semitones,
    individual:lab.individual,fftSize:lab.fftSize,
    shortFftSize:lab.shortFftSize,longFftSize:lab.longFftSize,
    referenceWindows:lab.referenceWindows,periodCycles:lab.periodCycles
  });
  const pending=labSettingsPending(applied);
  setPlayerProcessingStatus("pending",{transport:"playing"});
  const where=clamp(offset??(state.player?playPosition():state.seek),0,Math.max(0,duration()-.001));
  if(state.player)await stop();
  // Native AudioContext (and original file decoder/transport) is inherited;
  // only the streaming model renderer is added.
  const epoch=++state.transportEpoch;
  const ctx=await context();
  if(epoch!==state.transportEpoch)return;
  state.seek=where;
  if(!pending)labStatusText((applied.individual?"個別波長＋":"")+
    applied.mode.toUpperCase()+" · 再生位置から先読み処理を開始…");
  let player;
  try{
    const stream=await createModelStream({
      ctx,source:state.source,sourceChannels:state.dry,
      sampleRate:state.decoded.sampleRate,
      speed:applied.speed,semitones:applied.semitones,
      model:applied.individual?"period-joint":applied.mode,
      jointBackend:applied.individual?applied.mode:null,
      fftSize:applied.fftSize,shortFftSize:applied.shortFftSize,
      longFftSize:applied.longFftSize,referenceWindows:applied.referenceWindows,
      periodCycles:applied.periodCycles,startSeconds:where,outputPreference,
      loopStartFrame:ab.a,
      loopEndFrame:ab.b||sourceFrames(),
      loopEnabled:ab.enabled,
      onStatus:text=>{
        if(state.player!==player)return;
        setPlayerProcessingDetail(text);
      },
      onStarted:at=>{
        if(state.player!==player)return;
        player.at=at;controls.stop.disabled=false;
        const selectedCapability=primaryModelCapability(lab.mode,lab.speed,
          {individual:lab.individual});
        setPlayerProcessingStatus(phaseForModelStart({
          supported:selectedCapability.supported,
          settingsPending:labSettingsPending(applied)
        }),{transport:"playing",model:lab.mode,individual:lab.individual,
          speed:lab.speed,pitch:lab.semitones});
        indicator("モデル再生中 · "+(applied.individual?"個別波長＋":"")+
          applied.mode.toUpperCase()+" · 自動先読み"+
          (labSettingsPending(player.appliedConfig)?
            "（新しいモデル設定は適用待ち）":""));
        message("選択モデルを順次処理して再生中。全曲の計算は不要です。");
      },
      onFailure:error=>{
        if(state.player!==player)return;
        labStatusText("モデル処理失敗: "+error);
        const resume=playPosition();
        const recoveryConfig=player.appliedConfig||applied;
        void recoverPlaybackAfterFailure({player,mode:"worker",frame:resume,
          reason:error,restart:()=>startModelPlayback(resume,recoveryConfig)});
      }
    });
    if(epoch!==state.transportEpoch){stream.stop();return;}
    player={labStream:true,stream,mode:"wet",appliedLabMode:applied.mode,
      appliedConfig:applied,offset:where,at:ctx.currentTime,
      sourceTimeRate:applied.speed,master:stream.master,outputLevel:stream.outputLevel,
      acceptedLoop:{a:ab.a,b:ab.b||sourceFrames(),
        enabled:ab.enabled}};
    state.player=player;player.outputLevel.set(outputPreference);controls.stop.disabled=false;
    refreshAB();
    setMainTransportIcon("stop","選択した処理モデルを停止");
    mediaStatus(true);stream.start();player.playRequested=true;refreshPlayhead();
  }catch(error){
    labStatusText("処理開始失敗: "+error.message);
    if(state.player===player)await stop();
    setPlayerProcessingStatus("failed",{transport:"stopped",model:applied.mode,
      individual:applied.individual,speed:applied.speed,pitch:applied.semitones});
    setPlayerProcessingDetail("Workerモデル開始失敗: "+error.message);
  }
}
labRefresh();
setPlayerProcessingStatus("ready",{transport:"stopped"});
