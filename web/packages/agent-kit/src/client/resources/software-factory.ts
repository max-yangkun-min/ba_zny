import type { BladeClient } from "../blade-client"

export interface SoftwareFactoryTopicModule {
  software_id: number
  topic_key: string
  topic_title: string
  topic_description: string
  module_key: string
  module_name: string
  required: boolean
  enabled: boolean
  order_index: number
  session_id: string | null
  sub_key: string
  label: string
  opt: string
  assignee_name: string | null
  assignee_type: string | null
  timeline_json: string
  created_at: string
  updated_at: string
}

export interface SoftwareFactoryModuleBlueprint {
  key: string
  name: string
  required: boolean
  order_index: number
}

export interface SoftwareFactorySoftware {
  id: number
  name: string
  description: string
  issue_session_id: string | null
  created_at: string
  updated_at: string
  module_blueprints: SoftwareFactoryModuleBlueprint[]
  topic_modules: SoftwareFactoryTopicModule[]
}

export interface CreateSoftwareFactorySoftwarePayload {
  name: string
  description?: string
}

export interface SoftwareFactorySharedFile {
  id: number
  software_id: number
  module_key: string
  module_name: string
  session_id: string
  file_path: string
  file_name: string
  created_at: string
  updated_at: string
}

export interface CreateSoftwareFactorySharedFilePayload {
  module_key: string
  session_id: string
  file_path: string
  file_name?: string
}

export interface SoftwareFactoryTopic {
  id: number
  software_id: number
  topic_key: string
  title: string
  description: string
  order_index: number
  created_at: string
  updated_at: string
}

export interface CodingTask {
  name: string
  path: string
  files: string[]
}

export interface CodingTaskTopic {
  topic_name: string
  tasks: CodingTask[]
}

export class SoftwareFactoryResource {
  constructor(private client: BladeClient) {}

  listSoftware(): Promise<SoftwareFactorySoftware[]> {
    return this.client.json("GET", "/api/software-factory/software")
  }

  getSoftware(softwareId: number): Promise<SoftwareFactorySoftware> {
    return this.client.json("GET", `/api/software-factory/software/${softwareId}`)
  }

  deleteSoftware(softwareId: number): Promise<{ ok: boolean }> {
    return this.client.json("DELETE", `/api/software-factory/software/${softwareId}`)
  }

  createSoftware(payload: CreateSoftwareFactorySoftwarePayload): Promise<SoftwareFactorySoftware> {
    return this.client.json("POST", "/api/software-factory/software", payload)
  }

  updateSoftware(
    softwareId: number,
    payload: { name?: string; description?: string },
  ): Promise<SoftwareFactorySoftware> {
    return this.client.json("PATCH", `/api/software-factory/software/${softwareId}`, payload)
  }

  bindTopicModuleSession(
    softwareId: number,
    topicKey: string,
    moduleKey: string,
    sessionId: string,
    assignee?: { name?: string | null; type?: string | null },
  ): Promise<SoftwareFactorySoftware> {
    return this.client.json(
      "PATCH",
      `/api/software-factory/software/${softwareId}/topics/${topicKey}/modules/${moduleKey}/session`,
      {
        session_id: sessionId,
        assignee_name: assignee?.name ?? null,
        assignee_type: assignee?.type ?? null,
      },
    )
  }

  submitModuleForReview(
    softwareId: number,
    topicKey: string,
    moduleKey: string,
    subKey = "default",
  ): Promise<SoftwareFactoryTopicModule> {
    return this.client.json(
      "POST",
      `/api/software-factory/software/${softwareId}/topics/${topicKey}/modules/${moduleKey}/submit-review`,
      { sub_key: subKey },
    )
  }

  completeModule(
    softwareId: number,
    topicKey: string,
    moduleKey: string,
    subKey = "default",
  ): Promise<SoftwareFactoryTopicModule> {
    return this.client.json(
      "POST",
      `/api/software-factory/software/${softwareId}/topics/${topicKey}/modules/${moduleKey}/complete`,
      { sub_key: subKey },
    )
  }

  reopenModule(
    softwareId: number,
    topicKey: string,
    moduleKey: string,
    subKey = "default",
  ): Promise<SoftwareFactoryTopicModule> {
    return this.client.json(
      "POST",
      `/api/software-factory/software/${softwareId}/topics/${topicKey}/modules/${moduleKey}/reopen`,
      { sub_key: subKey },
    )
  }

  listSharedFiles(softwareId: number): Promise<SoftwareFactorySharedFile[]> {
    return this.client.json("GET", `/api/software-factory/software/${softwareId}/shared-files`)
  }

  createSharedFile(
    softwareId: number,
    payload: CreateSoftwareFactorySharedFilePayload,
  ): Promise<SoftwareFactorySharedFile> {
    return this.client.json("POST", `/api/software-factory/software/${softwareId}/shared-files`, payload)
  }

  async uploadSoftwareDocuments(
    softwareId: number,
    files: File[],
  ): Promise<{ uploaded: string[]; failed: string[] }> {
    const formData = new FormData()
    for (const file of files) formData.append("files", file)
    const res = await this.client.formData(
      "POST",
      `/api/software-factory/software/${softwareId}/upload-documents`,
      formData,
    )
    return res.json()
  }

  ensureIssueSession(softwareId: number): Promise<{ session_id: string }> {
    return this.client.json("POST", `/api/software-factory/software/${softwareId}/issue-session`)
  }

  listCodingTasks(softwareId: number): Promise<{ topics: CodingTaskTopic[] }> {
    return this.client.json("GET", `/api/software-factory/software/${softwareId}/coding-tasks`)
  }

  startCoding(
    softwareId: number,
    payload: {
      topic_name: string
      task_paths: string[]
      assignee_name?: string | null
      assignee_type?: string | null
    },
  ): Promise<{ session_id: string; topic_name: string; task_names: string[] }> {
    return this.client.json("POST", `/api/software-factory/software/${softwareId}/start-coding`, payload)
  }

  readShareFileContent(softwareId: number, path: string): Promise<{ content: string }> {
    return this.client.json(
      "GET",
      `/api/software-factory/software/${softwareId}/share-file-content?path=${encodeURIComponent(path)}`,
    )
  }

  syncShare(softwareId: number): Promise<{ synced_sessions: string[] }> {
    return this.client.json("POST", `/api/software-factory/software/${softwareId}/sync-share`)
  }

  listTopics(softwareId: number): Promise<SoftwareFactoryTopic[]> {
    return this.client.json("GET", `/api/software-factory/software/${softwareId}/topics`)
  }

  replaceTopics(
    softwareId: number,
    topics: Array<{ topic_key: string; title: string; description?: string }>,
  ): Promise<SoftwareFactoryTopic[]> {
    return this.client.json("PUT", `/api/software-factory/software/${softwareId}/topics`, { topics })
  }

  getFactoryExportUrl(softwareId: number): string {
    return this.client.buildAuthedUrl(`/api/software-factory/software/${softwareId}/export`)
  }

  async importFactory(file: File): Promise<{ software_id: number; session_id_map: Record<string, string> }> {
    const formData = new FormData()
    formData.append("file", file)
    const res = await this.client.formData("POST", "/api/software-factory/software/import", formData)
    return res.json()
  }
}
