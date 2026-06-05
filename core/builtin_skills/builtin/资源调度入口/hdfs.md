
## 何时使用本技能

当用户需要操作已接入的 HDFS 数据源时使用，包括：
- 浏览 HDFS 目录中的文件列表
- 查看文件或目录状态信息
- 预览文件内容
- 下载文件到本地

## 前置条件

- 已有数据源配置文件（config.json），包含 namenode_url、user、root_path 等
- 已安装依赖：`pip install hdfs`

> **推荐库**：[hdfs](https://github.com/mtth/hdfs) — WebHDFS Python 客户端

## 配置文件示例

```json
{
  "namenode_url": "http://namenode:9870",
  "user": "hadoop",
  "root_path": "/user/hadoop/data"
}
```

## 脚本使用

### 列举文件

```bash
python .agent/skills/builtin/资源调度入口/scripts/hdfs/list_files.py --config config.json
python .agent/skills/builtin/资源调度入口/scripts/hdfs/list_files.py --config config.json --path /user/hadoop/logs
```

### 查看文件状态

```bash
python .agent/skills/builtin/资源调度入口/scripts/hdfs/file_status.py --config config.json --path /user/hadoop/data/report.csv
```

### 预览文件内容

```bash
python .agent/skills/builtin/资源调度入口/scripts/hdfs/read_file.py --config config.json --path /user/hadoop/data/report.csv --lines 100
```

### 下载文件

```bash
python .agent/skills/builtin/资源调度入口/scripts/hdfs/download_file.py --config config.json --path /user/hadoop/data/report.csv --output ./report.csv
```

## 脚本列表

| 脚本 | 说明 | 主要参数 |
|------|------|----------|
| `.agent/skills/builtin/资源调度入口/scripts/hdfs/list_files.py` | 列举 HDFS 目录中的文件 | `--config`, `--path` |
| `.agent/skills/builtin/资源调度入口/scripts/hdfs/file_status.py` | 查看文件/目录状态信息 | `--config`, `--path` |
| `.agent/skills/builtin/资源调度入口/scripts/hdfs/read_file.py` | 预览文件内容 | `--config`, `--path`, `--lines` |
| `.agent/skills/builtin/资源调度入口/scripts/hdfs/download_file.py` | 下载文件到本地 | `--config`, `--path`, `--output` |
