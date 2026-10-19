import { useEffect, useRef, useState } from 'react';
import type { Attachment } from '../shared/types';
import { useArtifactPreview } from './artifact-preview';
import { artifactSymbol } from './artifact-symbol';

export function ArtifactIcon({ file, size = 22 }: { file: Attachment; size?: number }) {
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
  return <span ref={element} className="artifact-icon" aria-hidden="true" style={{ width: size, height: size, fontSize: size * .5, background: `hsl(${hue} 24% 25%)`, color: `hsl(${hue} 55% 84%)` }}>
    {icon && !imageFailed ? <img src={icon} alt="" onError={() => setImageFailed(true)} /> : preview.data?.emoji || <Symbol size={Math.round(size * .5)} strokeWidth={1.7} />}
  </span>;
}
