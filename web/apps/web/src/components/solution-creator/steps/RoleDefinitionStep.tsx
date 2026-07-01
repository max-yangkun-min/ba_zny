import { useState } from "react"
import { Plus, Trash2, Users } from "lucide-react"
import {
  useSolutionCreatorStore,
  useRoleDefinitions,
  useIsSaving,
} from "../../../stores/solution-creator-store"
import { FormField, WizardFooter, WizardStepLayout, inputClassName, textareaClassName } from "../wizard-ui"

interface RoleDefinitionStepProps {
  sessionId: string
}

export function RoleDefinitionStep({ sessionId }: RoleDefinitionStepProps) {
  const roleDefinitions = useRoleDefinitions()
  const isSaving = useIsSaving()
  const updateRole = useSolutionCreatorStore((s) => s.updateRole)
  const addRole = useSolutionCreatorStore((s) => s.addRole)
  const removeRole = useSolutionCreatorStore((s) => s.removeRole)
  const setCurrentStep = useSolutionCreatorStore((s) => s.setCurrentStep)
  const markStepCompleted = useSolutionCreatorStore((s) => s.markStepCompleted)
  const saveToWorkspace = useSolutionCreatorStore((s) => s.saveToWorkspace)

  const [selectedRoleId, setSelectedRoleId] = useState<string>(roleDefinitions[0]?.id || "")
  const selectedRole = roleDefinitions.find((role) => role.id === selectedRoleId)

  const handleNext = async () => {
    await saveToWorkspace(sessionId)
    markStepCompleted("role-definition")
    setCurrentStep("prompt-design")
  }

  const handleBack = () => setCurrentStep("skill-config")

  const handleAddRole = () => {
    const newRole = addRole()
    setSelectedRoleId(newRole.id)
  }

  return (
    <WizardStepLayout
      title="角色定义"
      description="定义 Solution 的角色名称、描述和专属开场白。"
      footer={
        <WizardFooter
          onBack={handleBack}
          onPrimary={() => void handleNext()}
          primaryLoading={isSaving}
        />
      }
    >
      <div className="space-y-6">
        {/* 角色选择 */}
        <div className="flex items-center gap-2 flex-wrap">
          {roleDefinitions.map((role) => (
            <button
              key={role.id}
              type="button"
              onClick={() => setSelectedRoleId(role.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm transition-colors ${
                selectedRoleId === role.id
                  ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary)/8] text-[hsl(var(--foreground))]"
                  : "border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
              }`}
            >
              <Users size={14} />
              {role.name || role.id}
            </button>
          ))}
          <button
            type="button"
            onClick={handleAddRole}
            className="inline-flex items-center gap-1 rounded-lg border border-dashed border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
          >
            <Plus size={14} />
            添加角色
          </button>
          {roleDefinitions.length > 1 && selectedRoleId !== "default" && (
            <button
              type="button"
              onClick={() => {
                removeRole(selectedRoleId)
                setSelectedRoleId(roleDefinitions.find((r) => r.id !== selectedRoleId)?.id || "default")
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 px-3 py-1.5 text-sm text-red-400 hover:bg-red-500/10"
            >
              <Trash2 size={14} />
              删除
            </button>
          )}
        </div>

        {/* 编辑区 */}
        {selectedRole && (
          <div className="space-y-5 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
            <div className="grid gap-5 sm:grid-cols-2">
              <FormField label="角色 ID" hint="英文短横线命名">
                <input
                  type="text"
                  value={selectedRole.id}
                  onChange={(e) => updateRole(selectedRole.id, { id: e.target.value })}
                  placeholder="default"
                  className={inputClassName("font-mono")}
                  disabled={selectedRole.id === "default"}
                />
              </FormField>
              <FormField label="角色名称" required>
                <input
                  type="text"
                  value={selectedRole.name}
                  onChange={(e) => updateRole(selectedRole.id, { name: e.target.value })}
                  placeholder="如：智能助手"
                  className={inputClassName()}
                />
              </FormField>
            </div>

            <FormField label="角色描述">
              <textarea
                value={selectedRole.description}
                onChange={(e) => updateRole(selectedRole.id, { description: e.target.value })}
                rows={3}
                placeholder="描述这个角色的定位、语气与擅长领域..."
                className={textareaClassName()}
              />
            </FormField>

            <FormField label="角色专属开场白">
              <textarea
                value={selectedRole.initial_message}
                onChange={(e) => updateRole(selectedRole.id, { initial_message: e.target.value })}
                rows={3}
                placeholder="可选，覆盖 Solution 级别的开场白..."
                className={textareaClassName()}
              />
            </FormField>
          </div>
        )}
      </div>
    </WizardStepLayout>
  )
}
