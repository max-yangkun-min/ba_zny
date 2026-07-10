# 工作包 02:UserDB + ApiKeyStore ORM 化(共表,必须一起做)

> 前置:工作包 01 已完成(`server/.../db.py`、`db_models.py` 骨架、Alembic 脚手架就位)。
> 目标文件:`server/src/blade_agent/server/auth.py`(UserDB,~709 行)、`server/src/blade_agent/server/api_keys.py`(ApiKeyStore,~514 行)。
> 安全敏感度:**最高**(登录/管理员/API key)。改动前先跑一遍相关测试记录基线。

## 0. 关键事实(不了解会做错)

1. **`user_api_keys` 是共表**:DDL 只在 `UserDB._ensure_schema`(auth.py:78-186)里;`api_keys.py` **没有任何 DDL**,它假定 UserDB 先建好表(测试 fixture `tests/test_api_key_store.py:29-31` 依赖这个顺序:先 `UserDB(db)` 再 `ApiKeyStore(db_path)`)。ORM 化后:**模型唯一定义在 `db_models.py`**,`ApiKeyStore` 不得触发建表,SQLite 分支的建表/补列仍由 UserDB 侧驱动。
2. `auth_setup.py:80` 有 `ApiKeyStore(user_db._db_path)`——借用了 UserDB 的**私有属性 `_db_path`**。改写后 UserDB 必须**保留 `self._db_path` 属性**(仍存传入的 Path),这样 auth_setup 零改动。
3. `PLATFORM_USER_ID = "__platform__"`(auth.py:24)是哨兵 user_id;user_id 一律 TEXT,**不要**加 UUID 约束。
4. 时间戳策略:除 `user_preferences.updated_at` / `user_env_bucket.updated_at`(DB 默认)外,全部是**应用层 `datetime.now(timezone.utc).isoformat()` 写 TEXT 列**,读回 `datetime.fromisoformat`。**保持 TEXT ISO,不许改成 TIMESTAMPTZ**——否则 `ApiKeyRecord._parse_dt`(api_keys.py:94-98)和 `tests/test_api_key_store.py` 里 touch_last_used 的 tz-aware 相等断言(约 180-187 行)会破。
5. `plaintext` 明文列是业务依赖(mock 复用/CLI 注入/恢复吊销 key),**不能丢**;`password_hash` 现在恒为 `''`(无本地密码登录),列和默认值要保留。

## 1. ORM 模型(写入 `db_models.py`,可直接照抄)

```python
class AuthUser(Base):
    __tablename__ = "users"
    id = sa.Column(sa.Text, primary_key=True)
    username = sa.Column(sa.Text, nullable=False, unique=True)
    password_hash = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)
    avatar_url = sa.Column(sa.Text, nullable=True)          # 历史 ALTER 补列


class OAuthAccount(Base):
    __tablename__ = "oauth_accounts"
    __table_args__ = (
        sa.UniqueConstraint("provider", "provider_user_id", name="uq_oauth_provider_sub"),
        sa.Index("idx_oauth_accounts_user_id", "user_id"),
        sa.Index("idx_oauth_accounts_union_id", "union_id"),
    )
    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)  # 原 AUTOINCREMENT
    user_id = sa.Column(sa.Text, nullable=False)
    provider = sa.Column(sa.Text, nullable=False)
    provider_user_id = sa.Column(sa.Text, nullable=False)
    union_id = sa.Column(sa.Text, nullable=True)
    provider_username = sa.Column(sa.Text, nullable=True)
    avatar_url = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)


class UserPreference(Base):
    __tablename__ = "user_preferences"
    user_id = sa.Column(sa.Text, primary_key=True)
    key = sa.Column(sa.Text, primary_key=True)
    value = sa.Column(sa.Text, nullable=False)
    # 原 DDL: TIMESTAMP DEFAULT CURRENT_TIMESTAMP —— 用 func.now() 方言无关
    updated_at = sa.Column(sa.TIMESTAMP, server_default=sa.func.now())


class UserEnvBucket(Base):
    __tablename__ = "user_env_bucket"
    user_id = sa.Column(sa.Text, primary_key=True)
    bucket = sa.Column(sa.Text, primary_key=True)
    env_json = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.TIMESTAMP, server_default=sa.func.now())


class UserAdmin(Base):
    __tablename__ = "user_admins"
    user_id = sa.Column(sa.Text, primary_key=True)
    source = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)


class UserBizRoleWhitelist(Base):
    __tablename__ = "user_biz_role_whitelist"
    user_id = sa.Column(sa.Text, primary_key=True)
    solution_id = sa.Column(sa.Text, primary_key=True)
    biz_role_id = sa.Column(sa.Text, primary_key=True)
    created_at = sa.Column(sa.Text, nullable=False)


class UserApiKey(Base):
    __tablename__ = "user_api_keys"
    __table_args__ = (
        sa.Index("idx_user_api_keys_user", "user_id", "revoked_at"),
        # 活跃 key 按 hash 查的 partial index —— 两个方言各给一次 where
        sa.Index(
            "idx_user_api_keys_hash_active", "key_hash",
            sqlite_where=sa.text("revoked_at IS NULL"),
            postgresql_where=sa.text("revoked_at IS NULL"),
        ),
    )
    id = sa.Column(sa.Text, primary_key=True)
    user_id = sa.Column(sa.Text, nullable=False)
    name = sa.Column(sa.Text, nullable=False)
    key_hash = sa.Column(sa.Text, nullable=False, unique=True)   # 全表 UNIQUE(非 partial)
    key_prefix = sa.Column(sa.Text, nullable=False)
    key_suffix = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    last_used_at = sa.Column(sa.Text, nullable=True)
    revoked_at = sa.Column(sa.Text, nullable=True)
    plaintext = sa.Column(sa.Text, nullable=True)                # 历史 ALTER 补列;业务依赖,不能丢
```

