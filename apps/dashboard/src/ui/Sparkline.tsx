import { useId } from 'react'

type SparklineProps = {
  values: number[]
  width: number
  height: number
  /** Fixed top of the scale; by default the largest value. */
  max?: number
  tone?: 'glacier' | 'ember' | 'honey'
  label: string
}

/** A small line-and-area chart for recent history. */
export const Sparkline = ({ values, width, height, max, tone = 'glacier', label }: SparklineProps) => {
  const gradientId = useId()
  if (values.length < 2) return <svg className="sparkline" width={width} height={height} role="img" aria-label={label} />

  const top = max ?? Math.max(...values, 1e-6)
  const step = width / (values.length - 1)
  const points = values.map((value, i) => [i * step, height - 2 - (Math.min(value, top) / top) * (height - 4)] as const)
  const line = points.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('')
  const area = `${line}L${width},${height}L0,${height}Z`
  const [lastX, lastY] = points[points.length - 1]

  return (
    <svg className={`sparkline sparkline--${tone}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      <defs>
        <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.28" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradientId})`} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
      <circle cx={lastX} cy={lastY} r="2.25" fill="currentColor" />
    </svg>
  )
}
