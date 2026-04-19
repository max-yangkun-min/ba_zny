import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 示例数据（原 backend 的 objects 数据）
const objects = [
    {
        id: 1,
        name: '示例对象1',
        description: '这是一个示例对象',
        type: 'example',
        metadata: { key: 'value' },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    },
    {
        id: 2,
        name: '示例对象2',
        description: '另一个示例对象',
        type: 'example',
        metadata: { category: 'test' },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    },
];

// 注册 IPC handlers
function registerIpcHandlers() {
    ipcMain.handle('objects:getAll', () => {
        return objects;
    });

    ipcMain.handle('objects:getById', (_event, id: number) => {
        return objects.find((obj) => obj.id === id) ?? null;
    });
}

function createWindow() {
    const win = new BrowserWindow({
        width: 1200,
        height: 800,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });

    // 开发模式加载 Vite dev server，生产模式加载打包产物
    if (process.env.VITE_DEV_SERVER_URL) {
        win.loadURL(process.env.VITE_DEV_SERVER_URL);
        win.webContents.openDevTools();
    } else {
        win.loadFile(path.join(__dirname, '../dist/index.html'));
    }
}

app.whenReady().then(() => {
    registerIpcHandlers();
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
