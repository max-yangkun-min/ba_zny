# 指标抓取不属于应用请求

关联 #3048。抓取自身计入在途数会使空闲服务始终展示 1；普通业务池满时再拒绝抓取，会丢失排障最需要的指标。

Go metrics 包提供唯一抓取形状判定，HTTP 指标与 admission 共用；Python 在 http_admission 提供对应判定，由 HTTPMetrics 共用。仅 GET/HEAD /metrics 直接透传，不占容量、不观察请求指标。POST 和其他方法保留原语义，访问日志不变。Grafana 在途面板说明排除范围并由既有生成器更新。

验证抓取中在途为零、抓取前后请求计数/耗时不变、POST 仍计数；普通容量设为零时 GET/HEAD 仍到达 handler、POST 返回 429。Python 通过真实 app 请求验证，同时保留原有 HTTP 透明性测试。热路径仅新增固定方法/路径匹配，抓取减少指标与锁开销，不新增 IO 或等待。
