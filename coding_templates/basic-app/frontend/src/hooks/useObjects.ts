import { useState, useEffect } from 'react';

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

export function useObjects(): UseObjectsResult {
    const [objects, setObjects] = useState<ObjectItem[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const fetchObjects = async () => {
        try {
            setLoading(true);
            setError(null);

            const response = await fetch('/api/v1/objects');

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const data = await response.json();
            setObjects(data);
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
