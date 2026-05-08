import { type ReactElement } from 'react'
import { useDemoItems } from '../hooks/useDemoItems'

export function DemoPage(): ReactElement {
  const { items, loading, error, refetch } = useDemoItems()

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto"></div>
          <p className="mt-4 text-gray-600">加载中...</p>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center space-y-4">
          <div className="text-red-600 text-lg">加载失败</div>
          <pre className="max-w-3xl whitespace-pre-wrap break-words rounded bg-red-50 p-3 text-left text-sm text-gray-700">
            {error}
          </pre>
          <button
            onClick={refetch}
            className="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 transition-colors"
          >
            重试
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-gray-50 py-8">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="mb-8">
          <h1 className="text-3xl font-bold text-gray-900">业务演示页</h1>
          <p className="mt-2 text-gray-600">用于展示脚手架前后端联通与分层结构</p>
        </div>

        <div className="bg-white shadow rounded-lg">
          <div className="px-6 py-4 border-b border-gray-200">
            <div className="flex justify-between items-center">
              <h2 className="text-lg font-medium text-gray-900">演示条目 ({items.length})</h2>
              <button
                onClick={refetch}
                className="px-4 py-2 bg-blue-600 text-white text-sm rounded hover:bg-blue-700 transition-colors"
              >
                刷新
              </button>
            </div>
          </div>

          <div className="divide-y divide-gray-200">
            {items.length === 0 ? (
              <div className="px-6 py-12 text-center">
                <p className="text-gray-500">暂无演示数据</p>
              </div>
            ) : (
              items.map((item) => (
                <div key={item.id} className="px-6 py-4 hover:bg-gray-50 transition-colors">
                  <div className="flex justify-between items-start">
                    <div className="flex-1">
                      <h3 className="text-lg font-medium text-gray-900">{item.title}</h3>
                      {item.summary && <p className="mt-1 text-gray-600">{item.summary}</p>}
                      <div className="mt-2 flex space-x-4 text-sm text-gray-500">
                        <span>ID: {item.id}</span>
                        <span>分类: {item.category}</span>
                      </div>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
