import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { ContextCard } from "../src/components/ContextCard"

describe("ContextCard", () => {
  it("renders a business-facing card collapsed by default", () => {
    const { container } = render(
      <ContextCard
        context={{
          context_kind: "skill-catalog",
          context_key: "available-skills",
          context_name: "skill-catalog",
          context_order: 200,
          context_action: "published",
          context_revision: "sha256:skills",
          sources: [],
        }}
      />,
    )

    expect(screen.getByText("可用能力")).toBeTruthy()
    expect(container.querySelector("details")?.hasAttribute("open")).toBe(false)
    expect(container.textContent).not.toMatch(/published|revision|source\.kind/)
  })
})
