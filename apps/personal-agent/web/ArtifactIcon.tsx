import { useEffect, useRef, useState } from 'react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@blade-hq/ui/components/tooltip';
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
  return <span ref={element} className="artifact-icon" aria-hidden="true" style={{ width: round ? '100%' : size, height: round ? '100%' : size, borderRadius: round ? '50%' : undefined, fontSize: size * .5, background: `hsl(${hue} 40% 94%)`, color: `hsl(${hue} 42% 34%)` }}>
    {icon && !imageFailed ? <img src={icon} alt="" onError={() => setImageFailed(true)} /> : preview.data?.emoji || <Symbol size={Math.round(size * .5)} strokeWidth={1.7} />}
  </span>;
}


export function RecentArtifact({ file, active, onOpen }: { file: Attachment; active: boolean; onOpen: () => void }) {
  return <TooltipProvider><Tooltip>
    <TooltipTrigger asChild><button className="recent-artifact" aria-label={`打开 ${file.name}`} aria-pressed={active} onClick={onOpen}><ArtifactIcon file={file} size={40} round /></button></TooltipTrigger>
    <TooltipContent className="artifact-name-tooltip" side="right" sideOffset={12} showArrow={false}>{file.name}</TooltipContent>
  </Tooltip></TooltipProvider>;
}
