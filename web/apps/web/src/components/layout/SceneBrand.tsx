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
  iconOnly?: boolean
}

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
