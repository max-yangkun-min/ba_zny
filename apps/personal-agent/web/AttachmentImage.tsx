import { useEffect, useState } from 'react';
import type { Attachment } from '../shared/types';

/** The download route deliberately uses octet-stream; SVG needs an image Blob. */
export function AttachmentImage({ file, onLoad }: { file: Attachment; onLoad?: () => void }) {
  const svg = file.mime === 'image/svg+xml' || /\.svg$/i.test(file.name);
  const [image, setImage] = useState<{ id: string; url: string } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    if (!svg) return;
    const controller = new AbortController(); let objectUrl = '';
    void fetch(`/api/files/${file.id}`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('图片加载失败');
      const bytes = await response.blob();
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/svg+xml' }));
      setImage({ id: file.id, url: objectUrl });
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [file.id, svg]);
  if (failed) return <span className="attachment-image-fallback">图片加载失败，点击查看</span>;
  if (svg && image?.id !== file.id) return <output className="attachment-image-fallback">正在加载图片…</output>;
  return <img src={svg ? image?.url : `/api/files/${file.id}`} alt={file.name} loading="lazy" onLoad={onLoad} onError={() => setFailed(true)} />;
}
