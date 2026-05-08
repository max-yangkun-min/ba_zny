## Tokenize

本目录用于存放合适的tokenizer。

判定原则：目标模型 `tokenizer.json` 与本地 `data/*/tokenizer.json` 的 `SHA256` 完全一致才视为支持。

本地 tokenizer SHA256：
- `data/glm4.5/tokenizer.json`: `9340665016419c825c4bdabbcc9acc43b7ca2c68ce142724afa829abb1be5efd`
- `data/glm5/tokenizer.json`: `19e773648cb4e65de8660ea6365e10acca112d42a854923df93db4a6f333a82d`
- `data/minimax-m2/tokenizer.json`: `757622126525aeeb131756849d93298070ff3f0319c455ec8c5bb0f6b1cebbe8`
- `data/qwen3.5/tokenizer.json`: `5f9e4d4901a92b997e463c1f46055088b6cca5ca61a6522d1b9f64c4bb81cb42`

## glm4.5+系列
**目录** `data/glm4.5`
**支持模型列表**
- `zai-org/GLM-4.5`
- `zai-org/GLM-4.5-Air`
- `zai-org/GLM-4.5-Air-Base`
- `zai-org/GLM-4.5-Air-FP8`
- `zai-org/GLM-4.5-Base`
- `zai-org/GLM-4.5-FP8`
- `zai-org/GLM-4.5V`
- `zai-org/GLM-4.5V-FP8`
- `zai-org/GLM-4.6`
- `zai-org/GLM-4.6-FP8`
- `zai-org/GLM-4.6V`
- `zai-org/GLM-4.6V-Flash`
- `zai-org/GLM-4.6V-FP8`
- `zai-org/GLM-4.7`
- `zai-org/GLM-4.7-FP8`

## glm5系列
**目录** `data/glm5`
**支持模型列表**
- `zai-org/GLM-4.7-Flash`
- `zai-org/GLM-5`
- `zai-org/GLM-5-FP8`
- `zai-org/GLM-5.1`
- `zai-org/GLM-5.1-FP8`

## minimax-m2系列
**目录** `data/minimax-m2`
**支持模型列表**
- `MiniMaxAI/MiniMax-M2`
- `MiniMaxAI/MiniMax-M2.1`
- `MiniMaxAI/MiniMax-M2.5`
- `MiniMaxAI/MiniMax-M2.7`

## qwen3.5+系列
**目录** `data/qwen3.5`
**支持模型列表**
- `Qwen/Qwen3.5-0.8B`
- `Qwen/Qwen3.5-122B-A10B`
- `Qwen/Qwen3.5-122B-A10B-FP8`
- `Qwen/Qwen3.5-122B-A10B-GPTQ-Int4`
- `Qwen/Qwen3.5-27B`
- `Qwen/Qwen3.5-27B-FP8`
- `Qwen/Qwen3.5-27B-GPTQ-Int4`
- `Qwen/Qwen3.5-2B`
- `Qwen/Qwen3.5-35B-A3B`
- `Qwen/Qwen3.5-35B-A3B-FP8`
- `Qwen/Qwen3.5-35B-A3B-GPTQ-Int4`
- `Qwen/Qwen3.5-397B-A17B`
- `Qwen/Qwen3.5-397B-A17B-FP8`
- `Qwen/Qwen3.5-397B-A17B-GPTQ-Int4`
- `Qwen/Qwen3.5-4B`
- `Qwen/Qwen3.5-9B`
- `Qwen/Qwen3.6-27B`
- `Qwen/Qwen3.6-27B-FP8`
- `Qwen/Qwen3.6-35B-A3B`
- `Qwen/Qwen3.6-35B-A3B-FP8`

## 未匹配 / 未获取 SHA256 的模型
- `Qwen/Qwen3.5-0.8B-Base` (`fe000e3ed39ed12b8d2481d527d44f93c65d37e87645d2dcc80d1bf9d50d2927`，未匹配本地 tokenizer)
- `Qwen/Qwen3.5-2B-Base` (`fe000e3ed39ed12b8d2481d527d44f93c65d37e87645d2dcc80d1bf9d50d2927`，未匹配本地 tokenizer)
- `Qwen/Qwen3.5-35B-A3B-Base` (`fe000e3ed39ed12b8d2481d527d44f93c65d37e87645d2dcc80d1bf9d50d2927`，未匹配本地 tokenizer)
- `Qwen/Qwen3.5-4B-Base` (`fe000e3ed39ed12b8d2481d527d44f93c65d37e87645d2dcc80d1bf9d50d2927`，未匹配本地 tokenizer)
- `Qwen/Qwen3.5-9B-Base` (`fe000e3ed39ed12b8d2481d527d44f93c65d37e87645d2dcc80d1bf9d50d2927`，未匹配本地 tokenizer)
- `zai-org/GLM-4-32B-0414` (`76ebeac0d8bd7879ead7b43c16b44981f277e47225de2bd7de9ae1a6cc664a8c`，未匹配本地 tokenizer)
- `zai-org/GLM-4-32B-Base-0414` (`76ebeac0d8bd7879ead7b43c16b44981f277e47225de2bd7de9ae1a6cc664a8c`，未匹配本地 tokenizer)
- `zai-org/GLM-4-9B-0414` (`76ebeac0d8bd7879ead7b43c16b44981f277e47225de2bd7de9ae1a6cc664a8c`，未匹配本地 tokenizer)
- `zai-org/GLM-4.1V-9B-Base` (`76ebeac0d8bd7879ead7b43c16b44981f277e47225de2bd7de9ae1a6cc664a8c`，未匹配本地 tokenizer)
- `zai-org/GLM-4.1V-9B-Thinking` (`76ebeac0d8bd7879ead7b43c16b44981f277e47225de2bd7de9ae1a6cc664a8c`，未匹配本地 tokenizer)

## 本地 vs 远端 token 计数差异点

本地使用 Jinja2 渲染 chat template，远端（vLLM/SGLang）使用 HuggingFace transformers 的 `apply_chat_template`。两者在 `tojson` filter 的行为上存在差异，会导致 prompt token 计数不一致：

### 1. JSON key 排序 (`sort_keys`)

- Jinja2 默认 `tojson` 使用 `sort_keys=True`，key 按字母序排列
- HuggingFace transformers 使用 `sort_keys=False`，保持原始插入顺序
- 影响：排序改变了 token 边界，大多数工具产生 -1 ~ -2 token 偏差

### 2. HTML 安全转义

- Jinja2 默认 `tojson` 内部调用 `htmlsafe_json_dumps`，会将 `'` → `\u0027`、`<` → `\u003c`、`>` → `\u003e`、`&` → `\u0026`
- HuggingFace transformers 直接使用 `json.dumps`，不做 HTML 转义
- 影响：仅当工具 description 中包含 `'`、`<`、`>`、`&` 等字符时才会产生偏差；例如包含 4 个单引号的工具 description 可产生 +18 token 偏差

### 修复方式

在 `client.py` 中：
1. `json.dumps_kwargs` 设置 `sort_keys=False`
2. 注册自定义 `tojson` filter，使用 `json.dumps` 替代 `htmlsafe_json_dumps`，绕过 HTML 转义

## 调研来源
- `https://huggingface.co/collections/Qwen/qwen36`
- `https://huggingface.co/collections/Qwen/qwen35`
- `https://huggingface.co/collections/MiniMaxAI/minimax-m2`
- `https://huggingface.co/zai-org/models`（筛选 `GLM-4*` 和 `GLM-5*`）
- 模型 SHA256 读取页：`https://huggingface.co/<model>/blob/main/tokenizer.json`
