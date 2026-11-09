import { ModSwitcher } from './ModSwitcher';
import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { Download, Moon, Sun, FileText, LoaderCircle, Maximize2, Minimize2, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react';
import { Modal } from './Modal';
import { Markdown } from './Markdown';
import { htmlPreviewDocument } from './file-preview';
import { previewKind } from './preview-kind';
import type { Attachment } from '../shared/types';
import type { SqlitePayload } from '@blade-hq/ui/previews/SqlitePreview';

const Excel = lazy(() => import('@blade-hq/ui/previews/ExcelPreview').then(m => ({ default: m.ExcelPreview })));
const Docx = lazy(() => import('@blade-hq/ui/previews/DocxPreview').then(m => ({ default: m.DocxPreview })));
const Ppt = lazy(() => import('@blade-hq/ui/previews/PptPreview').then(m => ({ default: m.PptPreview })));
const Csv = lazy(() => import('@blade-hq/ui/previews/CsvPreview').then(m => ({ default: m.CsvPreview })));
const Sqlite = lazy(() => import('@blade-hq/ui/previews/SqlitePreview').then(m => ({ default: m.SqlitePreview })));
const Pdf = lazy(() => import('@blade-hq/ui/previews/PdfPreview').then(m => ({ default: m.PdfPreview })));
const Audio = lazy(() => import('@blade-hq/ui/previews/AudioPreview').then(m => ({ default: m.AudioPreview })));
const Video = lazy(() => import('@blade-hq/ui/previews/VideoPreview').then(m => ({ default: m.VideoPreview })));

async function fetchFile(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error('文件加载失败，可下载原文件查看');
  return response;
}
const loadSqlite = async (url: string): Promise<SqlitePayload> => (await fetchFile(url)).json();
const Loading = () => <output className="empty"><LoaderCircle className="spin" size={22} /><p>正在加载预览…</p></output>;

class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <div className="empty" role="alert"><p>预览加载失败，可下载原文件查看</p><button type="button" onClick={() => window.location.reload()}>刷新页面</button></div> : this.props.children; }
}

