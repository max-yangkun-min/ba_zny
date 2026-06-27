import {
  envBucketsApi,
  skillsApi,
  useAuthStore,
  type EnvBucket,
} from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronDown, ChevronUp, Loader2 } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"

import { EnvBucketEditor, type EnvPreset } from "./EnvBucketEditor"
import { SkillCombobox } from "./SkillCombobox"

interface EnvBucketsPanelProps {
  active: boolean
}

type Section = "platform" | "user"

const USER_BUCKETS_QUERY_KEY = ["env-buckets"] as const
const PLATFORM_ENV_QUERY_KEY = ["platform-env"] as const
const SKILLS_LIST_QUERY_KEY = ["skills-list"] as const

export function EnvBucketsPanel({ active }: EnvBucketsPanelProps) {
  const isAdmin = useAuthStore((s) => s.user?.is_admin ?? false)
  const [section, setSection] = useState<Section>("user")

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-5 py-3">
        <SegmentButton
          label="平台"
          active={section === "platform"}
          onClick={() => setSection("platform")}
        />
        <SegmentButton
          label="我的"
          active={section === "user"}
          onClick={() => setSection("user")}
        />
      </div>

      <div className="flex flex-1 flex-col overflow-hidden">
        {section === "platform" &&
          (isAdmin ? (
            <PlatformBucketEditor active={active} />
          ) : (
            <PlatformReadonlyView active={active} />
          ))}
        {section === "user" && <UserPanel active={active} />}
      </div>
    </div>
  )
}

