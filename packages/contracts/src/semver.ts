/**
 * The little semver the hive needs: versions like 1.4.2 and ranges like ^1, ~1.2 or 1.2.3, enough to
 * negotiate capability versions at the entrance. Nothing else: no pre-releases, no ||, no >=.
 */

export type Version = readonly [number, number, number]

export const parseVersion = (text: string): Version | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

export const compareVersions = (a: string, b: string) => {
  const [x, y] = [parseVersion(a), parseVersion(b)]
  if (!x || !y) throw new Error(`not a version: ${!x ? a : b}`)
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

const RANGE = /^([\^~]?)(\d+)(?:\.(\d+))?(?:\.(\d+))?$/

/** The versions a range lets in: from `lower` (included) up to `upper` (excluded). Null for an unreadable range. */
export const rangeBounds = (range: string): { lower: string; upper: string } | null => {
  const match = RANGE.exec(range)
  if (!match) return null
  const [, operator, majorText, minorText, patchText] = match
  const [major, minor, patch] = [Number(majorText), Number(minorText ?? 0), Number(patchText ?? 0)]
  const lower = `${major}.${minor}.${patch}`
  const parts = patchText !== undefined ? 3 : minorText !== undefined ? 2 : 1
  if (operator === '^') {
    if (major > 0 || parts === 1) return { lower, upper: `${major + 1}.0.0` }
    if (minor > 0 || parts === 2) return { lower, upper: `0.${minor + 1}.0` }
    return { lower, upper: `0.0.${patch + 1}` }
  }
  // ~1 and a bare 1 mean 1.x; ~1.2 and 1.2 mean 1.2.x; ~1.2.3 is 1.2.x from 1.2.3, a bare 1.2.3 is exactly it.
  if (parts === 1) return { lower, upper: `${major + 1}.0.0` }
  if (parts === 2 || operator === '~') return { lower, upper: `${major}.${minor + 1}.0` }
  return { lower, upper: `${major}.${minor}.${patch + 1}` }
}

export const satisfies = (version: string, range: string) => {
  const bounds = rangeBounds(range)
  return !!bounds && !!parseVersion(version) && compareVersions(version, bounds.lower) >= 0 && compareVersions(version, bounds.upper) < 0
}