function FileContent({ file }: { file: Attachment }) {
  const kind = previewKind(file);
  const url = `/api/files/${file.id}`;
  const [attempt, setAttempt] = useState(0);
  const [content, setContent] = useState('');
  const [blobUrl, setBlobUrl] = useState('');
  const [error, setError] = useState('');
  const needsContent = ['html', 'markdown', 'text', 'csv', 'image'].includes(kind);
  useEffect(() => {
    void attempt;
    if (!needsContent) return;
    const controller = new AbortController(); let objectUrl = '';
    setError(''); setBlobUrl('');
    void fetchFile(url, { signal: controller.signal }).then(async response => {
      const bytes = await response.blob();
      const text = kind === 'image' ? '' : await bytes.text();
      if (controller.signal.aborted) return;
      setContent(text);
      const extension = file.name.split('.').pop()?.toLowerCase();
      const imageMime = extension === 'svg' ? 'image/svg+xml' : extension === 'jpg' ? 'image/jpeg' : `image/${extension}`;
      const mime = kind === 'html' ? 'text/html' : kind === 'image' && !file.mime.startsWith('image/') ? imageMime : file.mime;
      objectUrl = URL.createObjectURL(new Blob([kind === 'html' ? htmlPreviewDocument(text) : bytes], { type: mime }));
      setBlobUrl(objectUrl);
    }).catch(e => { if (e.name !== 'AbortError') setError(e.message); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [url, file.mime, file.name, kind, needsContent, attempt]);
  if (error) return <div className="empty" role="alert"><p className="error">{error}</p><button type="button" onClick={() => setAttempt(n => n + 1)}>重新加载</button></div>;
  if (needsContent && !blobUrl) return <Loading />;
  switch (kind) {
    case 'excel': return <Excel src={url} fetchFile={fetchFile} />;
    case 'docx': return <Docx src={url} fetchFile={fetchFile} />;
    case 'ppt': return <Ppt fileUrl={url} title={file.name} fetchFile={fetchFile} />;
    case 'csv': return <Csv content={content} />;
    case 'sqlite': return <Sqlite apiPath={`${url}/sqlite`} downloadUrl={url} title={file.name} load={loadSqlite} />;
    case 'pdf': return <Pdf url={url} title={file.name} fetchFile={fetchFile} />;
    case 'audio': return <Audio src={`${url}/media`} title={file.name} />;
    case 'video': return <Video src={`${url}/media`} title={file.name} />;
    case 'html': return <iframe title={file.name} sandbox="allow-scripts" referrerPolicy="no-referrer" src={blobUrl} className="html-preview" />;
    case 'image': return <img className="image-preview" src={blobUrl} alt={file.name} onError={() => setError('图片无法预览，可下载原文件查看')} />;
    case 'markdown': return <div className="markdown preview-markdown"><Markdown>{content}</Markdown></div>;
    case 'text': return <pre className="text-preview">{content}</pre>;
    default: return <div className="empty"><FileText size={30} /><p>下载后查看此文件</p></div>;
  }
}

export function FilePreview({ file, onClose, side = false, chatCollapsed = false, onToggleChat, toolbar }: { file: Attachment; onClose: () => void; side?: boolean; chatCollapsed?: boolean; onToggleChat?: () => void; toolbar?: ReactNode }) {
  const section = useRef<HTMLElement>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>('dark');
  const [expanded, setExpanded] = useState(false);
  const [fullscreenError, setFullscreenError] = useState('');
  useEffect(() => {
    const changed = () => setExpanded(document.fullscreenElement === section.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  const toggleFullscreen = async () => {
    setFullscreenError('');
    try {
      if (document.fullscreenElement === section.current) await document.exitFullscreen();
      else await section.current?.requestFullscreen();
    } catch { setFullscreenError('暂时无法进入全屏，请重试'); }
  };
  const image = previewKind(file) === 'image';
  const actions = <div className="file-preview-actions"><button type="button" className="icon-button" aria-label={theme === 'dark' ? '切换亮色预览' : '切换暗色预览'} title={theme === 'dark' ? '切换亮色预览' : '切换暗色预览'} onClick={() => setTheme(value => value === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</button><span>{file.size < 1024 ? `${file.size} B` : file.size < 1024 * 1024 ? `${(file.size / 1024).toFixed(1)} KB` : `${(file.size / 1024 / 1024).toFixed(1)} MB`}</span><a className="secondary-button" href={`/api/files/${file.id}`} download={file.name}><Download size={16} />下载</a></div>;
  const body = <div className="preview-content" data-preview-theme={theme}><PreviewBoundary key={file.id}><Suspense fallback={<Loading />}><FileContent key={file.id} file={file} /></Suspense></PreviewBoundary></div>;
  if (image && !side) return <Modal title={file.name} titleAction={<a className="image-download" href={`/api/files/${file.id}`} download={file.name} aria-label="下载原图" title="下载原图"><Download size={23} /></a>} className="file-preview-modal image-lightbox" onClose={onClose}>{body}<p className="image-filename" title={file.name}>{file.name}</p></Modal>;
  return side ? <section ref={section} className="artifact-side" data-preview-theme={theme} aria-label={`预览 ${file.name}`}><header>{onToggleChat&&<button type="button" className="icon-button" aria-label={chatCollapsed ? '展开对话' : '折叠对话'} aria-expanded={!chatCollapsed} title={chatCollapsed ? '显示聊天栏' : '隐藏聊天栏'} onClick={onToggleChat}>{chatCollapsed ? <PanelLeftOpen size={20} /> : <PanelLeftClose size={20} />}</button>}<h2 title={file.name}>{file.name}</h2>{actions}{toolbar ? <div className="surface-controls">{toolbar}</div> : expanded&&<ModSwitcher inline/>}<button type="button" className="icon-button" aria-label={expanded ? '退出全屏' : '进入全屏'} title={expanded ? '退出全屏' : '进入全屏'} aria-pressed={expanded} onClick={() => { void toggleFullscreen(); }}>{expanded ? <Minimize2 size={20} /> : <Maximize2 size={20} />}</button><button type="button" className="icon-button" aria-label="关闭预览" onClick={onClose}><X size={20} /></button></header>{fullscreenError && <p role="alert">{fullscreenError}</p>}{body}</section> : <Modal title={file.name} titleAction={actions} className="file-preview-modal" onClose={onClose} wide>{body}</Modal>;
}