function SegmentButton({
  label,
  active,
  onClick,
}: {
  label: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
        active
          ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
          : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))/0.6] hover:text-[hsl(var(--foreground))]"
      }`}
    >
      {label}
    </button>
  )
}

function Hint({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-[11px] leading-relaxed text-[hsl(var(--muted-foreground))]">
      {children}
    </div>
  )
}

// admin 视角：可编辑平台桶；同名 key 已被某用户的 user.global 覆盖时不直接知道
// （平台是全用户共享的，没法跟某个具体用户对比）。因此这里只能给一个静态提示。
function PlatformBucketEditor({ active }: { active: boolean }) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: PLATFORM_ENV_QUERY_KEY,
    queryFn: envBucketsApi.getPlatformEnv,
    enabled: active,
  })
  const userGlobalQuery = useQuery({
    queryKey: USER_BUCKETS_QUERY_KEY,
    queryFn: envBucketsApi.listEnvBuckets,
    enabled: active,
  })
  const userGlobalEnv = useMemo(() => {
    const bucket = userGlobalQuery.data?.find((b) => b.bucket === "global")
    return bucket?.env ?? {}
  }, [userGlobalQuery.data])

  const mutation = useMutation({
    mutationFn: (env: Record<string, string>) => envBucketsApi.setPlatformEnv(env),
    onSuccess: () => {
      toast.success("平台环境变量已保存")
      void queryClient.invalidateQueries({ queryKey: PLATFORM_ENV_QUERY_KEY })
    },
    onError: (err: Error) => toast.error(err.message || "保存失败"),
  })

  return (
    <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
      <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] leading-relaxed text-amber-600">
        ⚠️ 所有用户都能读到这里的值（含明文）。密钥类配置请只放该平台所有用户都应该共享的内容，敏感凭据请放「我的」。
      </div>
      <Hint>
        作为基础设施级默认值，所有用户的会话都会注入这些变量；同名 key 会被用户自己的「我的」覆盖。
      </Hint>
      <EnvBucketEditor
        env={query.data?.env ?? {}}
        isLoading={query.isLoading}
        isSaving={mutation.isPending}
        onSave={(env) => mutation.mutate(env)}
        overriddenBy={userGlobalEnv}
        emptyHint="还没有平台环境变量。"
      />
    </div>
  )
}

// 非 admin 用户看到的「平台」面板：只读视图，所有用户共享。
function PlatformReadonlyView({ active }: { active: boolean }) {
  const query = useQuery({
    queryKey: ["platform-env-readonly"],
    queryFn: envBucketsApi.getPlatformEnvReadonly,
    enabled: active,
  })

  return (
    <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
      <Hint>
        平台默认值，所有用户共享，由管理员配置。想覆盖某个值，请到「我的」配同名 key。
      </Hint>
      <EnvBucketEditor
        env={query.data?.env ?? {}}
        isLoading={query.isLoading}
        isSaving={false}
        onSave={() => {}}
        readonly
        emptyHint="管理员还没有配置平台环境变量。"
      />
    </div>
  )
}

function UserPanel({ active }: { active: boolean }) {
  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
        <UserGlobalSection active={active} />
      </div>
      <AdvancedSkillSection active={active} />
    </div>
  )
}

function UserGlobalSection({ active }: { active: boolean }) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: USER_BUCKETS_QUERY_KEY,
    queryFn: envBucketsApi.listEnvBuckets,
    enabled: active,
  })
  const globalEnv = useMemo(() => {
    const bucket = query.data?.find((b) => b.bucket === "global")
    return bucket?.env ?? {}
  }, [query.data])

  const platformQuery = useQuery({
    queryKey: ["platform-env-readonly"],
    queryFn: envBucketsApi.getPlatformEnvReadonly,
    enabled: active,
  })

  const giteaUrl = platformQuery.data?.env?.GITEA_URL ?? ""
  const presets = useMemo<EnvPreset[]>(() => [
    {
      key: "GITEA_URL",
      placeholder: "http://host.docker.internal:3000",
      helpText: "Gitea 服务器地址。沙盒容器内不能用 localhost，建议填 http://host.docker.internal:端口",
    },
    {
      key: "GITEA_TOKEN",
      placeholder: "粘贴你的 Gitea Personal Access Token",
      helpText: "用于代码推送和看板操作。在 Gitea 的「设置 → 应用」页面生成，scope 选 all。",
      helpUrl: giteaUrl ? `${giteaUrl}/user/settings/applications` : undefined,
    },
  ], [giteaUrl])

  const mutation = useMutation({
    mutationFn: (env: Record<string, string>) => envBucketsApi.setEnvBucket("global", env),
    onSuccess: () => {
      toast.success("个人环境变量已保存")
      void queryClient.invalidateQueries({ queryKey: USER_BUCKETS_QUERY_KEY })
    },
    onError: (err: Error) => toast.error(err.message || "保存失败"),
  })

  return (
    <section className="space-y-3">
      <Hint>只对你生效，所有技能可用。LLM 只能看到变量名，永远看不到值。</Hint>
      <EnvBucketEditor
        env={globalEnv}
        isLoading={query.isLoading}
        isSaving={mutation.isPending}
        onSave={(env) => mutation.mutate(env)}
        presets={presets}
      />
    </section>
  )
}

function AdvancedSkillSection({ active }: { active: boolean }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <section
      className={`flex shrink-0 flex-col border-t border-[hsl(var(--border))] bg-[hsl(var(--card))] ${
        expanded ? "max-h-[60%]" : ""
      }`}
    >
      {expanded && active && (
        <div className="flex-1 overflow-y-auto border-b border-[hsl(var(--border))] px-5 py-4">
          <SkillBucketEditor />
        </div>
      )}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full shrink-0 items-center justify-between gap-2 px-5 py-2.5 text-left text-xs font-medium text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))/0.4]"
        aria-expanded={expanded}
      >
        <span className="flex items-center gap-2">
          {expanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          高级：按技能配置
        </span>
        <span className="text-[10px] font-normal text-[hsl(var(--muted-foreground))]">
          仅代码型技能生效
        </span>
      </button>
    </section>
  )
}

function SkillBucketEditor() {
  const queryClient = useQueryClient()
  const [selectedSkillId, setSelectedSkillId] = useState<string>("")

  const skillsQuery = useQuery({
    queryKey: SKILLS_LIST_QUERY_KEY,
    queryFn: skillsApi.listInstalledRegistrySkills,
  })
  const bucketsQuery = useQuery({
    queryKey: USER_BUCKETS_QUERY_KEY,
    queryFn: envBucketsApi.listEnvBuckets,
  })

  const allSkills = skillsQuery.data ?? []
  // 只保留代码型 skill（has_tools === true）。
  // 兼容老 bh（未返回 has_tools 字段）：此时 has_tools 为 undefined，过滤后为空——
  // 不会误报旧版本。新版部署后自然有数据。
  const codeSkills = useMemo(
    () => allSkills.filter((s) => s.has_tools === true),
    [allSkills],
  )
  const configuredSkillIds = useMemo(() => {
    const ids = new Set<string>()
    for (const bucket of bucketsQuery.data ?? []) {
      if (bucket.bucket !== "global") ids.add(bucket.bucket)
    }
    return ids
  }, [bucketsQuery.data])

  const skillEnv = useMemo(() => {
    if (!selectedSkillId) return {}
    const bucket = bucketsQuery.data?.find((b: EnvBucket) => b.bucket === selectedSkillId)
    return bucket?.env ?? {}
  }, [bucketsQuery.data, selectedSkillId])

  const mutation = useMutation({
    mutationFn: (env: Record<string, string>) =>
      envBucketsApi.setEnvBucket(selectedSkillId, env),
    onSuccess: () => {
      toast.success("技能环境变量已保存")
      void queryClient.invalidateQueries({ queryKey: USER_BUCKETS_QUERY_KEY })
    },
    onError: (err: Error) => toast.error(err.message || "保存失败"),
  })

  return (
    <div className="space-y-3 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))/0.3] p-3">
      <Hint>
        只对你 + 选定技能生效，且
        <strong className="text-[hsl(var(--foreground))]">
          仅当该技能调用自己的代码工具时
        </strong>
        才会注入。下拉里只列带代码工具的技能；纯指令型技能不会出现。
      </Hint>
      {skillsQuery.isLoading ? (
        <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
          <Loader2 className="h-3 w-3 animate-spin" />
          加载技能列表…
        </div>
      ) : codeSkills.length === 0 ? (
        <div className="rounded-md border border-dashed border-[hsl(var(--border))] px-4 py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">
          目前没有可配置的代码型技能（带 tools.py 的技能）。先到技能商店安装一个再来。
        </div>
      ) : (
        <SkillCombobox
          skills={codeSkills}
          configuredSkillIds={configuredSkillIds}
          value={selectedSkillId}
          onChange={setSelectedSkillId}
        />
      )}
      {selectedSkillId ? (
        <EnvBucketEditor
          env={skillEnv}
          isLoading={bucketsQuery.isLoading}
          isSaving={mutation.isPending}
          onSave={(env) => mutation.mutate(env)}
          emptyHint="该技能还没有配置环境变量。"
        />
      ) : codeSkills.length > 0 ? (
        <div className="rounded-md border border-dashed border-[hsl(var(--border))] px-4 py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">
          请先在上方选择一个技能。
        </div>
      ) : null}
    </div>
  )
}
