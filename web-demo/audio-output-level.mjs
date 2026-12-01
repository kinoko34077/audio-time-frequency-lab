/** Shared, bounded listening-level policy for WebAudio output consumers.
 * Does not own source/DSP, route selection or temporary protective fades.
 * Consumers connect this node once, before any separate protection stage.
 */
export function validateOutputLevel(value){
  if(!value||!Number.isInteger(value.volume)||value.volume<0||value.volume>100||
     typeof value.muted!=="boolean")throw RangeError("invalid output level");
  return {volume:value.volume,muted:value.muted};
}
export function effectiveOutputGain(value){
  const level=validateOutputLevel(value);
  return level.muted?0:level.volume/100;
}
export function createAudioOutputLevel(context,initial={volume:100,muted:false}){
  let target=effectiveOutputGain(initial);
  const node=context.createGain();
  node.gain.value=target;
  return Object.freeze({node,set(value){
    const next=effectiveOutputGain(value);
    if(next===target)return false;
    target=next;
    const now=context.currentTime;
    node.gain.cancelScheduledValues(now);
    node.gain.setTargetAtTime(next,now,.012);
    return true;
  }});
}
