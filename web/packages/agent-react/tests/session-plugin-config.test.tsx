import type { BladeClient, SessionPlugin, SessionPluginConfigState } from "@blade-hq/agent-client"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { SessionPluginConfigDialog } from "../src/components/SessionPluginConfigDialog"
import { SessionPluginConfigForm } from "../src/components/SessionPluginConfigForm"
import { SessionPluginSelector } from "../src/components/SessionPluginSelector"

// 内置示例插件的声明就是这份表单的真实输入：契约漂移时这里先红。
import demoLoginSchema from "../../../../host/src/blade_agent/host/resources/builtin/demo-login/cn.com.bladeai.agent/config.schema.json"
import { formSupport } from "../src/components/plugin-config-schema"

const DIALECT = "https://json-schema.org/draft/2020-12/schema"

const SCHEMA = {
  $schema: DIALECT,
  type: "object",
  required: ["mode"],
  properties: {
    mode: { title: "登录方式", type: "string", enum: ["password", "token"], default: "password" },
    account: {
      title: "账号信息",
      type: "object",
      properties: {
        username: { title: "用户名", type: "string", minLength: 1 },
        password: { title: "密码", type: "string", writeOnly: true },
        token: { title: "访问令牌", type: "string", writeOnly: true },
      },
    },
    remember: { title: "记住登录状态", type: "boolean", default: true },
    retry_limit: { title: "重试次数", type: "integer", default: 3 },
    scopes: { title: "权限范围", type: "array", items: { type: "string", enum: ["read", "write"] } },
  },
  oneOf: [
    {
      properties: { mode: { const: "password" }, account: { required: ["username", "password"] } },
      required: ["account"],
    },
    { properties: { mode: { const: "token" }, account: { required: ["token"] } }, required: ["account"] },
  ],
}

function state(overrides: Partial<SessionPluginConfigState> = {}): SessionPluginConfigState {
  return {
    state: "required",
    reason: null,
    schema: SCHEMA,
    values: {},
    write_only: [],
    revision: null,
    errors: [],
    ...overrides,
  }
}

function renderForm(
  config: SessionPluginConfigState,
  extra: Partial<Parameters<typeof SessionPluginConfigForm>[0]> = {},
) {
  const onSubmit = vi.fn()
  const onCancel = vi.fn()
  render(
    <SessionPluginConfigForm
      config={config}
      submitting={false}
      errors={extra.errors ?? []}
      failure={extra.failure ?? null}
      onSubmit={onSubmit}
      onCancel={onCancel}
    />,
  )
  return { onSubmit, onCancel }
}

describe("内置示例插件的配置声明", () => {
  it("可以被共享表单完整呈现，且有可用的分支切换", () => {
    expect(formSupport(demoLoginSchema)).toBeNull()
  })

  it("渲染出账号、令牌与其余业务字段", async () => {
    renderForm(state({ schema: demoLoginSchema as Record<string, unknown> }))
    expect(screen.getByLabelText("用户名")).toBeTruthy()
    expect(screen.getByLabelText("密码")).toBeTruthy()
    expect(screen.getByLabelText("访问令牌")).toBeTruthy()
    expect(screen.getByText("权限范围")).toBeTruthy()
    expect(screen.getByRole("combobox", { name: "配置方式" })).toBeTruthy()
  })
})

