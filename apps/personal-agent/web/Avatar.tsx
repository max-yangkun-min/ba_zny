import { useEffect, useRef, useState } from 'react';

export type AvatarState = 'idle' | 'thinking' | 'working' | 'done';
const states: AvatarState[] = ['idle', 'thinking', 'working', 'done'];
const labels: Record<AvatarState, string> = { idle: '喝咖啡待机', thinking: '正在思考', working: '正在工作', done: '工作完成' };

export function Avatar({ small = false, state = 'idle' }: { small?: boolean; state?: AvatarState }) {
  const shown = state;
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => { const update = () => setVisible(document.visibilityState !== 'hidden'); document.addEventListener('visibilitychange', update); return () => document.removeEventListener('visibilitychange', update); }, []);
  const loaded = useRef(new Set<AvatarState>());
  const videos = useRef(new Map<AvatarState, HTMLVideoElement>());
  useEffect(() => {
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(preference.matches);
    preference.addEventListener('change', update);
    return () => preference.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    for (const [name, video] of videos.current) {
      if (name === shown && !reducedMotion && visible) {
        video.currentTime = 0;
        void video.play().catch(() => { /* Poster remains visible if autoplay is unavailable. */ });
      }
      else video.pause();
    }
  }, [shown, reducedMotion, visible]);
  return <div className={`assistant-avatar ${small ? 'small' : ''}`} role="img" aria-label={labels[shown]} data-avatar-state={shown}>
    {states.map(name => <div key={name} className={`avatar-scene ${name === shown ? 'visible' : ''}`} aria-hidden="true">
      <img src={`/avatars/${name}.png`} alt="" />
      <video ref={video => { if (video) videos.current.set(name, video); else videos.current.delete(name); }}
        onError={() => { loaded.current.add(name); }}
        src={!reducedMotion && (name === state || loaded.current.has(name)) ? `/avatars/${name}.mp4` : undefined} poster={`/avatars/${name}.png`} muted loop playsInline preload={name === state && !reducedMotion ? 'auto' : 'none'}
        onLoadedData={() => {
          loaded.current.add(name);
          if (name === state && !reducedMotion && visible) void videos.current.get(name)?.play().catch(() => {});
        }} />
    </div>)}
  </div>;
}
