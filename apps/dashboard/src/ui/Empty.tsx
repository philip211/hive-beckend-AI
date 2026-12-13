import type { ReactNode } from 'react'

/** An empty place says so: a small outline hexagon, drawn like the cells, and one sentence. Never a blank. */
export const Empty = ({ className, children }: { className: string; children: ReactNode }) => (
  <p className={`empty ${className}`}>
    <svg className="empty__mark" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.6 13.5 4.8v6.4L8 14.4 2.5 11.2V4.8Z" fill="none" stroke="currentColor" strokeWidth="1.25" />
    </svg>
    <span>{children}</span>
  </p>
)
