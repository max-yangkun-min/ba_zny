
## 何时使用本技能

当用户需要把一段音频识别成文字时使用，例如：
- 把会议 / 通话录音转成文本
- 给输入框 / 播客 / 视频做字幕
- 智能体需要"听懂"用户上传的音频文件

本技能依赖一个已注册到 skill_registry 的 `tool/asr` 资源（OpenAI Whisper 协议兼容服务，默认对接 21 号开发机上 docker 部署的 vLLM `qwen3-asr`）。

## 前置条件

- 已通过 `/tools/new` 注册 `tool/asr` 资源，拿到 `config JSON`：
  ```json
  {
    "base_url": "http://192.168.130.21:30002",
    "model_name": "qwen3-asr",
    "api_key": "",
    "language": ""
  }
  ```
  - `api_key` 可空（vLLM 默认不开鉴权）
  - `language` 可空，留空让模型自动判断；若已知音频语言可填 `zh` / `en` 等
- 安装 `requests`：`pip install requests`

## 操作命令

### 1. 通过 curl 直接调用（最快验证）

```bash
BASE_URL="http://192.168.130.21:30002"
MODEL="qwen3-asr"
curl -s -X POST "$BASE_URL/v1/audio/transcriptions" \
  -F file=@/path/to/audio.wav \
  -F model="$MODEL" | python3 -m json.tool
```

返回示例：
```json
{
  "text": "你好，今天天气真不错",
  "usage": {"type": "duration", "seconds": 4.2}
}
```

### 2. 通过 Python 脚本（推荐）

```bash
python .agent/skills/builtin/资源调度入口/scripts/asr/transcribe.py --config config.json --audio /path/to/audio.wav
```

脚本会读 config（base_url + model_name + 可选 api_key/language），上传音频，输出 JSON：
```json
{"text": "...", "raw": {"text": "...", "usage": {"seconds": 4.2}}}
```

### 3. 通过 skill_registry action 调用（业务集成）

```bash
# resource_id 来自 /api/resources 注册返回
curl -s -X POST "http://localhost:8010/api/resources/${RESOURCE_ID}/actions/transcribe" \
  -H content-type:application/json \
  -d '{"params":{"audio_base64":"<base64>"}}' | python3 -m json.tool
```

`params` 三选一：
- `audio_base64`：音频字节的 base64
- `audio_url`：服务可下载到的 URL
- 均不传：服务端用内置 1s 静音样本做 smoke test

## 支持的音频格式

vLLM 用 ffmpeg 后端，常见格式都能解：`wav` / `mp3` / `flac` / `m4a` / `ogg` / `webm`。
推荐格式：单声道、16kHz、wav。其他格式会被自动转码，可能有几百 ms 额外延迟。

## 错误对照

| 现象 | 原因 | 处理 |
|---|---|---|
| `connect timeout` | 服务不可达，确认 21 号机网络 | `ssh 21 'docker ps | grep qwen3-asr'` |
| `404 model not found` | `model_name` 不在 `/v1/models` | 调 `GET /v1/models` 校对 id |
| `text` 为 ""（空串） | 音频里没有可识别的语音内容（静音/纯音乐） | 正常，不是错 |
| `400 invalid audio` | 文件格式 ffmpeg 解不开 | 转成 wav 重试 |

## 不做

- 不做流式（vLLM whisper-compatible 接口本身非流式）
- 不做语音合成 TTS
- 不在脚本里重采样（依赖服务端 ffmpeg）