注意:`idx_user_api_keys_hash_active` 原 DDL 见 auth.py:182-184;`key_hash` 的 UNIQUE 是**全表**约束(auth.py:161),同一明文只允许一行(复活而非重插),`IntegrityError → ApiKeyAlreadyExists` 依赖它。

## 2. SQLite 兼容层(保住"存量盒子零迁移")

在 UserDB 初始化的 sqlite 分支做(等价替换现有 `_ensure_schema`):

1. `Base.metadata.create_all(engine, checkfirst=True)`——但**只建本工作包 + 工作包 03 的 15 张表**没问题(同一 metadata,幂等;其它 store 迟早也要建)。
2. **补列**(老库兼容,对应 auth.py:89-93 / 173-177):对已存在的表执行
   - `ALTER TABLE users ADD COLUMN avatar_url TEXT`
   - `ALTER TABLE user_api_keys ADD COLUMN plaintext TEXT`
   均 try/except 吞 `duplicate column name`(其它异常 re-raise)。
3. PG 分支:什么都不做(表由 01 的 alembic runner 建)。

## 3. 逐方法改写要点

### UserDB(公开 API 全部保签名,行号为当前实现)

通用:每个公开方法 = 一个 session(`with self._session() as s`),方法尾 commit。原实现里"一个公开方法内多次 commit"(如 `find_or_create_oauth_user_with_result` 内部 helper 各自 commit)可以收敛为方法级单事务——语义只会更原子,现有测试只断言结果。

| 方法(行号) | 要点 |
|---|---|
| `__init__(db_path, conn=None)`(53) | 保留 `conn` 参数但忽略(打个 deprecation 注释);**保留 `self._db_path = db_path`**(auth_setup.py:80 依赖);从 01 的共享 engine 拿 sessionmaker;sqlite 分支跑 §2 兼容层 |
| `ensure_admin_from_env_or_bootstrap`(188) | 原用 `BEGIN IMMEDIATE`(206)做首用户 bootstrap 竞态保护——**PG 无此语法**。替换方案:方法整体套一把模块级 `threading.Lock`(单进程内等价);PG 分支事务开头再执行 `SELECT pg_advisory_xact_lock(728314)`(跨进程保护,sqlite 分支跳过)。逻辑(env 匹配 / count==0 bootstrap / grant)不变 |
| `revoke_admin`(226) | 保留"拒绝吊销最后一个 admin 抛 ValueError" |
| `set_biz_role_whitelist`(252) | DELETE + 批量 insert 同一事务(原 executemany → `s.add_all` 或 Core `insert().values([...])`) |
| `set_preference`(282)/`set_env_bucket`(312) | 原 `ON CONFLICT(...) DO UPDATE SET ...=excluded..., updated_at=CURRENT_TIMESTAMP`(288-290/319-321)→ 方言 insert 的 `on_conflict_do_update(index_elements=[...], set_={...,"updated_at": sa.func.now()})`,经 01 的 `dialect_insert()` 分派 |
| `_grant_admin_with_conn`(687) | `ON CONFLICT(user_id) DO NOTHING` → `on_conflict_do_nothing(index_elements=["user_id"])` |
| `create_oauth_user`(374) | `sqlalchemy.exc.IntegrityError`(username UNIQUE)→ `ValueError`,消息格式保持(auth.py:408) |
| `find_or_create_oauth_user_with_result`(420) | 多步(查 oauth → 建 user → link → sync profile)收敛进单事务;返回 `OAuthProvisionResult(user, was_created)` 语义不变 |
| `get_env_bucket`(296) | JSON 解析失败返回 `{}` 的容错保留 |
| 其余读方法 | 直译成 `select()`;返回的 pydantic `User` / dataclass 构造不变 |

### ApiKeyStore

通用:**保留 `self._lock = threading.Lock()`,所有写方法持锁**(create 164 / revoke_legacy 314 / rename 332 / revoke 354 / revoke_active_v2 373 / revoke_active_v3 384 / touch_last_used 401);只读方法不加锁——与现状逐一对应,不要"顺手"给读加锁或给写去锁。

