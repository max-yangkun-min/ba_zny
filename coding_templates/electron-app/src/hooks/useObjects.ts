import { useEffect, useState } from 'react';

export interface ObjectItem {
    id: string;
    name: string;
    description?: string;
    createdAt: string;
    updatedAt: string;
}

export interface UseObjectsResult {
    objects: ObjectItem[];
    loading: boolean;
    error: string | null;
    refetch: () => Promise<void>;
}

// 浏览器模式下的 mock 数据
const mockObjects: ObjectItem[] = [
    {
        id: '1',
        name: '示例对象1',
        description: '这是一个示例对象',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    },
    {
        id: '2',
        name: '示例对象2',
        description: '另一个示例对象',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    },
];

export function useObjects(): UseObjectsResult {
    const [objects, setObjects] = useState<ObjectItem[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const fetchObjects = async () => {
        try {
            setLoading(true);
            setError(null);

            setObjects(mockObjects);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to fetch objects');
            console.error('Error fetching objects:', err);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        fetchObjects();
    }, []);

    return {
        objects,
        loading,
        error,
        refetch: fetchObjects,
    };
}
