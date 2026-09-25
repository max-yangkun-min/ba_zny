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

// 历史分页哨兵与视口测量用 IntersectionObserver：jsdom 没有，补一个永不触发的桩（需要触发的用例自己 stub）。
class IntersectionObserverStub {
  readonly root = null
  readonly rootMargin = "0px"
  readonly thresholds: number[] = []
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
}

if (typeof globalThis.IntersectionObserver === "undefined") {
  globalThis.IntersectionObserver = IntersectionObserverStub as unknown as typeof IntersectionObserver
}
