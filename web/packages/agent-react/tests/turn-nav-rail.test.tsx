// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { TurnNavRail } from "../src/chat/TurnNavRail"

const items = [
  { id: "entry-1", title: "第一问" },
  { id: "entry-2", title: "第二问" },
  { id: "entry-3", title: "第三问" },
]

describe("TurnNavRail", () => {
  it("少于两条发言时不渲染：一条没有导航的意义", () => {
    const { container } = render(
      <TurnNavRail items={items.slice(0, 1)} activeTurnId={null} onSelectTurn={() => {}} />,
    )
    expect(container.querySelector("nav")).toBeNull()
  })

  it("定位中的提示不展开也看得见", () => {
    render(
      <TurnNavRail
        items={items}
        activeTurnId={null}
        loadingTurnId="entry-1"
        onSelectTurn={() => {}}
      />,
    )
    expect(screen.getByText("正在定位到这条发言…")).toBeTruthy()
  })

  it("定位失败给出提示，重试按钮再点那条发言", async () => {
    const onSelectTurn = vi.fn()
    render(
      <TurnNavRail
        items={items}
        activeTurnId={null}
        error="没能定位到这条发言，请重试。"
        failedTurnId="entry-2"
        onSelectTurn={onSelectTurn}
      />,
    )

    expect(screen.getByRole("alert").textContent).toContain("没能定位到这条发言")
    await act(async () => {
      screen.getByRole("button", { name: "重试" }).click()
    })
    expect(onSelectTurn).toHaveBeenCalledWith("entry-2")
  })
})
