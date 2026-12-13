import type { IconName } from '../kit/icons'

/**
 * The person's pass: what the profile card shows, worked out from who is signed in. Pure, so the card is
 * the same on every open and testable without a browser. Everything printed on it is derived: the number
 * and the barcode from the e-mail, the clearance and zones from the role. Nothing here grants access; the
 * pass only shows what the role already allows.
 */

export type Person = { name: string; email: string; role: string; passkey: boolean }

export type Zone = { id: string; label: string; icon: IconName }

export const ZONES: Zone[] = [
  { id: 'plans', label: 'Планы класса C', icon: 'plans' },
  { id: 'sandbox', label: 'Песочница', icon: 'sandbox' },
  { id: 'backups', label: 'Бэкапы', icon: 'backups' },
  { id: 'updates', label: 'Обновления', icon: 'updates' },
  { id: 'security', label: 'Безопасность', icon: 'security' },
  { id: 'people', label: 'Люди и роли', icon: 'user' },
]

type Clearance = { level: 'A' | 'B' | 'C'; title: string; scope: string; role: string; zones: string[] }

const CLEARANCES: Record<string, Clearance> = {
  владелец: { level: 'A', title: 'полный', scope: 'решает планы класса C', role: 'Владелец улья', zones: ZONES.map((zone) => zone.id) },
  разработчик: { level: 'B', title: 'рабочий', scope: 'планы A и B, песочница', role: 'Разработчик', zones: ['sandbox', 'backups', 'updates'] },
  наблюдатель: { level: 'C', title: 'наблюдение', scope: 'только чтение', role: 'Наблюдатель', zones: [] },
}

export const clearanceFor = (role: string) => CLEARANCES[role] ?? CLEARANCES.наблюдатель

/** Two letters at most: first and last word, so «Анна Петрова» is «АП» and «Администратор» is «А». */
export const initialsOf = (name: string) => {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return '?'
  const first = words[0][0]
  const last = words.length > 1 ? words[words.length - 1][0] : ''
  return (first + last).toUpperCase()
}

/** FNV-1a: a small stable hash, so one e-mail always gets the same number and barcode. */
const hash = (text: string) => {
  let value = 0x811c9dc5
  for (const char of text) {
    value ^= char.codePointAt(0) ?? 0
    value = Math.imul(value, 0x01000193) >>> 0
  }
  return value
}

/** «0451-7A»: four digits and two base-36 signs from the e-mail. */
export const passNumber = (email: string) => {
  const value = hash(email.toLowerCase())
  const digits = String(value % 10_000).padStart(4, '0')
  const tail = Math.floor(value / 10_000).toString(36).toUpperCase().slice(-2).padStart(2, '0')
  return `${digits}-${tail}`
}

const LATIN: Record<string, string> = {
  а: 'A', б: 'B', в: 'V', г: 'G', д: 'D', е: 'E', ё: 'E', ж: 'ZH', з: 'Z', и: 'I', й: 'I', к: 'K', л: 'L', м: 'M', н: 'N', о: 'O', п: 'P',
  р: 'R', с: 'S', т: 'T', у: 'U', ф: 'F', х: 'KH', ц: 'TS', ч: 'CH', ш: 'SH', щ: 'SHCH', ъ: '', ы: 'Y', ь: '', э: 'E', ю: 'IU', я: 'IA',
}

/** Machine-zone text: Latin capitals and digits, everything else a filler «<». */
const machine = (text: string) =>
  [...text.toLowerCase()]
    .map((char) => LATIN[char] ?? char.toUpperCase())
    .join('')
    .replace(/[^A-Z0-9]+/g, '<')

const fill = (text: string, width: number) => (text + '<'.repeat(width)).slice(0, width)

/** The check digit of the machine zone (7-3-1 weights over the line, as on travel documents). */
const checkDigit = (text: string) => {
  const weights = [7, 3, 1]
  let sum = 0
  ;[...text].forEach((char, index) => {
    const value = /\d/.test(char) ? Number(char) : /[A-Z]/.test(char) ? char.charCodeAt(0) - 55 : 0
    sum += value * weights[index % 3]
  })
  return String(sum % 10)
}

const MRZ_WIDTH = 30

/** Two lines of the machine-readable zone: who, then number, clearance, environment and date of issue. */
export const machineZone = (person: Person, environment: string, issued: Date) => {
  const clearance = clearanceFor(person.role)
  const first = fill(`HV<${machine(person.name)}<<${machine(clearance.role)}`, MRZ_WIDTH)
  const date = `${issued.getFullYear()}${String(issued.getMonth() + 1).padStart(2, '0')}${String(issued.getDate()).padStart(2, '0')}`
  const body = fill(`${passNumber(person.email).replace('-', '')}<${clearance.level}<${machine(environment)}<${date}`, MRZ_WIDTH - 1)
  return [first, body + checkDigit(body)] as const
}

/** Bar widths (1–3) for the barcode under the machine zone: 48 bars from the hash, the same every time. */
export const barcode = (email: string) => {
  let value = hash(`bars:${email.toLowerCase()}`)
  return Array.from({ length: 48 }, (_, index) => {
    if (index % 16 === 0) value = hash(`${value}:${index}`)
    const width = ((value >>> ((index % 16) * 2)) & 3) || 1
    return width
  })
}
