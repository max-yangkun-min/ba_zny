import { useQuery } from '@tanstack/react-query';
import type { Attachment } from '../shared/types';
import { htmlPreviewDocument } from './file-preview';

export function artifactKind(file: Attachment) {
  const extension = file.name.split('.').pop()?.toLowerCase();
  if (file.mime.startsWith('image/')) return 'image';
  if (file.mime === 'text/markdown' || extension === 'md' || extension === 'markdown') return 'markdown';
  if (extension === 'html' || extension === 'htm') return 'html';
  return 'file';
}

export function useArtifactPreview(file: Attachment, visible: boolean) {
  const kind = artifactKind(file);
  return useQuery({
    queryKey: ['artifactThumbnail', file.id],
    enabled: visible && file.size <= 2_000_000 && kind !== 'file',
    staleTime: Infinity, gcTime: 60_000, retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(`/api/files/${file.id}`, { signal });
      if (!response.ok) throw new Error('缩略图暂不可用');
      const blob = await response.blob();
      if (kind === 'image') return { image: new Blob([blob], { type: file.mime }) };
      const text = await blob.text();
      if (kind === 'markdown') return { markdown: text };
      const doc = new DOMParser().parseFromString(text, 'text/html');
      const title = (doc.querySelector('h1')?.textContent || doc.title).trim();
      const icon = Array.from(doc.querySelectorAll('link[rel]')).find(link => link.getAttribute('rel')?.split(/\s+/).includes('icon'))?.getAttribute('href');
      const emoji = (title + ' ' + doc.title).match(/\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*/u)?.[0];
      return { html: htmlPreviewDocument(text), title, emoji, icon: icon && /^data:image\/(?:png|jpeg|webp|gif|svg\+xml)[;,]/i.test(icon) ? icon : undefined };
    },
  });
}
