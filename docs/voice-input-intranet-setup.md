# 内网 IP 访问下的语音输入配置

当页面是通过 `http://内网 IP` 或 `http://内网 IP:端口` 打开时，Chrome / Edge 默认不会把它当作安全来源处理，浏览器可能因此不开放麦克风能力，页面上会看到“当前浏览器未开放语音输入”之类的提示。

## Chrome / Edge 手工开关

1. 打开以下地址：
   - Chrome：`chrome://flags/#unsafely-treat-insecure-origin-as-secure`
   - Edge：`edge://flags/#unsafely-treat-insecure-origin-as-secure`
2. 启用这个 flag。
3. 把你实际访问页面的完整 origin 填进去，必须带协议，端口按真实访问地址填写。
   - 例如：`http://192.168.130.25:8020`
   - 如果你实际是通过 80 端口访问，直接填：`http://192.168.130.25`
4. 重启浏览器。
5. 重新打开页面，并在站点权限里允许麦克风。

## 适用场景

- 内网环境
- 通过 IP 直接访问
- 页面不是 HTTPS

## 建议

- 如果条件允许，优先使用 HTTPS 或 `localhost` 访问。
- 如果仍然无法录音，先检查浏览器地址栏里的站点权限，确认麦克风没有被禁用。
