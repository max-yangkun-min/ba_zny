import { useCallback, useEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { toast } from "sonner"
import {
  buildUploadAddError,
  collectDroppedFiles,
  validateProjectUploadFiles,
  waitForUploadParsingPaint,
} from "./upload-files"

/**
 * 新建项目弹窗的项目文件状态：已选文件、选择/解析中的等待态、错误提示。
 * 文件选择框取消时浏览器不一定派发 cancel，所以同时靠窗口重新获得焦点收起等待态。
 */
export function useProjectUpload() {
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([])
  const [uploadError, setUploadError] = useState("")
  const [submitError, setSubmitError] = useState("")
  const [isAwaitingUploadSelection, setIsAwaitingUploadSelection] = useState(false)
  const [isParsingUpload, setIsParsingUpload] = useState(false)
  const [isDragOver, setIsDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const isParsingUploadRef = useRef(false)

  useEffect(() => {
    isParsingUploadRef.current = isParsingUpload
  }, [isParsingUpload])

  useEffect(() => {
    if (!isAwaitingUploadSelection) return
    const onFocus = () => {
      window.setTimeout(() => {
        if (!isParsingUploadRef.current) setIsAwaitingUploadSelection(false)
      }, 300)
    }
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [isAwaitingUploadSelection])

  const isCheckingUpload = isAwaitingUploadSelection || isParsingUpload

  const startUploadSelection = useCallback(() => {
    flushSync(() => {
      setIsAwaitingUploadSelection(true)
      setUploadError("")
      setSubmitError("")
    })
  }, [])

  const cancelUploadSelection = useCallback(() => {
    setIsAwaitingUploadSelection(false)
  }, [])

  useEffect(() => {
    const fileInput = fileInputRef.current
    const folderInput = folderInputRef.current
    fileInput?.addEventListener("cancel", cancelUploadSelection)
    folderInput?.addEventListener("cancel", cancelUploadSelection)
    return () => {
      fileInput?.removeEventListener("cancel", cancelUploadSelection)
      folderInput?.removeEventListener("cancel", cancelUploadSelection)
    }
  }, [cancelUploadSelection])

  const addParsedFiles = useCallback((incoming: FileList | File[]) => {
    const arr = Array.from(incoming)
    if (arr.length === 0) return
    setUploadedFiles((prev) => {
      const existing = new Set(prev.map((f) => `${f.webkitRelativePath || f.name}:${f.size}`))
      const unique = arr.filter((f) => !existing.has(`${f.webkitRelativePath || f.name}:${f.size}`))
      const next = [...prev, ...unique]
      const error = validateProjectUploadFiles(next)
      if (error) {
        const message = buildUploadAddError(error)
        setUploadError(message)
        toast.error(message)
        return prev
      }
      setUploadError("")
      setSubmitError("")
      return next
    })
  }, [])

  const addFiles = useCallback(
    async (incoming: FileList | File[]) => {
      const files = Array.from(incoming)
      if (files.length === 0) {
        setIsAwaitingUploadSelection(false)
        return
      }
      setIsAwaitingUploadSelection(false)
      setIsParsingUpload(true)
      setUploadError("")
      setSubmitError("")
      try {
        await waitForUploadParsingPaint()
        addParsedFiles(files)
      } finally {
        setIsParsingUpload(false)
      }
    },
    [addParsedFiles],
  )

  const addDroppedFiles = useCallback(
    async (dataTransfer: DataTransfer) => {
      setIsParsingUpload(true)
      setUploadError("")
      setSubmitError("")
      try {
        const filesPromise = collectDroppedFiles(dataTransfer)
        await waitForUploadParsingPaint()
        const files = await filesPromise
        if (files.length > 0) addParsedFiles(files)
      } catch (error) {
        const message = error instanceof Error ? error.message : "解析文件失败"
        setUploadError(`本次新增失败：${message}。已忽略本次新增文件，可继续用当前已选择文件创建。`)
        toast.error(message)
      } finally {
        setIsParsingUpload(false)
      }
    },
    [addParsedFiles],
  )

  const removeFile = useCallback((index: number) => {
    setUploadedFiles((prev) => {
      const next = prev.filter((_, i) => i !== index)
      const nextError = validateProjectUploadFiles(next)
      setUploadError(nextError ? buildUploadAddError(nextError) : "")
      if (!nextError) setSubmitError("")
      return next
    })
  }, [])

  const reset = useCallback(() => {
    setUploadedFiles([])
    setUploadError("")
    setSubmitError("")
    setIsAwaitingUploadSelection(false)
    setIsParsingUpload(false)
    setIsDragOver(false)
    if (fileInputRef.current) fileInputRef.current.value = ""
    if (folderInputRef.current) folderInputRef.current.value = ""
  }, [])

  /** 提交前再校验一遍：还在选择/解析文件，或文件超限时不提交，并把原因写到对应位置。 */
  const checkBeforeSubmit = useCallback((): boolean => {
    if (isCheckingUpload) {
      setSubmitError("正在选择或检查文件，请稍候")
      return false
    }
    const uploadValidationError = validateProjectUploadFiles(uploadedFiles)
    if (uploadValidationError) {
      setUploadError(buildUploadAddError(uploadValidationError))
      setSubmitError(uploadValidationError)
      toast.error(uploadValidationError)
      return false
    }
    setSubmitError("")
    return true
  }, [isCheckingUpload, uploadedFiles])

  return {
    uploadedFiles,
    uploadError,
    submitError,
    setSubmitError,
    isAwaitingUploadSelection,
    isParsingUpload,
    isCheckingUpload,
    isDragOver,
    setIsDragOver,
    fileInputRef,
    folderInputRef,
    startUploadSelection,
    addFiles,
    addDroppedFiles,
    removeFile,
    reset,
    checkBeforeSubmit,
  }
}
