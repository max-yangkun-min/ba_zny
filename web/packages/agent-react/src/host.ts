/**
 * 宿主接口：聊天界面需要、但只有宿主知道怎么做的业务动作。
 *
 * 只放少量动作，不透传路由对象、全局 store、QueryClient 或编辑器实例——组件
 * 拿到的永远是「做一件事」的函数。每个动作都可选：缺失时对应的按钮与菜单项
 * 不渲染（不是禁用），所以 `<blade-chat>` 不注入任何动作时只剩最小功能集。
 */
export interface BladeHost {
  /** 在宿主的工作区里打开会话中的文件（可带行号、显示名）。 */
  openWorkspaceFile?(target: { sessionId: string; path: string; line?: number; name?: string }): void | Promise<void>
  /** 打开预览（网页地址或会话里的端口）；本机地址由宿主决定在哪里打开（如沙盒浏览器）。 */
  openPreview?(target: { sessionId: string; url?: string; port?: number }): void | Promise<void>
  /** 跳转到另一个会话。 */
  openSession?(sessionId: string): void
  /** 跳转到项目。 */
  openProject?(projectId: string): void
  /** 上传输入框里选中的附件，返回可随消息发送的附件描述。 */
  uploadAttachments?(files: File[], context: { sessionId?: string }): Promise<HostAttachment[]>
  /** 查找已发送消息里的技能显示名称。 */
  resolveSkillName?(skillId: string): string | undefined
  /** 可在输入框里提及的技能清单。 */
  listSkills?(context: { sessionId?: string }): Promise<HostCatalogItem[]>
  /** 可在输入框里提及的知识库清单。 */
}

/** 宿主上传完成的附件。 */
export interface HostAttachment {
  name: string
  /** 会话工作区里的相对路径（上传到工作区时有）。 */
  path?: string
  /** 可直接访问的地址（上传到外部存储时有）。 */
  url?: string
  mimeType?: string
  size?: number
}

/** 技能、知识库等可提及条目。 */
export interface HostCatalogItem {
  id: string
  name: string
  description?: string
}
