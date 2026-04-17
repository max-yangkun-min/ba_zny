import {
    type ReactElement,
    type FormEvent,
    useCallback,
    useEffect,
    useRef,
    useState,
} from 'react';
import { useSearchParams } from 'react-router-dom';

function toRelativeUrl(input: string): string {
    const trim = input.trim();
    if (!trim) {
        return '/';
    }

    try {
        const url = new URL(trim, window.location.origin);
        return `${url.pathname}${url.search}${url.hash || ''}`;
    } catch {
        return '/';
    }
}

export function PreviewPage(): ReactElement {
    const [searchParams, setSearchParams] = useSearchParams();
    const frameRef = useRef<HTMLIFrameElement>(null);

    const [frameUrl, setFrameUrl] = useState(() =>
        toRelativeUrl(searchParams.get('url') ?? '/objects'),
    );
    const [inputUrl, setInputUrl] = useState(frameUrl);

    const syncAddressBar = useCallback(
        (nextUrl: string) => {
            const normalized = toRelativeUrl(nextUrl);
            setSearchParams(
                { url: encodeURIComponent(normalized) },
                { replace: true },
            );
            if (frameUrl !== normalized) {
                setFrameUrl(normalized);
            }
            if (inputUrl !== normalized) {
                setInputUrl(normalized);
            }
        },
        [frameUrl, inputUrl, setSearchParams],
    );

    useEffect(() => {
        const target = toRelativeUrl(searchParams.get('url') ?? '/objects');
        if (target !== frameUrl) {
            setFrameUrl(target);
            setInputUrl(target);
        }
    }, [searchParams, frameUrl]);

    const onFrameLoad = useCallback(() => {
        try {
            const target = frameRef.current?.contentWindow?.location.href;
            if (!target) return;
            syncAddressBar(target);
        } catch {
            // 无法读取跨域 iframe 地址，保持当前父地址不变
        }
    }, [syncAddressBar]);

    const onSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        syncAddressBar(inputUrl);
    };

    return (
        <div className="min-h-screen bg-gray-100 py-8">
            <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4">
                <h1 className="text-2xl font-bold text-gray-900">测试预览</h1>
                <form onSubmit={onSubmit} className="flex gap-2">
                    <input
                        value={inputUrl}
                        onChange={(event) => setInputUrl(event.target.value)}
                        className="flex-1 border border-gray-300 rounded px-3 py-2 bg-white"
                        placeholder="输入测试路径，如 /objects"
                    />
                    <button
                        type="submit"
                        className="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700"
                    >
                        跳转
                    </button>
                </form>
                <iframe
                    ref={frameRef}
                    src={frameUrl}
                    className="w-full h-[75vh] border border-gray-300 rounded bg-white"
                    title="测试预览"
                    onLoad={onFrameLoad}
                />
            </div>
        </div>
    );
}

