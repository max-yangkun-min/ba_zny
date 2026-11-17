/**
 * 反馈相关的 query key。
 *
 * 单独放一个只有常量的模块：侧栏未读徽标属于启动即加载的应用外壳，它不该为了
 * 拿到 key 去 import 反馈页（那会把整页模块重新拉进首屏依赖图）；两边共用一个
 * 定义，才不会出现"失效了列表、徽标还是旧的"这类对不上的问题。
 *
 * 列表、详情、徽标刻意分成互不包含的三支：
 * - 列表变化时要重拉列表和徽标，但不该牵动详情；
 * - 详情读完后要标记已读，需要刷新列表和徽标，同样不该重拉自己。
 * 用一个公共父 key 会把这些混在一起，进而出现自激重拉。
 */
export const feedbackKeys = {
  badge: ["feedback", "unread", "badge"] as const,
  list: (admin: boolean): readonly unknown[] =>
    admin ? ["admin", "feedback", "threads"] : ["feedback", "unread", "list"],
  detail: (admin: boolean): readonly unknown[] =>
    admin ? ["admin", "feedback", "detail"] : ["feedback", "unread", "detail"],
}
