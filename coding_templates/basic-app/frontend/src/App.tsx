import './App.css';

import { type ReactElement } from 'react';
import { HashRouter, Routes, Route, Link } from 'react-router-dom';
import { ObjectsPage, PreviewPage } from './pages';

function HomePage(): ReactElement {
    return (
        <div className='min-h-screen flex items-center justify-center bg-white'>
            <div className='text-center space-y-6'>
                <img
                    src='/bladeai-logo-light.png'
                    alt='BladeAI'
                    className='mx-auto h-16 w-auto'
                />
                <div>
                    <h1 className='text-2xl font-semibold'>多智能体开发平台</h1>
                    {/* DEV_BADGE_START - 开发完成后请删除此标记块 */}
                    <div className='flex items-center justify-center gap-2 mt-2'>
                        <span className='relative flex h-2.5 w-2.5'>
                            <span className='animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75'></span>
                            <span className='relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-500'></span>
                        </span>
                        <p className='text-amber-600 font-medium text-sm'>BladeAgent正在开发中</p>
                    </div>
                    {/* DEV_BADGE_END */}
                    <p className='text-gray-500 mt-1'>由 BladeAI 提供</p>
                </div>
            </div>
        </div>
    );
}

function App() {
    return (
        <HashRouter>
            <Routes>
                <Route path="/" element={<HomePage />} />
                <Route path="/objects" element={<ObjectsPage />} />
                <Route path="/preview" element={<PreviewPage />} />
            </Routes>
        </HashRouter>
    );
}

export default App;
