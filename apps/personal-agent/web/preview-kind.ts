import type { Attachment } from '../shared/types';

const extensions = {
  html: 'html', htm: 'html', md: 'markdown', markdown: 'markdown',
  pdf: 'pdf', csv: 'csv', tsv: 'csv', xlsx: 'excel', xls: 'excel', xlsm: 'excel',
  docx: 'docx', pptx: 'ppt', ppt: 'ppt', sqlite: 'sqlite', sqlite3: 'sqlite', db: 'sqlite',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', bmp: 'image', avif: 'image',
  mp4: 'video', webm: 'video', mov: 'video', ogv: 'video', m4v: 'video',
  mp3: 'audio', wav: 'audio', ogg: 'audio', m4a: 'audio', aac: 'audio', flac: 'audio',
  txt: 'text', json: 'text', js: 'text', jsx: 'text', ts: 'text', tsx: 'text', py: 'text', go: 'text', rs: 'text', sh: 'text', css: 'text', yaml: 'text', yml: 'text', xml: 'text', log: 'text', sql: 'text',
} as const;

export function previewKind(file: Pick<Attachment, 'name' | 'mime'>) {
  const ext = file.name.split('.').pop()?.toLowerCase() as keyof typeof extensions;
  if (extensions[ext]) return extensions[ext];
  if (file.mime === 'text/html') return 'html';
  if (file.mime === 'text/markdown') return 'markdown';
  if (file.mime === 'text/csv' || file.mime === 'text/tab-separated-values') return 'csv';
  if (file.mime === 'application/pdf') return 'pdf';
  if (file.mime.startsWith('image/')) return 'image';
  if (file.mime.startsWith('video/')) return 'video';
  if (file.mime.startsWith('audio/')) return 'audio';
  if (file.mime.startsWith('text/') || file.mime === 'application/json') return 'text';
  return 'download';
}
