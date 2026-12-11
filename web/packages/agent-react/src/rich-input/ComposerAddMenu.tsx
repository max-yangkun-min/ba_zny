import { composerPopoverSide } from "@blade-hq/ui/lib/composer-popover-side"
import { usePortalContainer } from "@blade-hq/ui/lib/overlay-container"
import type { Editor } from "@tiptap/react"
import { AtSign, Check, FolderUp, Laptop, ListChecks, Paperclip, Plus } from "lucide-react"
import { Popover } from "radix-ui"
import { type ComponentProps, type ReactNode, useRef, useState } from "react"
import { skillDisplayName } from "../chat/lib/skill-name"
import type { ChatRenderMode } from "../chat/runtime/environment"
import { ConnectButton } from "./ConnectButton"
import type { SkillSuggestionSkillItem } from "./extensions/skill-mention"
import { InputActionSubmenu } from "./InputActionSubmenu"
import { SkillActionMenu } from "./SkillActionMenu"
import { useRichInputServices } from "./services"

export const composerMenuItems = ["files", "mode", "skills", "connectors", "devices"] as const
export type ComposerMenuItem = typeof composerMenuItems[number]

export interface ComposerAction {
  id: string
  title: string
  icon?: ReactNode
  onSelect: () => void
}

export interface ComposerMenuPlacement {
  items?: readonly ComposerMenuItem[]
  toolbar?: { model: boolean; voice: boolean }
  actions?: readonly ComposerAction[]
}

type ConnectorOptions = Omit<ComponentProps<typeof ConnectButton>, "variant" | "open" | "onOpenChange">

const rowClass = "flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm hover:bg-[hsl(var(--accent))] focus-visible:bg-[hsl(var(--accent))] disabled:opacity-50"