describe("SessionPluginConfigForm", () => {
  it("连续输入时保留分支字段的 DOM 和焦点", () => {
    renderForm(state({ schema: demoLoginSchema as Record<string, unknown> }))
    for (const label of ["用户名", "密码"]) {
      const input = screen.getByLabelText(label) as HTMLInputElement
      input.focus()
      for (const value of ["a", "ab", "abc"]) {
        fireEvent.change(input, { target: { value } })
        expect(screen.getByLabelText(label)).toBe(input)
        expect(document.activeElement).toBe(input)
        expect(input.value).toBe(value)
      }
    }
  })

  it("allOf 公共字段与 anyOf 分支只呈现一套可填写字段", () => {
    const { onSubmit } = renderForm(state({ schema: { type: "object",
      allOf: [{ properties: { name: { type: "string", title: "名称" } } }],
      anyOf: [
        { title: "短名称", properties: { mode: { const: "short" }, name: { maxLength: 8 } } },
        { title: "长名称", properties: { mode: { const: "long" }, name: { maxLength: 80 } } },
      ],
    } }))
    expect(screen.getAllByLabelText("名称")).toHaveLength(1)
    fireEvent.change(screen.getByRole("combobox", { name: "配置方式" }), { target: { value: "1" } })
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "alice" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(onSubmit.mock.calls[0][0].set).toContainEqual({ path: "/name", value: "alice" })
    expect(onSubmit.mock.calls[0][0].set).toContainEqual({ path: "/mode", value: "long" })
  })

  it("连续删除秘密数组项后仍保留剩余秘密，并可追加新项", () => {
    const { onSubmit } = renderForm(state({
      schema: { type: "object", properties: {
        accounts: { type: "array", items: { type: "object", properties: {
          name: { type: "string", title: "名称" }, token: { type: "string", title: "令牌", writeOnly: true },
        } } },
      } },
      values: { accounts: [{ name: "a" }, { name: "b" }, { name: "c" }] },
      write_only: ["/accounts/0/token", "/accounts/1/token", "/accounts/2/token"],
    }))
    fireEvent.click(screen.getAllByRole("button", { name: "删除" })[0])
    fireEvent.click(screen.getAllByRole("button", { name: "删除" })[0])
    expect((screen.getByLabelText("令牌") as HTMLInputElement).placeholder).toBe("已填写，留空保持不变")
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "updated" } })
    fireEvent.click(screen.getByRole("button", { name: "添加一项" }))
    fireEvent.change(screen.getAllByLabelText("令牌")[1], { target: { value: "new-token" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(onSubmit.mock.calls[0][0]).toEqual({ set: [{ path: "/accounts/2/name", value: "updated" }, { path: "/accounts/3/token", value: "new-token" }], remove: ["/accounts/1", "/accounts/0"] })
    expect(JSON.stringify(onSubmit.mock.calls)).not.toContain("blade-retained-")
  })

  it("删除尚未保存的新项不会留下数组下标缺口", () => {
    const { onSubmit } = renderForm(state({ schema: { type: "object", properties: { entries: { type: "array", items: { type: "string", title: "内容" } } } } }))
    fireEvent.click(screen.getByRole("button", { name: "添加一项" }))
    fireEvent.change(screen.getByLabelText("内容"), { target: { value: "discarded" } })
    fireEvent.click(screen.getByRole("button", { name: "删除" }))
    fireEvent.click(screen.getByRole("button", { name: "添加一项" }))
    fireEvent.change(screen.getByLabelText("内容"), { target: { value: "kept" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(onSubmit.mock.calls[0][0]).toEqual({ set: [{ path: "/entries/0", value: "kept" }], remove: [] })
  })

  it("切换独有字段分支会删除旧秘密并提交新秘密", () => {
    const { onSubmit } = renderForm(state({ schema: { type: "object", oneOf: [
      { title: "账号密码", properties: { mode: { const: "password" }, password: { type: "string", title: "密码", writeOnly: true } }, required: ["mode", "password"] },
      { title: "令牌", properties: { mode: { const: "token" }, token: { type: "string", title: "令牌", writeOnly: true } }, required: ["mode", "token"] },
    ] }, values: { mode: "password" }, write_only: ["/password"] }))
    fireEvent.change(screen.getByRole("combobox", { name: "配置方式" }), { target: { value: "1" } })
    expect(screen.queryByLabelText("密码")).toBeNull()
    fireEvent.change(screen.getByLabelText("令牌"), { target: { value: "fresh-token" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(onSubmit.mock.calls[0][0]).toEqual({ set: [{ path: "/mode", value: "token" }, { path: "/token", value: "fresh-token" }], remove: ["/password"] })
  })

  it("可空对象、数组、布尔保留 null 类型并支持恢复编辑", () => {
    const { onSubmit } = renderForm(state({ schema: { type: "object", properties: {
      profile: { type: ["object", "null"], title: "账号", properties: { name: { type: "string", title: "名称" } } },
      flags: { type: ["array", "null"], title: "选项", items: { type: "string" } },
      enabled: { type: ["boolean", "null"], title: "启用" },
    } } }))
    for (const name of ["账号", "选项", "启用"]) fireEvent.click(screen.getByLabelText(`${name}：置为空值`))
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(onSubmit.mock.calls[0][0].set).toHaveLength(3)
    expect(onSubmit.mock.calls[0][0].set).toEqual(expect.arrayContaining([{ path: "/profile", value: null }, { path: "/flags", value: null }, { path: "/enabled", value: null }]))
    fireEvent.click(screen.getByLabelText("账号：置为空值"))
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "alice" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(onSubmit.mock.calls[1][0].set).toContainEqual({ path: "/profile/name", value: "alice" })
  })

  it("已保存的 null 对象可以改为空对象，秘密也可以显式设为 null", () => {
    const { onSubmit } = renderForm(state({ schema: { type: "object", properties: {
      profile: { type: ["object", "null"], title: "账号", properties: { name: { type: "string", title: "名称" } } },
      token: { type: ["string", "null"], title: "令牌", writeOnly: true },
    } }, values: { profile: null }, write_only: ["/token"] }))
    fireEvent.click(screen.getByLabelText("账号：置为空值"))
    fireEvent.click(screen.getByLabelText("令牌：置为空值"))
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(onSubmit.mock.calls[0][0]).toEqual({ set: [{ path: "/profile", value: {} }, { path: "/token", value: null }], remove: [] })
  })

  it("保留转义、空字段名和数字对象键，并能提交未勾选的必填布尔值", () => {
    const { onSubmit } = renderForm(state({ schema: { type: "object", properties: {
      "a/b~c": { type: "object", properties: { "0": { type: "string", title: "编号" } } },
      "": { type: "string", title: "空字段" },
      enabled: { type: "boolean", title: "开关" },
    }, required: ["enabled"] } }))
    fireEvent.change(screen.getByLabelText("编号"), { target: { value: "zero" } })
    fireEvent.change(screen.getByLabelText("空字段"), { target: { value: "empty" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(onSubmit.mock.calls[0][0].set).toEqual([
      { path: "/a~1b~0c/0", value: "zero" }, { path: "/", value: "empty" }, { path: "/enabled", value: false },
    ])
  })

  it("拒绝递归声明，允许分支独有字段", () => {
    expect(formSupport({ type: "object", properties: { nested: { $ref: "#/$defs/node" } }, $defs: { node: { type: "object", properties: { child: { $ref: "#/$defs/node" } } } } })).toMatch(/递归/)
    expect(formSupport({ ...SCHEMA, oneOf: [{ properties: { mode: { const: "token" }, hidden: { type: "string" } } }] })).toBeNull()
  })

  it("含秘密字段的列表追加只提交新叶子，保留旧秘密", () => {
    const { onSubmit } = renderForm(state({ schema: { type: "object", properties: { accounts: { type: "array", items: { type: "object", properties: { token: { type: "string", title: "令牌", writeOnly: true } } } } } }, values: { accounts: [{}] }, write_only: ["/accounts/0/token"] }))
    fireEvent.click(screen.getByRole("button", { name: "添加一项" }))
    fireEvent.change(screen.getAllByLabelText("令牌")[1], { target: { value: "new-token" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(onSubmit.mock.calls[0][0]).toEqual({ set: [{ path: "/accounts/1/token", value: "new-token" }], remove: [] })
  })

  it("按声明渲染字段，写入的 set 保留类型与路径", () => {
    const { onSubmit } = renderForm(state())

    fireEvent.change(screen.getByRole("combobox", { name: "配置方式" }), { target: { value: "1" } })
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } })
    fireEvent.change(screen.getByLabelText("重试次数"), { target: { value: "7" } })
    fireEvent.click(screen.getByLabelText(/记住登录状态/))
    fireEvent.click(screen.getByRole("button", { name: "保存" }))

    const draft = onSubmit.mock.calls[0][0]
    const byPath = new Map(draft.set.map((item: { path: string; value: unknown }) => [item.path, item.value]))
    expect(byPath.get("/mode")).toBe("token")
    expect(byPath.get("/account/username")).toBe("alice")
    expect(byPath.get("/retry_limit")).toBe(7)
    expect(byPath.get("/remember")).toBe(true)
    expect(draft.remove).toEqual([])
  })

  it("秘密字段不回显：留空保持不变，输入即提交，清除即删除", () => {
    const filled = state({ write_only: ["/account/password"] })
    const { onSubmit } = renderForm(filled)

    const password = screen.getByLabelText("密码") as HTMLInputElement
    expect(password.value).toBe("")
    expect(password.placeholder).toBe("已填写，留空保持不变")
    expect(screen.getByText("已保存，留空保持不变")).toBeTruthy()

    fireEvent.change(password, { target: { value: "s3cret" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    const draft = onSubmit.mock.calls[0][0]
    expect(draft.set).toContainEqual({ path: "/account/password", value: "s3cret" })
    expect(draft.remove).toEqual([])
  })

  it("清除已保存的秘密会显式删除该字段", () => {
    const { onSubmit } = renderForm(state({ write_only: ["/account/token"], values: { mode: "token" } }))
    fireEvent.click(screen.getByRole("button", { name: "清除已保存的值" }))
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    expect(onSubmit.mock.calls[0][0].remove).toEqual(["/account/token"])
  })

  it("分支切换后必填提示跟着变", () => {
    renderForm(state())
    expect(screen.getByLabelText("密码").getAttribute("aria-required")).toBe("true")
    expect(screen.getByLabelText("访问令牌").getAttribute("aria-required")).toBe("false")
    fireEvent.change(screen.getByRole("combobox", { name: "配置方式" }), { target: { value: "1" } })
    expect(screen.getByLabelText("密码").getAttribute("aria-required")).toBe("false")
    expect(screen.getByLabelText("访问令牌").getAttribute("aria-required")).toBe("true")
  })

  it("列表追加只提交新增项，保留已有值", () => {
    const { onSubmit } = renderForm(state({ values: { scopes: ["read"] } }))
    fireEvent.click(screen.getByRole("button", { name: "添加一项" }))
    fireEvent.change(screen.getAllByRole("combobox").at(-1)!, { target: { value: "1" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    const scopes = onSubmit.mock.calls[0][0].set.find(
      (item: { path: string }) => item.path === "/scopes/1",
    )
    expect(scopes.value).toBe("write")
  })

  it("服务端逐项错误落到对应字段", () => {
    renderForm(state({ values: { mode: "token", account: { token: "" } } }), {
      errors: [{ path: "/account/token", message: "缺少必填项" }],
    })
    expect(screen.getByText("缺少必填项")).toBeTruthy()
  })

  it("无法呈现的声明直接说明原因，不给假的编辑入口", () => {
    renderForm(
      state({
        schema: {
          $schema: DIALECT,
          type: "object",
          properties: { config: { type: "object", patternProperties: { "^x": { type: "string" } } } },
        },
      }),
    )
    expect(screen.getByText(/patternProperties/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull()
  })

  it("声明缺字段结构时明确报错", () => {
    renderForm(state({ schema: { $schema: DIALECT, type: "array" } }))
    expect(screen.getByText("配置声明的根节点必须是对象")).toBeTruthy()
  })
})

function clientWith(overrides: Record<string, unknown>) {
  return { sessions: overrides } as unknown as BladeClient
}

const plugin: SessionPlugin = {
  name: "demo-login",
  display_name: "示例登录",
  icon: null,
  installed: true,
  active: true,
  projected: true,
  status: "required",
  config: "required",
}

describe("SessionPluginConfigDialog", () => {
  it("切换插件后忽略旧读取结果", async () => {
    let finishOld!: (value: unknown) => void
    const getSessionPluginConfig = vi.fn()
      .mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve }))
      .mockResolvedValue({ config: state({ values: { account: { username: "new-user" } } }) })
    const client = clientWith({ getSessionPluginConfig })
    const view = render(<SessionPluginConfigDialog client={client} sessionId="s1" plugin={plugin} onClose={vi.fn()} />)
    view.rerender(<SessionPluginConfigDialog client={client} sessionId="s1" plugin={{ ...plugin, name: "other" }} onClose={vi.fn()} />)
    await screen.findByDisplayValue("new-user")
    await act(async () => { finishOld({ config: state({ values: { account: { username: "old-user" } } }) }) })
    expect(screen.queryByDisplayValue("old-user")).toBeNull()
    expect(screen.getByDisplayValue("new-user")).toBeTruthy()
  })

  it("读取、保存成功后回传最新状态", async () => {
    const getSessionPluginConfig = vi.fn().mockResolvedValue({ plugin: "demo-login", config: state() })
    const saved = state({ state: "configured", revision: "sha256:1", values: { mode: "token" }, write_only: ["/account/token"] })
    const updateSessionPluginConfig = vi.fn().mockResolvedValue({ plugin: "demo-login", config: saved })
    const onSaved = vi.fn()
    const client = clientWith({ getSessionPluginConfig, updateSessionPluginConfig })

    render(
      <SessionPluginConfigDialog client={client} sessionId="s1" plugin={plugin} onSaved={onSaved} onClose={vi.fn()} />,
    )
    await screen.findByRole("combobox", { name: "配置方式" })
    fireEvent.change(screen.getByRole("combobox", { name: "配置方式" }), { target: { value: "1" } })
    fireEvent.change(screen.getByLabelText("访问令牌"), { target: { value: "t-1" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved))
    const body = updateSessionPluginConfig.mock.calls[0][2]
    expect(body.expected_revision).toBeNull()
    expect(body.set).toContainEqual({ path: "/account/token", value: "t-1" })
  })

  it("保存相同秘密且 revision 不变时也清空编辑态秘密", async () => {
    const saved = state({ state: "configured", revision: "sha256:1", values: { mode: "token" }, write_only: ["/account/token"] })
    const updateSessionPluginConfig = vi.fn().mockResolvedValue({ config: saved })
    const client = clientWith({ getSessionPluginConfig: vi.fn().mockResolvedValue({ config: saved }), updateSessionPluginConfig })
    render(<SessionPluginConfigDialog client={client} sessionId="s1" plugin={plugin} onClose={vi.fn()} />)
    const input = await screen.findByLabelText("访问令牌")
    fireEvent.change(input, { target: { value: "same-secret" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() => expect((screen.getByLabelText("访问令牌") as HTMLInputElement).value).toBe(""))
    expect(updateSessionPluginConfig).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText("访问令牌").getAttribute("placeholder")).toContain("已填写")
  })

  it("校验失败时按字段展示服务端理由，且不关闭对话框", async () => {
    const getSessionPluginConfig = vi.fn().mockResolvedValue({ plugin: "demo-login", config: state() })
    const updateSessionPluginConfig = vi.fn().mockRejectedValue({
      response: {
        json: async () => ({
          detail: {
            code: "plugin_config_invalid",
            message: "配置未通过校验",
            errors: [{ path: "/mode", message: "取值不在允许的选项内" }],
          },
        }),
      },
    })
    const onSaved = vi.fn()
    const client = clientWith({ getSessionPluginConfig, updateSessionPluginConfig })

    render(
      <SessionPluginConfigDialog client={client} sessionId="s1" plugin={plugin} onSaved={onSaved} onClose={vi.fn()} />,
    )
    await screen.findByRole("combobox", { name: "配置方式" })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))

    await screen.findByText("配置未通过校验")
    expect(screen.getByText("取值不在允许的选项内")).toBeTruthy()
    expect(onSaved).not.toHaveBeenCalled()
  })

  it("版本冲突时重新读取，而不是覆盖别人的修改", async () => {
    const getSessionPluginConfig = vi
      .fn()
      .mockResolvedValueOnce({ plugin: "demo-login", config: state() })
      .mockResolvedValueOnce({ plugin: "demo-login", config: state({ revision: "sha256:2" }) })
    const updateSessionPluginConfig = vi.fn().mockRejectedValue({
      response: {
        json: async () => ({
          detail: { code: "plugin_config_conflict", message: "配置已被其他修改更新", revision: "sha256:2" },
        }),
      },
    })
    const client = clientWith({ getSessionPluginConfig, updateSessionPluginConfig })

    render(
      <SessionPluginConfigDialog client={client} sessionId="s1" plugin={plugin} onClose={vi.fn()} />,
    )
    await screen.findByRole("combobox", { name: "配置方式" })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))

    await screen.findByText("配置已被其他修改更新")
    await waitFor(() => expect(getSessionPluginConfig).toHaveBeenCalledTimes(2))
  })

  it("读取失败时给出重试入口", async () => {
    const getSessionPluginConfig = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ plugin: "demo-login", config: state() })
    const client = clientWith({ getSessionPluginConfig, updateSessionPluginConfig: vi.fn() })

    render(<SessionPluginConfigDialog client={client} sessionId="s1" plugin={plugin} onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole("button", { name: "重试" }))
    await screen.findByRole("combobox", { name: "配置方式" })
  })
})

const activePlugin: SessionPlugin = {
  ...plugin,
  status: "valid",
  config: "configured",
}

describe("SessionPluginSelector 与配置", () => {
  it("首次激活要求配置时自动打开表单，保存后继续首次准备", async () => {
    const listSessionPlugins = vi
      .fn()
      .mockResolvedValueOnce({ plugins: [{ ...plugin, active: false, status: "not_prepared" }] })
      .mockResolvedValue({ plugins: [plugin] })
    const setSessionPluginActivation = vi
      .fn()
      .mockResolvedValueOnce({ plugin: { name: "demo-login", active: true, status: "required", reason: "插件需要先填写配置" } })
      .mockResolvedValue({ plugin: { name: "demo-login", active: true, status: "valid", reason: null } })
    const getSessionPluginConfig = vi.fn().mockResolvedValue({ plugin: "demo-login", config: state() })
    const updateSessionPluginConfig = vi
      .fn()
      .mockResolvedValue({ plugin: "demo-login", config: state({ state: "configured", revision: "sha256:1" }) })
    const client = clientWith({
      listSessionPlugins,
      setSessionPluginActivation,
      getSessionPluginConfig,
      updateSessionPluginConfig,
    })

    render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    fireEvent.click(await screen.findByRole("checkbox", { name: "demo-login 会话激活" }))

    fireEvent.change(await screen.findByLabelText("访问令牌"), { target: { value: "t-1" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))

    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledTimes(2))
    expect(setSessionPluginActivation).toHaveBeenLastCalledWith("s1", "demo-login", true)
  })

  it("取消弹窗保留待配置状态，不偷偷改选择", async () => {
    const listSessionPlugins = vi.fn().mockResolvedValue({ plugins: [plugin] })
    const setSessionPluginActivation = vi.fn()
    const getSessionPluginConfig = vi.fn().mockResolvedValue({ plugin: "demo-login", config: state() })
    const updateSessionPluginConfig = vi.fn()
    const client = clientWith({
      listSessionPlugins,
      setSessionPluginActivation,
      getSessionPluginConfig,
      updateSessionPluginConfig,
    })

    render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    fireEvent.click(await screen.findByRole("button", { name: "填写配置" }))
    await screen.findByRole("combobox", { name: "配置方式" })
    fireEvent.click(screen.getByRole("button", { name: "取消" }))

    expect(await screen.findByRole("button", { name: "填写配置" })).toBeTruthy()
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(updateSessionPluginConfig).not.toHaveBeenCalled()
  })

  it("长显示名截断但可查到完整名称，勾选框不挤占文字", async () => {
    const longName = "企业客户关系管理与演示数据中心插件（测试环境）"
    const listSessionPlugins = vi.fn().mockResolvedValue({
      plugins: [{ ...plugin, display_name: longName }],
    })
    const client = clientWith({ listSessionPlugins })
    render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))

    const label = await screen.findByTitle(longName)
    expect(label.className).toContain("truncate")
    expect(label.className).toContain("min-w-0")
    expect(screen.getByRole("checkbox", { name: "demo-login 会话激活" }).className).toContain("shrink-0")
  })

  it("已运行的插件保存配置不会顺手重新激活", async () => {
    const listSessionPlugins = vi.fn().mockResolvedValue({ plugins: [activePlugin] })
    const setSessionPluginActivation = vi.fn()
    const getSessionPluginConfig = vi.fn().mockResolvedValue({ plugin: "demo-login", config: state({ state: "configured" }) })
    const updateSessionPluginConfig = vi
      .fn()
      .mockResolvedValue({ plugin: "demo-login", config: state({ state: "configured", revision: "sha256:2" }) })
    const client = clientWith({
      listSessionPlugins,
      setSessionPluginActivation,
      getSessionPluginConfig,
      updateSessionPluginConfig,
    })

    render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    fireEvent.click(await screen.findByRole("button", { name: "配置" }))
    await screen.findByLabelText("访问令牌")
    fireEvent.click(screen.getByRole("button", { name: "保存" }))

    await waitFor(() => expect(updateSessionPluginConfig).toHaveBeenCalledTimes(1))
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(await screen.findByText("配置已保存")).toBeTruthy()
  })
})
