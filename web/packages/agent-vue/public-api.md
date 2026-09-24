# @blade-hq/agent-vue 公共 API 报告

> 本文件由 `scripts/public-api-report.mjs` 生成，请勿手改。
> 公共面变更时重新生成本报告，并同步更新 README 对应章节——CI 会校验两者。

共 8 个公开声明。

## `BladeAgentGlobal` (interface)

```ts
getChat: (element: Element | null) => Promise<AgentSession>
```

## `bladeAgentScriptUrl` (function)

```ts
bladeAgentScriptUrl: (baseUrl: string) => string
```

## `BladeChat` (const)

```ts
BladeChat: DefineComponent<ExtractPropTypes<{ baseUrl: { type: StringConstructor; required: true; }; sessionId: { type: StringConstructor; default: undefined; }; model: { type: StringConstructor; default: undefined; }; theme: { type: PropType<"light" | "dark">; default: undefined; }; renderers: { type: PropType<BladeChatMountRenderers>; default: undefined; }; scriptUrl: { type: StringConstructor; default: undefined; }; }>, () => VNode<RendererNode, RendererElement, { [key: string]: any; }>, {}, {}, {}, ComponentOptionsMixin, ComponentOptionsMixin, { "session-ready": (_session: AgentSession) => true; "session-created": (_sessionId: string) => true; error: (_error: Error) => true; }, string, PublicProps, Readonly<ExtractPropTypes<{ baseUrl: { type: StringConstructor; required: true; }; sessionId: { type: StringConstructor; default: undefined; }; model: { type: StringConstructor; default: undefined; }; theme: { type: PropType<"light" | "dark">; default: undefined; }; renderers: { type: PropType<BladeChatMountRenderers>; default: undefined; }; scriptUrl: { type: StringConstructor; default: undefined; }; }>> & Readonly<{ "onSession-ready"?: ((_session: AgentSession) => any) | undefined; "onSession-created"?: ((_sessionId: string) => any) | undefined; onError?: ((_error: Error) => any) | undefined; }>, { sessionId: string; model: string; theme: "light" | "dark"; renderers: BladeChatMountRenderers; scriptUrl: string; }, {}, {}, {}, string, ComponentProvideOptions, true, {}, any>
```

## `BladeChatInstance` (interface)

```ts
getChat: () => Promise<AgentSession>
```

## `defineMountRenderer` (function)

```ts
defineMountRenderer: <T>(component: Component, options?: DefineMountRendererOptions<T>) => MountRendererObject<T>
```

## `DefineMountRendererOptions` (interface)

```ts
match: ((data: T) => boolean) | undefined
setup: ((app: App) => void) | undefined
```

## `loadBladeAgent` (function)

```ts
loadBladeAgent: (scriptUrl: string) => Promise<BladeAgentGlobal>
```

## `useAgentSession` (function)

```ts
useAgentSession: (session: MaybeRefOrGetter<AgentSession | null | undefined>) => ShallowRef<SessionState | null>
```

