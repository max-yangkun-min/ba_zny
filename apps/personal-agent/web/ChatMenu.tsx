import { useDeveloperMode } from './developer-mode';
import { ArrowUpRight, MoreHorizontal } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@blade-hq/ui/components/dropdown-menu';

export type ChatMode = 'normal' | 'debug' | 'events';

export function ChatMenu({ mode, onModeChange, pendingEvents, baUrl }: { mode: ChatMode; onModeChange: (mode: ChatMode) => void; pendingEvents: number; baUrl?: string | null }) {
  const { enabled: developerMode } = useDeveloperMode();
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild><button className="chat-menu-trigger" aria-label="更多聊天选项" title="更多"><MoreHorizontal size={21} /></button></DropdownMenuTrigger>
    <DropdownMenuContent className="chat-menu-panel" align="end" sideOffset={10}>
      <DropdownMenuRadioGroup value={mode}>
        {([['normal', '常规聊天'], ['debug', 'Debug'], ['events', `事件${pendingEvents > 0 ? ` ${pendingEvents}` : ''}`]] as const).filter(([value]) => value === 'normal' || developerMode).map(([value, label]) => <DropdownMenuRadioItem key={value} value={value} onSelect={() => onModeChange(value)}>{label}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
      {developerMode && baUrl && <DropdownMenuItem asChild><a className="chat-ba-link" href={baUrl} target="_blank" rel="noopener noreferrer" aria-label="在 BA 中打开主对话"><ArrowUpRight size={17} /><span>在 BA 中查看</span></a></DropdownMenuItem>}
    </DropdownMenuContent>
  </DropdownMenu>;
}
