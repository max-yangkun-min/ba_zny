// @tiptap/core 不是本包直接依赖;@tiptap/react 原样转出 core 的全部导出
import { Node, mergeAttributes } from "@tiptap/react"

/**
 * 工作流胶囊:/ 菜单选中工作流后插入的高亮 mention。
 *
 * 刻意不是 skillMention——那个节点序列化成 <skill>id</skill>,且行首会被判定为
 * 「本条消息绑定哪个技能」(composer-content.ts 的 LeadingSkillMention),工作流
 * 塞进去会被当成技能加载。本节点只负责显示胶囊,序列化回「运行工作流 X」纯文本,
 * 模型侧行为与手打文本完全一致。参数模板作为胶囊后的普通文本,用户可直接编辑。
 */
export const WorkflowMention = Node.create({
  name: "workflowMention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,

  addAttributes() {
    return {
      name: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-workflow") || "",
        renderHTML: (attributes: { name: string }) => ({ "data-workflow": attributes.name }),
      },
    }
  },

  parseHTML() {
    return [{ tag: "span[data-workflow]" }]
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        // 复用技能胶囊的现成样式(两个输入框的容器 class 都已带它的规则)
        class: "skill-mention-pill",
        "data-workflow": node.attrs.name,
      }),
      `运行工作流 ${node.attrs.name}`,
    ]
  },

  renderText({ node }) {
    return `运行工作流 ${node.attrs.name}`
  },
})
