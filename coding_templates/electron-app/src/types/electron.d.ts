interface ElectronAPI {
    objects: {
        getAll: () => Promise<import('../hooks/useObjects').ObjectItem[]>;
        getById: (id: number) => Promise<import('../hooks/useObjects').ObjectItem | null>;
    };
}

interface Window {
    electronAPI: ElectronAPI;
}
