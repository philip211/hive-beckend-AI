/**
 * The shape of what is coming, while it comes: grey bars where the text will be, breathing slowly.
 * Announced once as a status, so a screen reader hears «загружается», not a row of nothing.
 */
export const SkeletonLines = ({ widths, label, className = '' }: { widths: string[]; label: string; className?: string }) => (
  <div className={`skeleton ${className}`} role="status" aria-label={label}>
    {widths.map((width, index) => (
      <span key={index} className="skeleton__line" style={{ width }} />
    ))}
  </div>
)

/** Rows shaped like attention and change items: a mark, a title, a detail. */
export const SkeletonItems = ({ count, label }: { count: number; label: string }) => (
  <div className="skeleton skeleton--items" role="status" aria-label={label}>
    {Array.from({ length: count }, (_, index) => (
      <span key={index} className="skeleton__item">
        <i />
        <span className="skeleton__line" style={{ width: `${72 - index * 14}%` }} />
        <span className="skeleton__line skeleton__line--thin" style={{ width: `${52 - index * 8}%` }} />
      </span>
    ))}
  </div>
)
