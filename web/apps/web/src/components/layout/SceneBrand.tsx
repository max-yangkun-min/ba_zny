import type { AppScene } from "@/lib/app-scene"
import { cn } from "@/lib/utils"
import { Link } from "wouter"
import { RecoverableImage } from "./RecoverableImage"
import { useConfiguredScene } from "./SceneAppearanceContext"
import { VersionBadge } from "./VersionBadge"

const SCENE_HOME: Record<AppScene["id"], string> = {
  assistant: "/chat",
  "skill-editor": "/studio/skill-editor",
  "software-factory": "/projects",
}

interface SceneBrandProps {
  scene: AppScene
  className?: string
  /** 侧栏折叠态只留图标 */
  iconOnly?: boolean
}

/**
 * 技能开发、软件工厂这类独立入口的左上角标识：场景图标 + 场景名 + 版本号。
 * 这两个场景是从 Blade OS 桌面单独打开的应用，不再挂公司品牌 Logo（那是智能助手的位置）。
 */
export function SceneBrand({ scene, className, iconOnly = false }: SceneBrandProps) {
  const configuredScene = useConfiguredScene(scene)
  return (
    <Link
      href={SCENE_HOME[scene.id]}
      className={cn(
        "flex min-w-0 items-center gap-2 transition-opacity hover:opacity-80",
        className,
      )}
      title={configuredScene.title}
    >
      {/* 场景图标是彩色 PNG，去色后才和中性米黄的整体配色一致 */}
      <RecoverableImage
        src={configuredScene.icon}
        fallbackSrc={scene.icon}
        alt=""
        className="block h-8 w-8 shrink-0 object-contain grayscale"
      />
      {iconOnly ? null : (
        <span className="flex min-w-0 flex-col items-start">
          <span className="max-w-full truncate text-[15px] font-semibold leading-tight">
            {configuredScene.title}
          </span>
          <VersionBadge className="mt-0.5" />
        </span>
      )}
    </Link>
  )
}
