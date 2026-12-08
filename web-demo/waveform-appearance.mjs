// ATF-specific Canvas appearance, independent of PCM and transport.
export const WAVEFORM_APPEARANCE_FIELDS=Object.freeze([
  ["left","L 波形","#75d9c5"],["right","R 波形","#8fb8ff"],
  ["overviewSignal","概要・統合波形","#4ed2b2"],
  ["background","詳細波形背景","#0a1e27"],["overviewBackground","概要波形背景","#0a1c20"],
  ["outside","音源外背景","#07151c"],["minorGrid","補助点線","#33595f73"],
  ["majorGrid","主目盛線","#33595f99"],["zeroGrid","中央線","#33595f"],
  ["label","目盛文字","#ffffff"],["unavailable","未取得表示","#b6a783"],
  ["selection","A/B区間（有効）","#447d6b38"],["selectionInactive","A/B区間（無効）","#8b9e9c18"],
  ["marker","目印","#c69cffb0"]
].map(Object.freeze));
export const DEFAULT_WAVEFORM_APPEARANCE=Object.freeze(Object.fromEntries(
  WAVEFORM_APPEARANCE_FIELDS.map(([key,,value])=>[key,value])));
export const WAVEFORM_APPEARANCE_KEY="audio-lab:waveform-appearance:v1";
export function normalizeWaveformAppearance(value){
  return Object.fromEntries(WAVEFORM_APPEARANCE_FIELDS.map(([key,,fallback])=>{
    const v=value?.[key];
    return [key,typeof v==="string"&&/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(v)?v.toLowerCase():fallback];
  }));
}
let current=DEFAULT_WAVEFORM_APPEARANCE;
try{current=Object.freeze(normalizeWaveformAppearance(JSON.parse(globalThis.localStorage?.getItem(WAVEFORM_APPEARANCE_KEY)??"null")));}catch{}
export function getWaveformAppearance(){return current;}
export function setWaveformAppearance(value,{persist=true}={}){
  const next=normalizeWaveformAppearance(value);
  const changed=WAVEFORM_APPEARANCE_FIELDS.some(([key])=>next[key]!==current[key]);
  if(changed)current=Object.freeze(next);
  if(persist)try{globalThis.localStorage?.setItem(WAVEFORM_APPEARANCE_KEY,JSON.stringify(current));}catch{}
  if(changed&&typeof window!=="undefined")
    window.dispatchEvent(new CustomEvent("atf:waveform-appearance"));
  return current;
}
export function waveformChannelColor(index){return index===1?current.right:current.left;}
