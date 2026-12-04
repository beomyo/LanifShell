import type { TrendSegment } from '../../../../shared/capacity'

/**
 * A stored trend, drawn with its gaps left as gaps.
 *
 * Sparkline draws a latest-window array and assumes every adjacent pair is one
 * interval apart. A capacity series is not that: it can span days, change
 * resolution, and contain hours where nothing was measured. Joining across
 * those would draw a straight line through time nobody observed, which is the
 * one thing the forecast code refuses to do and the chart must not do either.
 *
 * Each segment becomes its own path. A hole between segments stays a hole.
 */
export function TrendChart({
  segments,
  height = 40,
  color = 'var(--accent)',
  max = 100,
  from,
  to
}: {
  segments: TrendSegment[]
  height?: number
  color?: string
  max?: number
  /** The queried window. When known, the line is positioned inside it rather
   *  than stretched across the chart: a host sampled for two hours of a day
   *  should look like two hours of a day. */
  from?: number
  to?: number
}): React.JSX.Element {
  const points = segments.flatMap((s) => s.points)
  if (points.length === 0) {
    return <div className="trend-empty" style={{ height }} />
  }
  const first = from ?? points[0].ts
  const last = to ?? points[points.length - 1].ts
  const span = Math.max(1, last - first)
  const w = 100
  const h = 100
  const x = (ts: number): number => ((ts - first) / span) * w
  const y = (v: number): number => h - (Math.max(0, Math.min(max, v)) / max) * h

  return (
    <svg className="spark trend-chart" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ height }}>
      {segments.map((seg, i) => {
        if (seg.points.length === 0) return null
        const d = seg.points
          .map((p, j) => `${j === 0 ? 'M' : 'L'}${x(p.ts).toFixed(2)},${y(p.v).toFixed(2)}`)
          .join(' ')
        return (
          <path
            key={i}
            d={d}
            fill="none"
            stroke={color}
            strokeWidth={1.4}
            vectorEffect="non-scaling-stroke"
            strokeLinejoin="round"
          />
        )
      })}
    </svg>
  )
}