export function ComposerAddMenu({
  placement, editor, onUploadFiles, onUploadFolder, mode, renderMode, onManageSkills, onSelectSkill,
  connector, devices, footer, disabled, open, onOpenChange,
}: {
  placement?: ComposerMenuPlacement
  editor?: Editor | null
  onUploadFiles?: () => void
  onUploadFolder?: () => void
  mode?: { planning: boolean; onChange: (planning: boolean) => void; disabled?: boolean }
  renderMode: ChatRenderMode
  onManageSkills?: () => void
  onSelectSkill?: (skill: SkillSuggestionSkillItem) => void
  connector: ConnectorOptions
  devices?: {
    excludedComputers?: string[]
    onExcludedComputersChange?: (ids: string[]) => void
    pendingPhones?: string[]
    onPendingPhonesChange?: (ids: string[]) => void
  }
  footer?: (close: () => void, status: { open: boolean; onOpenChange: (open: boolean) => void }) => ReactNode
  disabled?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const focusTriggerOnClose = useRef(true)
  const openRef = useRef(open)
  openRef.current = open
  const triggerRef = useRef<HTMLButtonElement>(null)
  const portalContainer = usePortalContainer()
  const [active, setActive] = useState<ComposerMenuItem | "status" | null>(null)
  const [menuBox, setMenuBox] = useState({ side: "bottom" as const, maxHeight: 320 })
  const { ConnectorDevicesSection } = useRichInputServices()

  function setOpen(next: boolean) {
    if (next) {
      focusTriggerOnClose.current = true
      const rect = triggerRef.current?.getBoundingClientRect()
      if (rect) setMenuBox(composerPopoverSide(rect, 8))
    } else setActive(null)
    onOpenChange(next)
  }

  function run(action: () => void, focusTrigger = true) {
    focusTriggerOnClose.current = focusTrigger
    setOpen(false)
    action()
  }

  function submenu(id: ComposerMenuItem | "status") {
    return {
      open: active === id,
      onOpenChange: (next: boolean) => setActive((current) => next ? id : current === id ? null : current),
    }
  }

  const items = (placement?.items ?? composerMenuItems).filter((item) => {
    if (item === "files") return Boolean(onUploadFiles || onUploadFolder || editor)
    if (item === "skills") return Boolean(onSelectSkill || editor)
    if (item === "mode") return Boolean(mode)
    if (item === "devices") return Boolean(ConnectorDevicesSection)
    return true
  })
  const actions = placement?.actions ?? []
  if (!items.length && !actions.length && !footer) return null

  const entries: Record<ComposerMenuItem, ReactNode> = {
    files: <InputActionSubmenu label="添加文件" icon={<Paperclip size={16} />} disabled={disabled} {...submenu("files")}>
      {onUploadFiles ? <button type="button" className={rowClass} disabled={disabled} onClick={() => run(onUploadFiles)}><Paperclip size={16} />上传文件</button> : null}
      {onUploadFolder ? <button type="button" className={rowClass} disabled={disabled} onClick={() => run(onUploadFolder)}><FolderUp size={16} />上传文件夹</button> : null}
      {editor ? <button type="button" className={rowClass} disabled={disabled} onClick={() => run(() => editor.chain().focus().insertContent("@").run(), false)}><AtSign size={16} />引用工作区文件</button> : null}
    </InputActionSubmenu>,
    mode: mode && <InputActionSubmenu label="模式" icon={<ListChecks size={16} />} disabled={mode.disabled} {...submenu("mode")}>
      {[false, true].map((planning) => <button key={String(planning)} type="button" className={rowClass}
        aria-pressed={mode.planning === planning} disabled={mode.disabled} onClick={() => run(() => mode.onChange(planning))}>
        {planning ? "先规划再执行" : "直接执行"}
        {mode.planning === planning ? <Check size={14} className="ml-auto" aria-hidden="true" /> : null}
      </button>)}
    </InputActionSubmenu>,
    skills: <SkillActionMenu {...submenu("skills")} renderMode={renderMode} sessionId={connector.sessionId} disabled={disabled}
      onManage={onManageSkills ? () => run(onManageSkills) : undefined}
      onSelect={(skill) => {
        if (skill.type !== "skill") return
        if (onSelectSkill) {
          run(() => onSelectSkill(skill), false)
          return
        }
        run(() => editor?.chain().focus().insertContent([
          { type: "skillMention", attrs: {
            skillId: skill.skillId, displayName: skillDisplayName(skill), description: skill.description,
            local: skill.local !== false, installed: skill.installed !== false,
          } },
          { type: "text", text: " " },
        ]).run(), false)
      }}
    />,
    connectors: <ConnectButton variant="submenu" {...connector} {...submenu("connectors")} />,
    devices: <InputActionSubmenu label="设备" icon={<Laptop size={16} />} {...submenu("devices")}>
      {ConnectorDevicesSection ? <ConnectorDevicesSection sessionId={connector.sessionId}
        excludedComputers={devices?.excludedComputers} onExcludedComputersChange={devices?.onExcludedComputersChange}
        pendingPhones={devices?.pendingPhones} onPendingPhonesChange={devices?.onPendingPhonesChange}
        closePanel={() => setOpen(false)} /> : null}
    </InputActionSubmenu>,
  }
  const separator = <div className="my-1 border-t border-[hsl(var(--border))]" />

  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild>
      <button ref={triggerRef} type="button" aria-label="添加内容" title="添加内容"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] data-[state=open]:bg-[hsl(var(--accent))]">
        <Plus size={20} strokeWidth={1.85} />
      </button>
    </Popover.Trigger>
    <Popover.Portal container={portalContainer}>
      <Popover.Content side={menuBox.side} align="start" sideOffset={8} avoidCollisions={false} aria-label="添加内容"
        onCloseAutoFocus={(event) => { if (openRef.current || !focusTriggerOnClose.current) event.preventDefault() }}
        style={{ maxHeight: menuBox.maxHeight }}
        className="z-30 w-[min(240px,calc(100vw-2rem))] overflow-y-auto rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1.5 text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)] outline-none">
        {items.map((item, index) => <div key={item}>
          {index > 0 && (item === "files") !== (items[index - 1] === "files") ? separator : null}
          {entries[item]}
        </div>)}
        {actions.length ? <>
          {items.length ? separator : null}
          <div className="px-3 py-1 text-xs text-[hsl(var(--muted-foreground))]">快捷操作</div>
          {actions.map((action) => <button key={action.id} type="button" className={rowClass} onClick={() => run(action.onSelect)}>
            {action.icon}<span className="min-w-0 truncate">{action.title}</span>
          </button>)}
        </> : null}
        {footer ? <>
          {items.length || actions.length ? separator : null}
          {footer(() => setOpen(false), submenu("status"))}
        </> : null}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}
