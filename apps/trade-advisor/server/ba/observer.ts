/** Merge token-level projections; terminal events flush immediately. */
export function projectionObserver(observe:()=>void,delay=100){
  let timer:ReturnType<typeof setTimeout>|undefined,disposed=false;
  const cancel=()=>{if(timer!==undefined)clearTimeout(timer);timer=undefined;};
  return {
    schedule(){if(disposed||timer!==undefined)return;timer=setTimeout(()=>{timer=undefined;if(!disposed)observe();},delay);},
    flush(){cancel();if(!disposed)observe();},
    dispose(){disposed=true;cancel();},
  };
}
