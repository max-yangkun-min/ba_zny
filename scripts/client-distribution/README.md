# 客户端下载与升级

`https://dl.bladeai.com.cn` 由 gpu11 的 nginx 分发，程序与业务数据独立。nginx 配置见同目录 `nginx.conf`，下载根目录 `/srv/blade-downloads`，发布工具 `/opt/blade-downloads/release.py`。无包时元数据返回 503，页面显示暂无版本。检查更新失败不影响登录或聊天。

四个客户端版本分别取自 BA Windows、PA Windows、BA Android、PA Android 自己目录的 `package.json`，不跟随镜像、SDK 或其它客户端版本。Android 还须增加同文件的 `versionCode`。Windows 包捆绑 daemon；修改 daemon 后分别提升两个 Windows 版本并重新构建，发布清单记录 `daemonSha256`。Android 不捆绑 daemon，无需跟发。正式推荐仅接受三段稳定版本，CI 构建不自动发布。

## 构建与准备

Windows 使用 `desktop-windows` workflow；分别读取两个客户端版本，`client-release-bundles-windows` artifact 包含 ba-windows、pa-windows 两个可发布目录。包内 `release.json` 记录源码 SHA、大小、SHA-256 和 daemon 摘要。现阶段为明确标识的未签名内部试用包。

Android 使用各自 README 的构建步骤和长期团队签名。不要发布 debug、unsigned APK 或临时生成的新密钥。准备 bundle 时校验包名、版本、构建号、签名及完整性：

```bash
python3 scripts/client-distribution/release.py prepare \
  --product ba --platform android \
  --file web/apps/mobile/android/app/build/outputs/apk/prod/release/app-prod-release.apk \
  --source "$(git rev-parse HEAD)" --notes /tmp/client-notes.txt \
  --tools /path/to/android-sdk/build-tools/35.0.0 \
  --certificate <团队证书SHA256> --output /path/to/ba-android
```

PA 使用 `--product pa`，APK 必须为 `cn.com.bladeai.personalagent` release 身份，不能为 `.debug`。各端可分别发布；相同版本不可覆盖，Android 后续发布必须沿用同一证书。

## 发布与核验

用 SSH 上传 bundle 到 gpu11 的临时目录，再以 ai 用户运行发布器；公网没有上传 API：

```bash
scp -r /path/to/ba-android gpu11:/tmp/client-ba-android
ssh gpu11 'python3 /opt/blade-downloads/release.py publish /tmp/client-ba-android'
curl --fail https://dl.bladeai.com.cn/api/ba/android/latest.json
```

发布器重新计算摘要，要求版本前进。完整包以原子、不可覆盖方式放入 downloads，再原子替换 latest.json；中途中断可重跑同一 bundle。发布后核验公网包大小、SHA-256 和 HTTP Range，以及其它三个客户端元数据未变。

部署 nginx 时复制配置和 index.html，`nginx -t` 成功后 reload，不覆盖其它服务配置。`/api/latest` 是已分发 PA Windows 旧客户端的固定首次更新入口；新客户端使用包含产品/平台的 URL。

Windows 自动检查、下载并提示用户安装；设置中也可手动检查。旧 BA Windows 从未有更新器，第一次需手动覆盖安装本版，之后可在线更新。Android 从客户端原生入口检查版本，前往中央下载页，由系统确认并覆盖安装，不静默安装。

验证：`python3 scripts/client-distribution/test_release.py`，两个 Windows 包的 typecheck/test/build，两个 Android 包的 Gradle 构建、测试与 lint。真机安装、OAuth、daemon 配对及覆盖升级仍需真实设备，不以构建或单测冒充。

## Android 登录返回域名

将 `.well-known/assetlinks.json` 部署到下载根目录的同名路径，将 `android-login.html` 放在根目录，并更新本目录 nginx 配置。关联使用已发布 Android 团队证书，BA/PA 仅接收各自 `/auth/{ba|pa}/android` 路径。完成页及中央回调页使用 App 私有 scheme 返回，HTTPS 应用链接作为第二入口；不使用指定包名的 Intent 链接，避免 Jelly 因包可见性误跳应用商店。所有入口仍依赖 App 本机的 PKCE verifier，不接收任意服务器地址或访问令牌。
