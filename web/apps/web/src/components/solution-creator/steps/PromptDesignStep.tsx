import {
  useSolutionCreatorStore,
  usePromptDesign,
  useRoleDefinitions,
  useIsSaving,
} from "../../../stores/solution-creator-store"
import { FormField, WizardFooter, WizardStepLayout, textareaClassName } from "../wizard-ui"

interface PromptDesignStepProps {
  sessionId: string
}

export function PromptDesignStep({ sessionId }: PromptDesignStepProps) {
  const roleDefinitions = useRoleDefinitions()
  const promptDesign = usePromptDesign()
  const isSaving = useIsSaving()
  const updatePromptDesign = useSolutionCreatorStore((s) => s.updatePromptDesign)
  const updateRole = useSolutionCreatorStore((s) => s.updateRole)
  const setCurrentStep = useSolutionCreatorStore((s) => s.setCurrentStep)
  const markStepCompleted = useSolutionCreatorStore((s) => s.markStepCompleted)
  const saveToWorkspace = useSolutionCreatorStore((s) => s.saveToWorkspace)

  const selectedRole = roleDefinitions[0]

  const handleNext = async () => {
    if (selectedRole) {
      updateRole(selectedRole.id, { prompt_template: promptDesign.system_prompt })
    }
    await saveToWorkspace(sessionId)
    markStepCompleted("prompt-design")
    setCurrentStep("health-check")
  }

  const handleBack = () => setCurrentStep("role-definition")

  return (
    <WizardStepLayout
      title="提示词设计"
      description="编辑 AGENTS.md.j2 提示词模板，决定 AI 的角色行为与输出风格。"
      footer={
        <WizardFooter
          onBack={handleBack}
          onPrimary={() => void handleNext()}
          primaryLoading={isSaving}
        />
      }
    >
      <div className="space-y-4">
        <FormField
          label="AGENTS.md.j2"
          hint="支持 Jinja2 变量，如 {{ solution.name }}、{{ user.name }}"
        >
          <textarea
            value={promptDesign.system_prompt}
            onChange={(e) => updatePromptDesign({ system_prompt: e.target.value })}
            placeholder={`# {{ solution.name }}

你是一个智能助手。

## 核心能力

- 帮助用户完成任务
- 提供准确信息

## 工作原则

1. 理解用户需求
2. 提供准确回答`}
            className={`${textareaClassName()} min-h-[400px] font-mono text-xs`}
          />
        </FormField>

        <FormField label="开场白（initial_message）">
          <textarea
            value={promptDesign.user_greeting}
            onChange={(e) => updatePromptDesign({ user_greeting: e.target.value })}
            rows={3}
            placeholder="用户进入时看到的第一条消息..."
            className={textareaClassName()}
          />
        </FormField>
      </div>
    </WizardStepLayout>
  )
}
