import "../components/ship-attack/theme.css"
import { ShipAttackShell } from "../components/ship-attack/ShipAttackShell"

export function ShipAttackPage() {
  return (
    <div
      data-theme="light"
      className="h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
    >
      <ShipAttackShell />
    </div>
  )
}
