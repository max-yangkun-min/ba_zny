import { useState, useEffect } from "react"
import { Upload, Key, AlertCircle, CheckCircle2, Info, RefreshCw } from "lucide-react"
import {
  getDeviceUuid,
  validateLicense,
  getLicenseStatus,
  uploadLicense,
} from "@blade-hq/agent-kit/api/licenses"

interface ValidateResult {
  version?: string
  expired?: number
  validate: boolean
  remaining_days?: number
  remaining_hours?: number
  message?: string
  device_uuid?: string
}

export function LicenseView() {
  const [deviceUuid, setDeviceUuid] = useState<string>("")
  const [licenseEnabled, setLicenseEnabled] = useState<boolean>(false)
  const [validateResult, setValidateResult] = useState<ValidateResult | null>(null)
  const [lastValidateTime, setLastValidateTime] = useState<string>("")
  const [loading, setLoading] = useState(false)
  const [validating, setValidating] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string>("")
  const [uploadSuccess, setUploadSuccess] = useState<string>("")

  useEffect(() => {
    loadLicenseInfo()
  }, [])

  const loadLicenseInfo = async () => {
    setLoading(true)
    setError("")
    try {
      const [uuidRes, statusRes, validateRes] = await Promise.all([
        getDeviceUuid(),
        getLicenseStatus(),
        validateLicense(),
      ])

      setDeviceUuid(uuidRes.device_uuid)
      setLicenseEnabled(statusRes.enabled)
      setValidateResult(validateRes as ValidateResult)
      setLastValidateTime(new Date().toLocaleString("zh-CN"))
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载证书信息失败")
    } finally {
      setLoading(false)
    }
  }

  const handleValidate = async () => {
    setValidating(true)
    setError("")
    try {
      const validateRes = await validateLicense()
      setValidateResult(validateRes as ValidateResult)
      setLastValidateTime(new Date().toLocaleString("zh-CN"))
    } catch (err) {
      setError(err instanceof Error ? err.message : "验证证书失败")
    } finally {
      setValidating(false)
    }
  }

  const formatExpiredTime = (timestamp?: number) => {
    if (!timestamp) return "未知"
    return new Date(timestamp * 1000).toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
  }

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return

    setUploading(true)
    setError("")
    setUploadSuccess("")

    try {
      const result = await uploadLicense(file)
      setUploadSuccess(result.message)
      // 重新加载证书信息
      await loadLicenseInfo()
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传证书失败")
    } finally {
      setUploading(false)
      // 清空文件选择
      e.target.value = ""
    }
  }

  return (
    <div className="flex min-h-screen items-start justify-center bg-[hsl(var(--background))] p-8">
      <div className="w-full max-w-2xl space-y-6">
        {/* 标题 */}
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[hsl(var(--primary))]">
            <Key size={18} className="text-[hsl(var(--primary-foreground))]" />
          </div>
          <h1 className="text-2xl font-semibold text-[hsl(var(--foreground))]">证书管理</h1>
        </div>

        {/* 设备 UUID */}
        <div className="space-y-3 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6">
          <h2 className="flex items-center gap-2 text-sm font-medium text-[hsl(var(--foreground))]">
            <Info size={16} />
            设备 UUID
          </h2>
          <div className="rounded-lg bg-[hsl(var(--muted))] p-3">
            <code className="text-sm text-[hsl(var(--foreground))]">
              {loading ? "加载中..." : deviceUuid || "无法获取"}
            </code>
          </div>
        </div>

        {/* 证书状态 */}
        <div className="space-y-3 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium text-[hsl(var(--foreground))]">证书</h2>
            <button
              type="button"
              onClick={handleValidate}
              disabled={validating || loading}
              className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              <RefreshCw size={14} className={validating ? "animate-spin" : ""} />
              {validating ? "验证中..." : "重新验证"}
            </button>
          </div>

          {loading ? (
            <div className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <span className="text-sm text-[hsl(var(--muted-foreground))]">后端启用证书控制:</span>
                <span
                  className={`text-sm font-medium ${
                    licenseEnabled
                      ? "text-[hsl(var(--foreground))]"
                      : "text-[hsl(var(--muted-foreground))]"
                  }`}
                >
                  {licenseEnabled ? "是" : "否"}
                </span>
              </div>

              {validateResult && (
                <>
                  {/* 验证状态 */}
                  <div className="flex items-center gap-2">
                    {validateResult.validate ? (
                      <>
                        <CheckCircle2 size={16} className="text-green-500" />
                        <span className="text-sm font-medium text-green-600">证书有效</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle size={16} className="text-[hsl(var(--destructive))]" />
                        <span className="text-sm font-medium text-[hsl(var(--destructive))]">
                          证书无效
                        </span>
                      </>
                    )}
                  </div>

                  {/* 程序版本 */}
                  {validateResult.version && (
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-[hsl(var(--muted-foreground))]">
                        程序版本:
                      </span>
                      <span className="text-sm font-medium text-[hsl(var(--foreground))]">
                        {validateResult.version}
                      </span>
                    </div>
                  )}

                  {/* 过期时间 */}
                  {validateResult.expired && (
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-[hsl(var(--muted-foreground))]">
                        过期时间:
                      </span>
                      <span className="text-sm font-medium text-[hsl(var(--foreground))]">
                        {formatExpiredTime(validateResult.expired)}
                      </span>
                    </div>
                  )}

                  {/* 剩余天数和小时数 */}
                  {(validateResult.remaining_days !== undefined ||
                    validateResult.remaining_hours !== undefined) && (
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-[hsl(var(--muted-foreground))]">
                        剩余有效期:
                      </span>
                      <span className="text-sm font-medium text-[hsl(var(--foreground))]">
                        {validateResult.remaining_days !== undefined &&
                          `${validateResult.remaining_days} 天`}
                        {validateResult.remaining_days !== undefined &&
                          validateResult.remaining_hours !== undefined &&
                          " "}
                        {validateResult.remaining_hours !== undefined &&
                          `${validateResult.remaining_hours} 小时`}
                      </span>
                    </div>
                  )}

                  {/* 消息 */}
                  {validateResult.message && (
                    <div
                      className={`rounded-lg p-3 ${
                        validateResult.validate
                          ? "bg-green-500/10"
                          : "bg-[hsl(var(--destructive)/0.1)]"
                      }`}
                    >
                      <p
                        className={`text-sm ${
                          validateResult.validate
                            ? "text-green-700"
                            : "text-[hsl(var(--destructive))]"
                        }`}
                      >
                        {validateResult.message}
                      </p>
                    </div>
                  )}

                  {/* 最后验证时间 */}
                  {lastValidateTime && (
                    <div className="text-xs text-[hsl(var(--muted-foreground))]">
                      最后验证时间: {lastValidateTime}
                    </div>
                  )}

                  {/* 完整验证结果 */}
                  <details className="group">
                    <summary className="cursor-pointer text-xs text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]">
                      查看完整验证结果
                    </summary>
                    <div className="mt-2 rounded-lg bg-[hsl(var(--muted))] p-3">
                      <pre className="overflow-auto text-xs text-[hsl(var(--foreground))]">
                        {JSON.stringify(validateResult, null, 2)}
                      </pre>
                    </div>
                  </details>
                </>
              )}
            </div>
          )}
        </div>

        {/* 上传证书 */}
        <div className="space-y-3 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6">
          <h2 className="flex items-center gap-2 text-sm font-medium text-[hsl(var(--foreground))]">
            <Upload size={16} />
            上传证书
          </h2>

          <div className="space-y-3">
            <label
              htmlFor="license-upload"
              className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.3)] px-4 py-8 transition-colors hover:border-[hsl(var(--primary))] hover:bg-[hsl(var(--muted)/0.5)]"
            >
              <Upload size={20} className="text-[hsl(var(--muted-foreground))]" />
              <span className="text-sm text-[hsl(var(--muted-foreground))]">
                {uploading ? "上传中..." : "点击选择 license.lic 文件"}
              </span>
            </label>
            <input
              id="license-upload"
              type="file"
              accept=".lic"
              onChange={handleFileUpload}
              disabled={uploading}
              className="hidden"
            />

            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              上传的证书剩余有效期必须超过当前证书才会替换
            </p>

            {error && (
              <div className="flex items-start gap-2 rounded-lg bg-[hsl(var(--destructive)/0.1)] p-3">
                <AlertCircle size={16} className="mt-0.5 text-[hsl(var(--destructive))]" />
                <p className="text-sm text-[hsl(var(--destructive))]">{error}</p>
              </div>
            )}

            {uploadSuccess && (
              <div className="flex items-start gap-2 rounded-lg bg-green-500/10 p-3">
                <CheckCircle2 size={16} className="mt-0.5 text-green-600" />
                <p className="text-sm text-green-700">{uploadSuccess}</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
