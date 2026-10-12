import { useEffect, useRef, useState } from 'react';

export type AvatarState = 'idle' | 'thinking' | 'working' | 'done';
const states: AvatarState[] = ['idle', 'thinking', 'working', 'done'];
const labels: Record<AvatarState, string> = { idle: '喝咖啡待机', thinking: '正在思考', working: '正在工作', done: '工作完成' };

export function Avatar({ small = false, state = 'idle' }: { small?: boolean; state?: AvatarState }) {
  const [shown, setShown] = useState<AvatarState>(state);
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const loaded = useRef(new Set<AvatarState>());
  const videos = useRef(new Map<AvatarState, HTMLVideoElement>());
  useEffect(() => {
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(preference.matches);
    preference.addEventListener('change', update);
    return () => preference.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (loaded.current.has(state) || reducedMotion) setShown(state);
  }, [state, reducedMotion]);
  useEffect(() => {
    for (const [name, video] of videos.current) {
      if (name === shown && !reducedMotion) {
        video.currentTime = 0;
        void video.play().catch(() => { /* Poster remains visible if autoplay is unavailable. */ });
      }
      else video.pause();
    }
  }, [shown, reducedMotion]);
  return <div className={`assistant-avatar ${small ? 'small' : ''}`} role="img" aria-label={labels[shown]} data-avatar-state={shown}>
    {states.map(name => <div key={name} className={`avatar-scene ${name === shown ? 'visible' : ''}`} aria-hidden="true">
      <img src={`/avatars/${name}.png`} alt="" />
      <video ref={video => { if (video) videos.current.set(name, video); else videos.current.delete(name); }}
        onError={() => { loaded.current.add(name); if (name === state) setShown(name); }}
        src={`/avatars/${name}.mp4`} poster={`/avatars/${name}.png`} muted loop playsInline preload="auto"
        onLoadedData={() => {
          loaded.current.add(name);
          if (name === state) { setShown(name); if (!reducedMotion) void videos.current.get(name)?.play().catch(() => {}); }
        }} />
    </div>)}
  </div>;
}
