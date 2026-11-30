// Extracted unchanged arithmetic from source-spectral.mjs. The internal
// transform assumes preallocated equal power-of-two buffers; validated
// factories own shape checks, not the realtime inner loop.
const TAU=2*Math.PI;
export function spectralHannWindow(N){
  const win=new Float64Array(N);
  for(let i=0;i<N;i++)win[i]=.5-.5*Math.cos(TAU*(i+.5)/N);
  return win;
}
// In-place FFT. No per-frame objects/arrays and no allocations on the
// realtime callback, even when source time is held at 0x.
export function fftInPlace(re,im,inverse=false){
  const N=re.length;
  for(let i=1,j=0;i<N;i++){
    let bit=N>>1;
    for(;j&bit;bit>>=1)j^=bit;
    j^=bit;
    if(i<j){let t=re[i];re[i]=re[j];re[j]=t;
      t=im[i];im[i]=im[j];im[j]=t;}
  }
  for(let size=2;size<=N;size*=2){
    const ar=Math.cos(TAU/size),ai=(inverse?1:-1)*Math.sin(TAU/size);
    for(let start=0;start<N;start+=size){
      let wr=1,wi=0;
      for(let j=0;j<size/2;j++){
        const a=start+j,b=a+size/2;
        const br=re[b]*wr-im[b]*wi,bi=re[b]*wi+im[b]*wr;
        const ur=re[a],ui=im[a];
        re[a]=ur+br;im[a]=ui+bi;
        re[b]=ur-br;im[b]=ui-bi;
        const nr=wr*ar-wi*ai;
        wi=wr*ai+wi*ar;wr=nr;
      }
    }
  }
  if(inverse)for(let i=0;i<N;i++){re[i]/=N;im[i]/=N;}
}
