import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Attachment } from '../shared/types';
import { useArtifactPreview } from './artifact-preview';
import { artifactSymbol } from './artifact-symbol';

export function ArtifactIcon({ file, size = 22, round = false }: { file: Attachment; size?: number; round?: boolean }) {
  const element = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [imageUrl, setImageUrl] = useState('');
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: '120px' });
    if (element.current) observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  const preview = useArtifactPreview(file, visible);
  useEffect(() => {
    if (!preview.data?.image) return;
    const url = URL.createObjectURL(preview.data.image); setImageUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [preview.data]);
  const title = preview.data?.title || file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ');
  const hue = Array.from(title).reduce((hash, char) => (hash * 31 + char.codePointAt(0)!) % 360, 0);
  const icon = imageUrl || preview.data?.icon;
  const Symbol = artifactSymbol(title);
  return <span ref={element} className="artifact-icon" aria-hidden="true" style={{ width: round ? '100%' : size, height: round ? '100%' : size, borderRadius: round ? '50%' : undefined, fontSize: size * .5, background: `hsl(${hue} 24% 25%)`, color: `hsl(${hue} 55% 84%)` }}>
    {icon && !imageFailed ? <img src={icon} alt="" onError={() => setImageFailed(true)} /> : preview.data?.emoji || <Symbol size={Math.round(size * .5)} strokeWidth={1.7} />}
  </span>;
}


export function RecentArtifact({ file, active, onOpen }: { file: Attachment; active: boolean; onOpen: () => void }) {
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const show = (button: HTMLButtonElement) => {
    const rect = button.getBoundingClientRect();
    setPosition({ left: rect.right + 12, top: rect.top + rect.height / 2 });
  };
  useEffect(() => {
    if (!position) return;
    const hide = () => setPosition(null);
    window.addEventListener('resize', hide);
    window.addEventListener('scroll', hide, true);
    return () => { window.removeEventListener('resize', hide); window.removeEventListener('scroll', hide, true); };
  }, [position]);
  return <>
    <button className="recent-artifact" aria-label={`打开 ${file.name}`} aria-pressed={active}
      onMouseEnter={event => show(event.currentTarget)} onMouseLeave={() => setPosition(null)}
      onFocus={event => show(event.currentTarget)} onBlur={() => setPosition(null)}
      onKeyDown={event => { if (event.key === 'Escape') setPosition(null); }}
      onClick={() => { setPosition(null); onOpen(); }}><ArtifactIcon file={file} size={40} round /></button>
    {position && createPortal(<div role="tooltip" className="artifact-name-tooltip" style={position}>{file.name}</div>, document.body)}
  </>;
}
