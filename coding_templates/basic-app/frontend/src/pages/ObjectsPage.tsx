import { type ReactElement } from 'react';
import { useObjects } from '../hooks/useObjects';

export function ObjectsPage(): ReactElement {
    const { objects, loading, error, refetch } = useObjects();

    if (loading) {
        return (
            <div className="min-h-screen flex items-center justify-center">
                <div className="text-center">
                    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto"></div>
                    <p className="mt-4 text-gray-600">加载中...</p>
                </div>
            </div>
        );
    }

    if (error) {
        return (
            <div className="min-h-screen flex items-center justify-center">
                <div className="text-center space-y-4">
                    <div className="text-red-600 text-lg">❌ 加载失败</div>
                    <p className="text-gray-600">{error}</p>
                    <button
                        onClick={refetch}
                        className="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 transition-colors"
                    >
                        重试
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-gray-50 py-8">
            <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
                <div className="mb-8">
                    <h1 className="text-3xl font-bold text-gray-900">对象管理</h1>
                    <p className="mt-2 text-gray-600">管理系统中的所有对象</p>
                </div>

                <div className="bg-white shadow rounded-lg">
                    <div className="px-6 py-4 border-b border-gray-200">
                        <div className="flex justify-between items-center">
                            <h2 className="text-lg font-medium text-gray-900">
                                对象列表 ({objects.length})
                            </h2>
                            <button
                                onClick={refetch}
                                className="px-4 py-2 bg-blue-600 text-white text-sm rounded hover:bg-blue-700 transition-colors"
                            >
                                刷新
                            </button>
                        </div>
                    </div>

                    <div className="divide-y divide-gray-200">
                        {objects.length === 0 ? (
                            <div className="px-6 py-12 text-center">
                                <div className="text-gray-400 text-lg mb-2">📦</div>
                                <p className="text-gray-500">暂无对象数据</p>
                            </div>
                        ) : (
                            objects.map((obj) => (
                                <div key={obj.id} className="px-6 py-4 hover:bg-gray-50 transition-colors">
                                    <div className="flex justify-between items-start">
                                        <div className="flex-1">
                                            <h3 className="text-lg font-medium text-gray-900">
                                                {obj.name}
                                            </h3>
                                            {obj.description && (
                                                <p className="mt-1 text-gray-600">{obj.description}</p>
                                            )}
                                            <div className="mt-2 flex space-x-4 text-sm text-gray-500">
                                                <span>ID: {obj.id}</span>
                                                <span>创建时间: {new Date(obj.createdAt).toLocaleString()}</span>
                                                <span>更新时间: {new Date(obj.updatedAt).toLocaleString()}</span>
                                            </div>
                                        </div>
                                        <div className="ml-4">
                                            <button className="text-blue-600 hover:text-blue-800 text-sm">
                                                编辑
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            ))
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
