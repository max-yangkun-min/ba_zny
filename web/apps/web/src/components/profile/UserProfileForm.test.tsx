// @vitest-environment jsdom

import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  createUserProfileFormValue,
  OTHER_PROFILE_CHOICE,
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
  return <UserProfileForm value={value} onChange={setValue} />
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
  it("空表单可以直接序列化为四个空字段", () => {
    expect(serializeUserProfileForm(createUserProfileFormValue())).toEqual({
      work_identity: null,
      primary_goal: null,
      coding_experience: null,
      result_preference: null,
    })
  })

  it("选择其他后才展开补充输入，并按中文原文保存", () => {
    renderForm()

    expect(container.querySelector('[aria-label="请补充你的工作类型"]')).toBeNull()
    clickLabel("其他，我来补充", 0)

    const customInput = container.querySelector<HTMLInputElement>(
      '[aria-label="请补充你的工作类型"]',
    )
    expect(customInput).not.toBeNull()
    setInput(customInput as HTMLInputElement, "  咨询顾问  ")
    clickLabel("写文档、方案或汇报材料")
    clickLabel("我不写代码")
    clickLabel("最终实现效果和使用方法")

    expect(currentValue.work_identity_choice).toBe(OTHER_PROFILE_CHOICE)
    expect(serializeUserProfileForm(currentValue)).toEqual({
      work_identity: "咨询顾问",
      primary_goal: "写文档、方案或汇报材料",
      coding_experience: "我不写代码",
      result_preference: "最终实现效果和使用方法",
    })
  })

  it("已有的自定义中文值回显为其他输入", () => {
    renderForm(
      createUserProfileFormValue({
        work_identity: "供应链",
        primary_goal: null,
        coding_experience: null,
        result_preference: null,
      }),
    )

    const customInput = container.querySelector<HTMLInputElement>(
      '[aria-label="请补充你的工作类型"]',
    )
    expect(customInput?.value).toBe("供应链")
  })
})
