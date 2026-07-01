import { useMemo } from "react"
import { useSolutionCreatorStore, useBasicInfo, useIsSaving } from "../../../stores/solution-creator-store"
import { LayoutType } from "@blade-hq/agent-kit/react"
import { FormField, WizardFooter, WizardStepLayout, inputClassName, textareaClassName } from "../wizard-ui"

interface BasicInfoStepProps {
  sessionId: string
}

const LAYOUT_OPTIONS: Array<{ id: LayoutType; label: string }> = [
  { id: LayoutType.Default, label: "标准对话" },
  { id: LayoutType.SkillEditor, label: "技能编辑器" },
  { id: LayoutType.BladeCoa, label: "工作台" },
]

export function BasicInfoStep({ sessionId }: BasicInfoStepProps) {
  const basicInfo = useBasicInfo()
  const isSaving = useIsSaving()
  const updateBasicInfo = useSolutionCreatorStore((s) => s.updateBasicInfo)
  const setCurrentStep = useSolutionCreatorStore((s) => s.setCurrentStep)
  const markStepCompleted = useSolutionCreatorStore((s) => s.markStepCompleted)
  const validateCurrentStep = useSolutionCreatorStore((s) => s.validateCurrentStep)
  const saveToWorkspace = useSolutionCreatorStore((s) => s.saveToWorkspace)

  const errors = useMemo(() => validateCurrentStep(), [validateCurrentStep])

  const handleNext = async () => {
    const currentErrors = validateCurrentStep()
    if (currentErrors.length > 0) return
    await saveToWorkspace(sessionId)
    markStepCompleted("basic-config")
    setCurrentStep("skill-config")
  }

  return (
    <WizardStepLayout
      title="基本信息"
      description="配置 Solution 的名称、ID、布局等基本信息。"
      footer={
        <WizardFooter
          showBack={false}
          onPrimary={() => void handleNext()}
          primaryDisabled={errors.length > 0}
          primaryLoading={isSaving}
        />
      }
    >
      <div className="space-y-5">
        <div className="grid gap-5 sm:grid-cols-2">
          <FormField label="ID" required error={errors.find((e) => e.field === "id")?.message} hint="英文小写+短横线">
            <input
              type="text"
              value={basicInfo.id}
              onChange={(e) => updateBasicInfo({ id: e.target.value.replace(/\s/g, "-").toLowerCase() })}
              placeholder="my-solution"
              className={inputClassName("font-mono")}
            />
          </FormField>
          <FormField label="名称" required error={errors.find((e) => e.field === "name")?.message}>
            <input
              type="text"
              value={basicInfo.name}
              onChange={(e) => updateBasicInfo({ name: e.target.value })}
              placeholder="我的解决方案"
              className={inputClassName()}
            />
          </FormField>
        </div>

        <div className="grid gap-5 sm:grid-cols-3">
          <FormField label="版本" required error={errors.find((e) => e.field === "version")?.message}>
            <input
              type="text"
              value={basicInfo.version}
              onChange={(e) => updateBasicInfo({ version: e.target.value })}
              placeholder="0.1.0"
              className={inputClassName("font-mono")}
            />
          </FormField>

          <FormField label="布局">
            <select
              value={basicInfo.layout_type}
              onChange={(e) => updateBasicInfo({ layout_type: e.target.value as LayoutType })}
              className={inputClassName()}
            >
              {LAYOUT_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>{opt.label}</option>
              ))}
            </select>
          </FormField>

          <FormField label="初始模式">
            <select
              value={basicInfo.initial_mode}
              onChange={(e) => updateBasicInfo({ initial_mode: e.target.value as "planning" | "executing" })}
              className={inputClassName()}
            >
              <option value="executing">执行模式</option>
              <option value="planning">规划模式</option>
            </select>
          </FormField>
        </div>

        <FormField label="描述">
          <textarea
            value={basicInfo.description}
            onChange={(e) => updateBasicInfo({ description: e.target.value })}
            rows={3}
            placeholder="一句话说明这个 Solution 解决什么问题..."
            className={textareaClassName()}
          />
        </FormField>

        <FormField label="开场白（initial_message）">
          <textarea
            value={basicInfo.initial_message}
            onChange={(e) => updateBasicInfo({ initial_message: e.target.value })}
            rows={4}
            placeholder="用户进入时看到的第一条 AI 消息..."
            className={textareaClassName()}
          />
        </FormField>
      </div>
    </WizardStepLayout>
  )
}
