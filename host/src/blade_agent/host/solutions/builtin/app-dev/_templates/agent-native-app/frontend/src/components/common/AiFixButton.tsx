import { Wrench } from 'lucide-react'
import { postToAgent } from '@/lib/agent-bridge'

interface AiFixButtonProps {
  errorContent: string
  className?: string
}

function isInIframe(): boolean {
  try {
    return window.self !== window.top
  } catch {
    return false
  }
}

export function AiFixButton({ errorContent, className }: AiFixButtonProps) {
  const iframeMode = isInIframe()

  if (!iframeMode) {
    return null
  }

  const handleClick = () => {
    const contextContent = `[前端报错/后端报错]\n${errorContent}`

    console.info('[AiFixButton] click', {
      iframeMode,
      contextLength: contextContent.length,
      preview: contextContent.slice(0, 120),
    })

    postToAgent('addContext', {
      label: '报错上下文',
      content: contextContent,
    })
    console.info('[AiFixButton] message posted', { action: 'addContext' })

    postToAgent('appendInput', { text: '修复这个问题' })
    console.info('[AiFixButton] message posted', { action: 'appendInput' })

    postToAgent('sendMessage', {})
    console.info('[AiFixButton] message posted', { action: 'sendMessage' })
  }

  return (
    <button type="button" onClick={handleClick} className={className}>
      <Wrench className="h-4 w-4" />
      AI修复
    </button>
  )
}
