import './App.css';

import { type ReactElement } from 'react';
import { HashRouter, Routes, Route, Link } from 'react-router-dom';
import { ObjectsPage } from './pages';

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
                    <p className='text-gray-500 mt-1'>由 BladeAI 提供</p>
                </div>
                <div className='space-y-2'>
                    <Link
                        to='/objects'
                        className='block px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 transition-colors'
                    >
                        查看对象管理
                    </Link>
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
            </Routes>
        </HashRouter>
    );
}

export default App;