| 方法(行号) | 要点 |
|---|---|
| `__init__(db_path)`(122) | 签名不变;不建表(见 §0.1);从共享 engine 拿 sessionmaker |
| `create_with_plaintext`(139) | **最复杂,逐分支保真**(api_keys.py:169-288):①同 hash 活跃 → `ApiKeyAlreadyExists`(mock 文案在 173);②已吊销 + `restore_revoked` + 同用户 → 原地复活(177-206);③`restore_revoked_by_user` → 复用该用户最近一条带 plaintext 的吊销行(208-252);④`revoke_legacy` → 先吊销非 v3 活跃 key 再插(254-261);⑤配额 `MAX_KEYS_PER_USER=20` 查数(TOCTOU 防护靠整方法持锁+单事务);⑥插入撞 `key_hash` UNIQUE → `ApiKeyAlreadyExists`(289)。全程一个事务 |
| `revoke_active_v2_keys`(366) | 语义:吊销 `key_prefix == "sk-blade-v2-"`(**硬编码字面量**,非常量)且活跃的行,返回 rowcount——deps.py:180 启动时调,防 v2 hash 旁路。Core `update().where(...)` 后 `result.rowcount` |
| `touch_last_used`(392) | 批量 update(原 executemany);**失败静默吞**(注释写明:统计字段丢样本可接受)——由 `api_key_middleware.py:48` 的 `LastUsedBuffer` 周期 drain 后调用,不要改成抛错 |
| `rename`/`revoke`/`get_active`(325/350/430) | 未命中抛 `ApiKeyNotFound`;`revoke` 允许吊销最后一个(和 admin 不同!) |
| `lookup_by_plaintext`(492) | 非 `sk-blade-` 前缀直接返回 None 的短路保留 |
| 常量/异常/dataclass | `KEY_PREFIX/KEY_V3_PREFIX/MASK_*/MAX_KEYS_PER_USER/AUTO_CREATED_KEY_NAME`、4 个异常类、`ApiKeyRecord`(含 `.masked`/`.is_active`)全部原样保留 |

## 4. 方言构造翻译对照(本包全量)

| 原构造(位置) | 译法 |
|---|---|
| `AUTOINCREMENT`(oauth_accounts.id, auth.py:97) | `sa.Integer, primary_key=True, autoincrement=True` |
| `TIMESTAMP DEFAULT CURRENT_TIMESTAMP`(auth.py:121,132) | `sa.TIMESTAMP, server_default=sa.func.now()` |
| 内联 `CURRENT_TIMESTAMP` 值(auth.py:287,290,318,321) | `sa.func.now()` |
| `ON CONFLICT ... DO UPDATE/NOTHING`(auth.py:288,319,687) | 01 的 `dialect_insert()` + `on_conflict_do_*` |
| partial index(auth.py:182-184) | `sqlite_where` + `postgresql_where` 双给 |
| `BEGIN IMMEDIATE`(auth.py:206) | threading.Lock + PG `pg_advisory_xact_lock(728314)`(见 §3) |
| `executemany`(auth.py:265, api_keys.py:402) | `s.execute(stmt, [params...])` 或 `add_all` |
| `cursor.rowcount`(api_keys.py:323,341,363,379,390) | Core `update()/delete()` 的 `result.rowcount` |
| `sqlite3.IntegrityError`(auth.py:408, api_keys.py:289) | `sqlalchemy.exc.IntegrityError`;**try 必须包住 execute**(Core 语句在 execute 即发 SQL) |

## 5. 验收清单(本包)

- [ ] 现有测试全绿(SQLite,无 env):`tests/test_api_key_store.py`(17)、`tests/test_api_keys_route.py`(27)、`tests/test_oauth.py`(13)、`tests/test_user_env_injection.py`(26)、`tests/test_biz_roles.py`(9)、`tests/test_agent_board_bootstrap_model.py`(9)、`tests/test_create_session_solution.py`(9)、`tests/test_server_frontend.py`(12)。
- [ ] 老库兼容:手工构造一个缺 `users.avatar_url`、缺 `user_api_keys.plaintext` 的 sqlite 库 → UserDB 初始化自动补列、读写不崩(建议加一个测试)。
- [ ] `auth_setup.py:80` 的 `ApiKeyStore(user_db._db_path)` 不改也能跑。
- [ ] deps.py:180 的 `revoke_active_v2_keys()` 启动迁移行为不变。
- [ ] PG 下(工作包 04 的冒烟测试覆盖):provisioning 幂等、username 撞名后缀重试、key_hash UNIQUE 冲突 → ApiKeyAlreadyExists、partial index 存在(`pg_indexes` 里带 WHERE)、共表双 store 互操作(UserDB 建的 key ApiKeyStore 能查)。
- [ ] `grep -rn "sqlite3" server/src/blade_agent/server/auth.py server/src/blade_agent/server/api_keys.py` 结果为 0(允许注释)。
