import { type ReactElement, useState } from 'react'
import { useDemoItems } from '../hooks/useDemoItems'

export function DemoPage(): ReactElement {
  const { items, loading, error, refetch, addDemo } = useDemoItems()
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [category, setCategory] = useState('general')
  const [submitting, setSubmitting] = useState(false)

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!title.trim() || !content.trim()) return

    try {
      setSubmitting(true)
      await addDemo({ title: title.trim(), content: content.trim(), category: category.trim() || 'general' })
      setTitle('')
      setContent('')
      setCategory('general')
    } catch {
      // 500 错误会被全局错误弹窗接管，这里不重复提示
    } finally {
      setSubmitting(false)
    }
  }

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
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-6">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">业务演示页</h1>
          <p className="mt-2 text-gray-600">用于展示脚手架前后端联通与分层结构</p>
        </div>

        <form onSubmit={onSubmit} className="bg-white shadow rounded-lg p-6 space-y-4">
          <h2 className="text-lg font-medium text-gray-900">新增 Demo</h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="标题"
              className="border border-gray-300 rounded px-3 py-2"
              required
            />
            <input
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="分类"
              className="border border-gray-300 rounded px-3 py-2"
            />
            <button
              type="submit"
              disabled={submitting}
              className="bg-black text-white rounded px-4 py-2 disabled:opacity-60"
            >
              {submitting ? '提交中...' : '添加'}
            </button>
          </div>
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="内容（输入“错误数据”可触发后端 500）"
            className="w-full min-h-24 border border-gray-300 rounded px-3 py-2"
            required
          />
        </form>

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
