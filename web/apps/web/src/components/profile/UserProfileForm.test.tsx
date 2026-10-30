// @vitest-environment jsdom

import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  createUserProfileFormValue,
  serializeUserProfileForm,
  UserProfileForm,
  type UserProfileFormValue,
} from "./UserProfileForm"

let container: HTMLDivElement
let root: Root
let currentValue: UserProfileFormValue

function Harness({ initialValue }: { initialValue: UserProfileFormValue }) {
  const [value, setValue] = useState(initialValue)
  currentValue = value
  return <UserProfileForm value={value} onChange={setValue} productName="客户助手" />
}

function renderForm(initialValue = createUserProfileFormValue()) {
  act(() => root.render(<Harness initialValue={initialValue} />))
}

function clickLabel(text: string, occurrence = 0) {
  const labels = Array.from(container.querySelectorAll("label")).filter(
    (label) => label.textContent?.trim() === text,
  )
  const input = labels[occurrence]?.querySelector("input")
  if (!input) throw new Error(`option not found: ${text}`)
  act(() => (input as HTMLInputElement).click())
}

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
  act(() => {
    setter?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe("共享用户资料表单", () => {
  it("使用公开配置中的产品名呈现身份文案", () => {
    renderForm()

    expect(container.textContent).toContain("先让 客户助手 更懂你")
    expect(container.textContent).toContain("你最希望 客户助手 帮你完成哪类工作？")
    expect(container.textContent).not.toContain("Blade AI")
  })

  it("空表单使用平衡档，并可以直接序列化", () => {
    expect(serializeUserProfileForm(createUserProfileFormValue())).toEqual({
      work_identity: [],
      primary_goal: [],
      coding_experience: null,
      result_preference: null,
      response_effort: 5,
    })
  })

  it("工作和任务支持多选，并允许各保留一个自定义补充", () => {
    renderForm()

    clickLabel("市场 / 运营")
    clickLabel("研发 / 工程")
    clickLabel("其他，我来补充", 0)
    const customInput = container.querySelector<HTMLInputElement>(
      '[aria-label="请补充你的工作类型"]',
    )
    setInput(customInput as HTMLInputElement, "  咨询顾问  ")
    clickLabel("分析和整理信息")
    clickLabel("写文档、方案或汇报材料")
    clickLabel("我不写代码")
    clickLabel("最终实现效果和使用方法")

    expect(serializeUserProfileForm(currentValue)).toEqual({
      work_identity: ["市场 / 运营", "研发 / 工程", "咨询顾问"],
      primary_goal: ["分析和整理信息", "写文档、方案或汇报材料"],
      coding_experience: "我不写代码",
      result_preference: "最终实现效果和使用方法",
      response_effort: 5,
    })
  })

  it("已有单项资料按多选中的一个选项回显", () => {
    renderForm(
      createUserProfileFormValue({
        work_identity: ["供应链"],
        primary_goal: ["分析和整理信息"],
        coding_experience: null,
        result_preference: null,
        response_effort: 9,
      }),
    )

    expect(
      container.querySelector<HTMLInputElement>('[aria-label="请补充你的工作类型"]')?.value,
    ).toBe("供应链")
    expect(
      Array.from(container.querySelectorAll("label")).find(
        (label) => label.textContent?.trim() === "分析和整理信息",
      )?.querySelector("input")?.checked,
    ).toBe(true)
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="回答速度与质量偏好"]')?.value,
    ).toBe("9")
  })

  it("拖动回答偏好后按 0 到 10 的整数保存", () => {
    renderForm()

    const slider = container.querySelector<HTMLInputElement>(
      '[aria-label="回答速度与质量偏好"]',
    )
    expect(slider?.value).toBe("5")
    setInput(slider as HTMLInputElement, "10")

    expect(currentValue.response_effort).toBe(10)
    expect(serializeUserProfileForm(currentValue).response_effort).toBe(10)
    expect(container.textContent).toContain("显著延长等待时间")
  })
})

describe("Auth 配置的问卷", () => {
  it.each([0, 5, 9])("仅回答偏好 %s 时按实际旧资料回显", (effort) => {
    const initial = createUserProfileFormValue({
      work_identity: [], primary_goal: [], coding_experience: null, result_preference: null,
      response_effort: effort,
      questionnaire: { revision: "new", definition: { enabled: true, title: "新问卷", description: "", questions: [] } },
    })
    renderForm(initial)
    if (effort === 5) {
      expect(initial.previous).toBeNull()
      expect(container.textContent).not.toContain("之前填写的资料")
    } else {
      expect(initial.previous).toMatchObject({ "回答速度与质量偏好": effort })
      expect(container.textContent).toContain("之前填写的资料")
      expect(container.textContent).toContain(String(effort))
    }
  })

  it("显示配置的问题与品牌，将答案绑定到同一份定义", () => {
    const initial = createUserProfileFormValue({ work_identity: [], primary_goal: [], coding_experience: null, result_preference: null, response_effort: 5, questionnaire: { revision: "revision-one", definition: { enabled: true, title: "欢迎使用 {product_name}", description: "自定义说明", questions: [{ id: "department", kind: "multiple", title: "你属于哪个部门？", options: ["审计", "风控"], prompt_label: "所属部门", prompt_hint: "只供智能体理解的内部说明", help_text: "请按实际工作填写", allow_other: false }] } } })
    renderForm(initial)
    expect(container.textContent).toContain("请按实际工作填写")
    expect(container.textContent).not.toContain("只供智能体理解的内部说明")
    expect(container.textContent).toContain("欢迎使用 客户助手")
    expect(container.textContent).toContain("你属于哪个部门？")
    expect(container.textContent).not.toContain("财务")
    clickLabel("风控")
    expect(serializeUserProfileForm(currentValue)).toEqual({ questionnaire_revision: "revision-one", answers: { department: ["风控"] } })
  })
})
