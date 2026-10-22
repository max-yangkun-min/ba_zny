import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { LoaderCircle, Shapes } from 'lucide-react';
import { api } from './api';
import { Markdown } from './Markdown';
import { ArtifactIcon } from './ArtifactIcon';
import { useArtifactPreview } from './artifact-preview';
import type { Artifact, ArtifactCursor, Attachment } from '../shared/types';

function Thumbnail({ file }: { file: Artifact }) {
  const element = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [imageUrl, setImageUrl] = useState('');
  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: '120px' });
    if (element.current) observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  const thumbnail = useArtifactPreview(file, visible);
  useEffect(() => {
    if (!thumbnail.data?.image) return;
    const url = URL.createObjectURL(thumbnail.data.image); setImageUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [thumbnail.data]);
  return <div ref={element} className="artifact-thumbnail" aria-hidden="true" inert>
    {imageUrl ? <img src={imageUrl} alt="" /> : thumbnail.data?.html ? <iframe title={`${file.name} 缩略图`} tabIndex={-1} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={thumbnail.data.html} /> : thumbnail.data?.markdown !== undefined ? <div className="markdown preview-markdown artifact-markdown"><Markdown>{thumbnail.data.markdown}</Markdown></div> : <ArtifactIcon file={file} size={52} />}
  </div>;
}
function Card({ file, onOpen }: { file: Artifact; onOpen: (file: Attachment) => void }) {
  const label = file.name.split('.').pop()?.toUpperCase() ?? '文件';
  return <button className="artifact-card" onClick={() => onOpen(file)} aria-label={`预览 ${file.name}`}>
    <Thumbnail file={file} />
    <div className="artifact-card-footer"><ArtifactIcon file={file} /><div><strong title={file.name}>{file.name}</strong><small>{label} · {new Date(file.createdAt).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })}</small></div></div>
  </button>;
}
export default function Artifacts({ onOpen, hidden = false }: { onOpen: (file: Attachment) => void; hidden?: boolean }) {
  const query = useInfiniteQuery({
    queryKey: ['artifacts', 'all'], initialPageParam: undefined as ArtifactCursor | undefined,
    queryFn: ({ pageParam }) => api.artifacts.query({ limit: 40, cursor: pageParam }),
    getNextPageParam: page => page.nextCursor ?? undefined,
  });
  const files = [...new Map((query.data?.pages.flatMap(page => page.items) ?? []).map(file => [file.id, file])).values()];
  return <main hidden={hidden} className="artifact-library" aria-label="生成内容"><div className="artifact-library-inner">
    <header><h1>所有生成内容</h1></header>
    {query.isPending ? <div className="empty" role="status"><LoaderCircle className="spin" size={24} /><p>正在加载生成内容</p></div> : <>
      {query.isError && <div className="refresh-error" role="alert">生成内容暂未更新。<button onClick={() => { void query.refetch(); }} disabled={query.isFetching}>重试</button></div>}
      {!files.length && !query.isError && <div className="artifact-library-empty"><Shapes size={40} strokeWidth={1.3} /><h2>生成内容会留在这里</h2><p>助手交付的报告、网页、图片和其他文件，都可以在这里找到。</p></div>}
      {!!files.length && <><section aria-labelledby="recent-artifacts"><h2 id="recent-artifacts">最近</h2><div className="artifact-grid">{files.slice(0, 2).map(file => <Card key={file.id} file={file} onOpen={onOpen} />)}</div></section>
        <section aria-labelledby="all-artifacts"><h2 id="all-artifacts">所有生成内容</h2><div className="artifact-grid">{files.map(file => <Card key={file.id} file={file} onOpen={onOpen} />)}</div></section>
        {query.hasNextPage && <button className="load-older" onClick={() => { void query.fetchNextPage(); }} disabled={query.isFetchingNextPage}>{query.isFetchingNextPage ? '正在加载…' : '加载更多'}</button>}</>}
    </>}
  </div></main>;
}
