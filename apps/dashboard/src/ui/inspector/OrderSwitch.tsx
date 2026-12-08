import type { CellOrder } from './groupStats'

const OPTIONS: { value: CellOrder; label: string }[] = [
  { value: 'urgency', label: 'Проблемные первыми' },
  { value: 'load', label: 'По нагрузке' },
]

/**
 * How the comb is ordered. The order is taken once and then holds still, so cells do not
 * shuffle under the pointer as loads move; pressing an option again re-sorts with fresh figures.
 */
export const OrderSwitch = ({ value, onChange }: { value: CellOrder; onChange: (order: CellOrder) => void }) => (
  <span className="order-switch" role="group" aria-label="Порядок сот">
    {OPTIONS.map((option) => (
      <button
        key={option.value}
        type="button"
        aria-pressed={value === option.value}
        title={value === option.value ? 'Пересортировать по свежим данным' : undefined}
        onClick={() => onChange(option.value)}
      >
        {option.label}
      </button>
    ))}
  </span>
)
