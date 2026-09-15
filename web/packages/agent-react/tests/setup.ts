// jsdom 没有 ResizeObserver / scrollTo，use-stick-to-bottom 需要，补最小桩实现
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
}

if (typeof Element !== "undefined" && !Element.prototype.scrollTo) {
  Element.prototype.scrollTo = () => {}
}

// 导航轨的"把活动刻度滚进可视区"和定位后的滚动都走 scrollIntoView：jsdom 同样没有。
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}
