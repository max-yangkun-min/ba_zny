import { apiFetch } from "@/agent"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@blade-hq/ui/components/command"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { queryKeys } from "@/lib/query-keys"
import { useQuery } from "@tanstack/react-query"
import { Check, ChevronDown, Loader2 } from "lucide-react"
import { useEffect, useState } from "react"

export interface DirectoryUser {
  user_id: string
  username: string
  display_name: string | null
}

/** Display name, falling back to the account name, then the raw id. */
export function userLabel(user: { display_name?: string | null; username?: string; user_id?: string; id?: string }) {
  return user.display_name?.trim() || user.username?.trim() || user.user_id || user.id || ""
}

// Below this length the match set is too broad to be useful and every keystroke
// would become a full account-table scan.
const MIN_SEARCH_LENGTH = 2
// The server caps a page here as well; asking explicitly keeps the hint below
// accurate when the page is cut short.
const DIRECTORY_PAGE_SIZE = 50

export function UserPicker({
  value,
  onChange,
}: {
  value: string | null
  onChange: (userId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  // Remember the chosen account. The search results change with every keystroke
  // and emptying the box would otherwise lose the label the administrator picked.
  const [picked, setPicked] = useState<DirectoryUser | null>(null)
  // A copied label must not outlive the value it describes: when the parent saves
  // a rule and clears the selection, showing the previous name would claim a
  // selection the form no longer has.
  useEffect(() => {
    setPicked((current) => (current && current.user_id === value ? current : null))
  }, [value])
  const query = search.trim()
  const searching = query.length >= MIN_SEARCH_LENGTH
  // The account directory covers every user, including ones with no session on
  // this node; the session console projection would hide exactly those.
  const directoryQuery = useQuery({
    queryKey: [...queryKeys.computers.sandboxUserDirectory, query],
    queryFn: () =>
      apiFetch<{ items: DirectoryUser[]; truncated?: boolean }>(
        `/api/admin/sandbox-limits/users/directory?q=${encodeURIComponent(query)}&limit=${DIRECTORY_PAGE_SIZE}`,
      ),
    enabled: open && searching,
    staleTime: 30_000,
  })
  const truncated = directoryQuery.data?.truncated === true

  // The server already omits users that have a rule, so none are filtered here:
  // removing them after the limit would empty a full page and report no match.
  const users = directoryQuery.data?.items ?? []

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setSearch("")
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center justify-between gap-2 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground"
        >
          <span className={picked || value ? "truncate" : "truncate text-muted-foreground"}>
            {picked ? userLabel(picked) : value ?? "按姓名检索用户"}
          </span>
          <ChevronDown size={12} className="shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[var(--radix-popover-trigger-width)] gap-0 overflow-hidden border border-border bg-card p-0 shadow-[var(--swf-shadow-overlay)] ring-0"
      >
        <Command className="rounded-none! bg-transparent p-0" shouldFilter={false}>
          <CommandInput
            placeholder="输入姓名或账号搜索"
            className="h-8 text-xs"
            value={search}
            onValueChange={setSearch}
          />
          <CommandList className="max-h-64 overscroll-contain">
            {!searching ? (
              <div className="px-2.5 py-2 text-xs text-muted-foreground">
                输入至少 {MIN_SEARCH_LENGTH} 个字开始搜索
              </div>
            ) : directoryQuery.isLoading ? (
              <div className="flex items-center gap-2 px-2.5 py-2 text-xs text-muted-foreground">
                <Loader2 size={12} className="animate-spin" /> 加载用户
              </div>
            ) : directoryQuery.isError ? (
              <div className="px-2.5 py-2 text-xs text-muted-foreground">用户目录读取失败</div>
            ) : users.length === 0 ? (
              <CommandEmpty className="px-2.5 py-2 text-xs text-muted-foreground">
                没有匹配的用户
              </CommandEmpty>
            ) : (
              <CommandGroup className="p-0">
                {truncated ? (
                  <div className="px-2.5 py-1.5 text-[10px] text-muted-foreground">
                    匹配的账号太多，只显示前 {DIRECTORY_PAGE_SIZE} 个，请输入更完整的姓名
                  </div>
                ) : null}
                {users.map((user) => (
                  <CommandItem
                    key={user.user_id}
                    value={user.user_id}
                    onSelect={() => {
                      setPicked(user)
                      onChange(user.user_id)
                      setOpen(false)
                      setSearch("")
                    }}
                    className="gap-2 px-2.5 py-1.5 text-xs"
                  >
                    <Check size={12} className={user.user_id === value ? "opacity-100" : "opacity-0"} />
                    <span className="truncate">{userLabel(user)}</span>
                    {user.username && user.username !== userLabel(user) ? (
                      <span className="truncate text-[10px] text-muted-foreground">{user.username}</span>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
