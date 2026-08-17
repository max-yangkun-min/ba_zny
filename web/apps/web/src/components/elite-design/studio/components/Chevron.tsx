// 矢量箭头（用于开合拉手），跟随 currentColor。
export function Chevron({ dir, size = 14 }: { dir: 'left' | 'right' | 'up' | 'down'; size?: number }) {
  const points = {
    left: '15 18 9 12 15 6',
    right: '9 18 15 12 9 6',
    up: '6 15 12 9 18 15',
    down: '6 9 12 15 18 9',
  }[dir]
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points={points} />
    </svg>
  )
}
