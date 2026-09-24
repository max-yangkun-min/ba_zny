// 录制样本脱敏的字段名判定。运行：pnpm test:unit（node --test，不需要后端）
import assert from "node:assert/strict"
import { test } from "node:test"
import { createSampleRedactor, isSecretKey, keyWords, redactSecretsInText } from "../lib/sample-redact.mjs"

const SECRET = [
  // 下划线
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "session_token",
  "client_secret",
  "api_key",
  "private_key",
  "aws_secret_access_key",
  "password",
  "db_password",
  // 驼峰
  "accessToken",
  "refreshToken",
  "clientSecret",
  "apiKey",
  "privateKey",
  "authToken",
  "userPassword",
  "sessionCookie",
  // 连字符（HTTP 头）
  "set-cookie",
  "x-api-key",
  "X-Api-Key",
  "x-auth-token",
  // 点号
  "auth.token",
  "oauth.client.secret",
  // 全大写
  "ACCESS_TOKEN",
  "API_KEY",
  "GITHUB_TOKEN",
  "OAUTH_CLIENT_SECRET",
  "OAuthRefreshTOKEN",
  // 单词本身
  "Authorization",
  "cookie",
  "cookies",
  "apikey",
  "credentials",
  "passphrase",
]

const NOT_SECRET = [
  // 用量与统计：token 复数、token 后面还有词
  "input_tokens",
  "output_tokens",
  "max_tokens",
  "maxTokens",
  "totalTokens",
  "cache_read_input_tokens",
  "tokenCount",
  "token_count",
  "tokenizer",
  "tokens",
  "tokenUsage",
  // 录制样本里真实出现的字段
  "first_token_ms",
  "first_token_delivery_ms",
  "tokens_before",
  "tokens_after",
  "prompt_tokens_details",
  "completion_tokens_details",
  // 单独的 key 与各种 *_key 标识
  "key",
  "context_key",
  "contextKey",
  "sort_key",
  "idempotency_key",
  "keyword",
  "keys",
  // 看着像但不是凭据
  "password_hint",
  "passwordPolicy",
  "secret_ref",
  "secretName",
  "cookie_policy",
  "authorization_url",
  "author",
  "session_id",
  "tool_call_id",
  "credential_id",
]

test("keyWords 统一拆分驼峰、缩写与各种分隔符", () => {
  assert.deepEqual(keyWords("accessToken"), ["access", "token"])
  assert.deepEqual(keyWords("X-API-Key"), ["x", "api", "key"])
  assert.deepEqual(keyWords("OAuthRefreshTOKEN"), ["o", "auth", "refresh", "token"])
  assert.deepEqual(keyWords("oauth.client.secret"), ["oauth", "client", "secret"])
  assert.deepEqual(keyWords("cache_read_input_tokens"), ["cache", "read", "input", "tokens"])
})

for (const key of SECRET) {
  test(`凭据字段：${key}`, () => assert.equal(isSecretKey(key), true))
}

for (const key of NOT_SECRET) {
  test(`非凭据字段：${key}`, () => assert.equal(isSecretKey(key), false))
}

test("凭据字段的值被抹掉，用量字段原样保留", () => {
  const redact = createSampleRedactor()
  const out = redact({
    accessToken: "abc",
    headers: { "X-Api-Key": "k", Authorization: "Bearer x y" },
    usage: { input_tokens: 12, maxTokens: 100, tokenCount: 3 },
    nullable: { refreshToken: null },
  })
  assert.deepEqual(out, {
    accessToken: "<redacted>",
    headers: { "X-Api-Key": "<redacted>", Authorization: "<redacted>" },
    usage: { input_tokens: 12, maxTokens: 100, tokenCount: 3 },
    nullable: { refreshToken: null },
  })
})

// ---------------------------------------------------------------------------
// 字符串里的凭据（模型正文、工具参数与结果）

const TEXT_SECRET = [
  ["Authorization: Bearer abc123def456", "Authorization: <redacted>"],
  ['curl -H "Authorization: Bearer sk-xyz.123456" https://x', 'curl -H "Authorization: <redacted>" https://x'],
  ["authorization: Basic dXNlcjpwYXNz", "authorization: <redacted>"],
  ["请求头里带上 Bearer eyJhbGciOi.xyz 就行", "请求头里带上 Bearer <redacted> 就行"],
  ["OPENAI_API_KEY=sk-proj-abcdef123", "OPENAI_API_KEY=<redacted>"],
  ["export GITHUB_TOKEN='ghp_12345678' && run", "export GITHUB_TOKEN='<redacted>' && run"],
  ['{"access_token": "opaque-value-1", "expires_in": 3600}', '{"access_token": "<redacted>", "expires_in": 3600}'],
  ['{"refreshToken":"abc-1","clientSecret":"s3cr3t"}', '{"refreshToken":"<redacted>","clientSecret":"<redacted>"}'],
  ["password: hunter2", "password: <redacted>"],
  ["x-api-key: k-123456789 other: 1", "x-api-key: <redacted> other: 1"],
  ["db.password=p@ss", "db.password=<redacted>"],
  ["https://x/api?token=abc123&x=1", "https://x/api?token=<redacted>&x=1"],
  ["Cookie: a=1; b=2", "Cookie: <redacted>"],
  ["Set-Cookie: sid=abc; Path=/; HttpOnly\nnext line", "Set-Cookie: <redacted>\nnext line"],
]

const TEXT_KEEP = [
  "今天的 token 用量是 1024，密码请妥善保管。",
  "当前工作目录是空的（0 个文件）。接下来你希望我做什么？",
  "max_tokens: 1024",
  "token_count=3",
  "input_tokens: 12, output_tokens: 34",
  '{"max_tokens": 1024, "tokenizer": "cl100k"}',
  "| token | 说明 |\n| --- | --- |\n| max_tokens | 最大输出 |",
  "Basic information about tokens",
  "the bearer of the message",
  "Bearer ${API_KEY}",
  "Authorization: Bearer <token>",
  "api_key: null",
  "password: ''",
  "const token = getToken()",
  "context_key: platform-endpoints",
  "Content-Type: application/json",
  "time 10:30, ratio 1:2",
  "https://example.com:8443/path",
]

for (const [input, expected] of TEXT_SECRET) {
  test(`文本凭据被替换：${input.split("\n")[0]}`, () => assert.equal(redactSecretsInText(input), expected))
}

for (const input of TEXT_KEEP) {
  test(`文本不误伤：${input.split("\n")[0]}`, () => assert.equal(redactSecretsInText(input), input))
}

test("整体脱敏器也处理字符串值里的凭据", () => {
  const redact = createSampleRedactor()
  assert.deepEqual(redact({ content: "OPENAI_API_KEY=sk-1234567 已配置", usage: "max_tokens: 1024" }), {
    content: "OPENAI_API_KEY=<redacted> 已配置",
    usage: "max_tokens: 1024",
  })
})
