
## 何时使用本技能

当用户需要操作已接入的本地文件系统数据源时使用，包括：
- 浏览目录中的文件列表（支持 glob 模式匹配）
- 查看文件信息（大小、修改时间）
- 读取和预览文件内容
- 在文件中搜索内容（正则表达式）

## 前置条件

- 已有数据源配置文件（config.json），包含 base_path、encoding 等
- 无需安装额外依赖，使用 Python 标准库

## 配置文件示例

```json
{
  "base_path": "/data/shared",
  "encoding": "utf-8"
}
```

## 脚本使用

### 列举文件

```bash
python .agent/skills/builtin/资源调度入口/scripts/local/list_files.py --config config.json
python .agent/skills/builtin/资源调度入口/scripts/local/list_files.py --config config.json --path /data/shared/logs --pattern "*.csv" --recursive
```

### 查看文件信息

```bash
python .agent/skills/builtin/资源调度入口/scripts/local/file_info.py --config config.json --path /data/shared/report.csv
```

### 读取文件内容

```bash
python .agent/skills/builtin/资源调度入口/scripts/local/read_file.py --config config.json --path /data/shared/report.csv --lines 100
python .agent/skills/builtin/资源调度入口/scripts/local/read_file.py --config config.json --path /data/shared/report.csv --offset 50 --lines 20
```

### 搜索文件内容

```bash
python .agent/skills/builtin/资源调度入口/scripts/local/search_content.py --config config.json --pattern "error|warn" --path /data/shared/logs --glob "*.log"
```

## 脚本列表

| 脚本 | 说明 | 主要参数 |
|------|------|----------|
| `.agent/skills/builtin/资源调度入口/scripts/local/list_files.py` | 列举目录中的文件 | `--config`, `--path`, `--pattern`, `--recursive` |
| `.agent/skills/builtin/资源调度入口/scripts/local/file_info.py` | 查看文件详细信息 | `--config`, `--path` |
| `.agent/skills/builtin/资源调度入口/scripts/local/read_file.py` | 读取和预览文件内容 | `--config`, `--path`, `--lines`, `--offset` |
| `.agent/skills/builtin/资源调度入口/scripts/local/search_content.py` | 在文件中搜索内容 | `--config`, `--pattern`, `--path`, `--glob` |
