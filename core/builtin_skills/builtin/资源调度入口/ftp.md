
## 何时使用本技能

当用户需要操作已接入的 FTP 或 SFTP 数据源时使用，包括：
- 浏览远程目录中的文件列表
- 预览远程文件内容
- 下载远程文件到本地

## 前置条件

- 已有数据源配置文件（config.json），包含 host、port、username、password、protocol 等
- FTP 模式使用 Python 标准库 ftplib，无需额外安装
- SFTP 模式需安装依赖：`pip install paramiko`

> **推荐库**：[paramiko](https://github.com/paramiko/paramiko) — SSHv2 协议 Python 实现（用于 SFTP）

## 配置文件示例

```json
{
  "protocol": "sftp",
  "host": "192.168.1.100",
  "port": 22,
  "username": "ftpuser",
  "password": "xxx",
  "remote_dir": "/data/uploads"
}
```

FTP 模式配置：
```json
{
  "protocol": "ftp",
  "host": "192.168.1.100",
  "port": 21,
  "username": "ftpuser",
  "password": "xxx",
  "remote_dir": "/data/uploads",
  "tls": false
}
```

## 脚本使用

### 列举文件

```bash
python .agent/skills/builtin/资源调度入口/scripts/ftp/list_files.py --config config.json
python .agent/skills/builtin/资源调度入口/scripts/ftp/list_files.py --config config.json --path /data/other_dir
```

### 预览文件内容

```bash
python .agent/skills/builtin/资源调度入口/scripts/ftp/read_file.py --config config.json --path /data/uploads/report.csv --lines 100
```

### 下载文件

```bash
python .agent/skills/builtin/资源调度入口/scripts/ftp/download_file.py --config config.json --path /data/uploads/report.csv --output ./report.csv
```

## 脚本列表

| 脚本 | 说明 | 主要参数 |
|------|------|----------|
| `.agent/skills/builtin/资源调度入口/scripts/ftp/list_files.py` | 列举远程目录中的文件 | `--config`, `--path` |
| `.agent/skills/builtin/资源调度入口/scripts/ftp/read_file.py` | 预览远程文件内容 | `--config`, `--path`, `--lines` |
| `.agent/skills/builtin/资源调度入口/scripts/ftp/download_file.py` | 下载远程文件到本地 | `--config`, `--path`, `--output` |
