/** "Brood" cells (6) are held to a stricter SLO: a hexagon with a small ring inside, as on the sphere. */
export const BroodMark = () => (
  <svg className="brood-mark" viewBox="0 0 12 12" aria-label="расплод: строгий SLO" role="img">
    <path d="M6 1 10.3 3.5v5L6 11 1.7 8.5v-5Z" fill="none" stroke="currentColor" strokeWidth="1" />
    <circle cx="6" cy="6" r="1.6" fill="none" stroke="currentColor" strokeWidth="1" />
  </svg>
)
