import * as React from "react"

type AnyFunction = (...args: never[]) => unknown

/**
 * `useEffectEvent`：React 19.2 起内置；本包还要支持 React 18，缺失时用 ref 实现同样的语义——
 * 返回的函数总是调用最新一次渲染的回调，只能在 effect / 事件回调里调用，不能写进依赖数组。
 */
function useEffectEventShim<T extends AnyFunction>(callback: T): T {
  const ref = React.useRef(callback)
  React.useLayoutEffect(() => {
    ref.current = callback
  })
  return React.useCallback(((...args) => ref.current(...args)) as T, [])
}

const builtin = (React as unknown as { useEffectEvent?: <T extends AnyFunction>(callback: T) => T }).useEffectEvent

export const useEffectEvent: <T extends AnyFunction>(callback: T) => T = builtin ?? useEffectEventShim
