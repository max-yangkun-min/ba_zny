import json
import glob
import collections
import re

SPLIT = re.compile(r"[\s;&|()`]+")
KEY = ["blade", "chrome", "mcp2cli", "langchain2cli", "fm", "planning-runtime"]
BOUND = {k: re.compile(r"(?:^|[\s;&|(`$])" + re.escape(k) + r"(?:\s|$)") for k in KEY}

COMMON = set(
    """cd ls cat echo mkdir rm cp mv find grep rg sed awk head tail sort uniq wc chmod chown ln pwd touch
tar zip unzip gzip curl wget ssh scp git python python3 pip pip3 uv node npm pnpm yarn npx bash sh zsh
sleep timeout kill pkill pgrep ps top df du free env export which whereis test true false printf tee xargs
apt apt-get dpkg systemctl service docker make gcc g++ java mvn go rustc cargo sqlite3 psql mysql redis-cli
jq yq base64 md5sum sha256sum date whoami id uname hostname ping netstat ss lsof strace tree diff patch
set unset source eval exec trap read while for if then else fi do done esac case time rsync gh dotnet ffmpeg
nohup wait sudo tr cut paste seq basename dirname realpath stat mktemp yes killall watch""".split()
)

files = glob.glob("/opt/box-deploy/workspace/*/.blade/history/session.jsonl")
heads = collections.Counter()
cli_use = collections.Counter()
cli_fail = collections.Counter()
cli_sessions = collections.defaultdict(set)
fail_heads = collections.Counter()
nonstandard = collections.Counter()
unparsed = 0
total_bash = 0
fail_bucket = collections.Counter()

for f in files:
    sid = f.split("/")[4]
    for line in open(f, encoding="utf-8", errors="replace"):
        try:
            d = json.loads(line)
        except Exception:
            continue
        m = d.get("message") or {}
        if m.get("role") != "tool" or (m.get("name") or "") != "bash:Bash":
            continue
        total_bash += 1
        raw = m.get("content") or ""
        try:
            p = json.loads(raw)
        except Exception:
            unparsed += 1
            continue
        cmd = p.get("command") or ""
        ec = p.get("exit_code")
        bad = (ec not in (0, None)) or bool(p.get("timed_out"))
        toks = [t for t in SPLIT.split(cmd) if t]
        head = None
        for t in toks:
            if t.startswith("-"):
                continue
            head = t.split("/")[-1]
            break
        if head:
            heads[head] += 1
            if head not in COMMON:
                nonstandard[head] += 1
            if bad:
                fail_heads[head] += 1
                if head in ("blade", "chrome", "mcp2cli", "langchain2cli"):
                    fail_bucket["平台 CLI"] += 1
                elif head in COMMON:
                    fail_bucket["通用命令与工具链"] += 1
                elif head.startswith("#"):
                    fail_bucket["注释行/空命令"] += 1
                else:
                    fail_bucket["业务 CLI 或未知"] += 1
        for k, rx in BOUND.items():
            if rx.search(cmd):
                cli_use[k] += 1
                cli_sessions[k].add(sid)
                if bad:
                    cli_fail[k] += 1

print("bash:Bash 总数", total_bash, "| content 无法解析(外置占位)", unparsed)
print()
print("命令头 Top 20:")
for k, v in heads.most_common(20):
    print("   %-22s %5d" % (k, v))
print()
print("非通用命令 Top 15:")
for k, v in nonstandard.most_common(15):
    print("   %-22s %5d" % (k, v))
print()
print("CLI 任意位置匹配 (调用/失败/会话数):")
for k in KEY:
    print("   %-18s %6d %5d %5d" % (k, cli_use[k], cli_fail[k], len(cli_sessions[k])))
print()
print("失败命令头 Top 12:")
for k, v in fail_heads.most_common(12):
    print("   %-22s %5d" % (k, v))
print()
tot = sum(fail_bucket.values())
print("失败归属 (共 %d):" % tot)
for k, v in fail_bucket.most_common():
    print("   %-24s %5d  %.1f%%" % (k, v, v * 100 / max(tot, 1)))
