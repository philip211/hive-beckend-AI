import { compareVersions, rangeBounds, satisfies, type Capability, type DenyReason } from '@hive/contracts'

/**
 * The versions of each capability the hive serves. A version stays served for at least six months
 * after the next one is released (the support window of the spec); `retiresAt` says when it goes.
 */
export type Release = { version: string; releasedAt: string; retiresAt?: string }

export const CATALOG: Record<Capability, Release[]> = {
  data: [{ version: '1.0.0', releasedAt: '2026-12-08' }],
  stream: [{ version: '1.0.0', releasedAt: '2026-12-08' }],
  ai: [{ version: '1.0.0', releasedAt: '2026-12-08' }],
  files: [{ version: '1.0.0', releasedAt: '2026-12-08' }],
  auth: [{ version: '1.0.0', releasedAt: '2026-12-08' }],
}

/** Six months, as the spec words the support window. */
export const SUPPORT_MONTHS = 6

/** Broken promises in a catalog: a version retired before six months of its successor ran out. */
export const catalogProblems = (catalog: Record<string, Release[]>) => {
  const problems: string[] = []
  for (const [capability, releases] of Object.entries(catalog)) {
    const ordered = [...releases].sort((a, b) => compareVersions(a.version, b.version))
    ordered.forEach((release, index) => {
      if (!release.retiresAt) return
      const next = ordered[index + 1]
      if (!next) problems.push(`${capability}@${release.version} retires with no newer version to move to`)
      else {
        const earliest = new Date(next.releasedAt)
        earliest.setUTCMonth(earliest.getUTCMonth() + SUPPORT_MONTHS)
        if (new Date(release.retiresAt) < earliest) problems.push(`${capability}@${release.version} retires before ${SUPPORT_MONTHS} months of ${next.version}`)
      }
    })
  }
  return problems
}

export type Negotiation =
  | { kind: 'granted'; version: string }
  | { kind: 'denied'; reason: DenyReason }
  /** The client asks only for versions older than any the hive still serves: it has to update. */
  | { kind: 'upgrade' }

/**
 * The newest version that the client asks for, the app is enabled for, and the hive still serves.
 * A client behind the hive must update; a client ahead of it (built against a version not out yet) only
 * loses the capability, since an update would not help it.
 */
export const negotiate = (releases: Release[], clientRange: string, appRange: string | undefined, now: number): Negotiation => {
  if (!appRange) return { kind: 'denied', reason: 'not_enabled' }
  const served = releases.filter((release) => !release.retiresAt || Date.parse(release.retiresAt) > now).map((release) => release.version)
  const common = served.filter((version) => satisfies(version, clientRange) && satisfies(version, appRange)).sort(compareVersions)
  const best = common.at(-1)
  if (best) return { kind: 'granted', version: best }
  const bounds = rangeBounds(clientRange)
  const newestServed = [...served].sort(compareVersions).at(-1)
  if (bounds && newestServed && compareVersions(bounds.upper, newestServed) <= 0 && served.some((version) => satisfies(version, appRange))) return { kind: 'upgrade' }
  return { kind: 'denied', reason: 'version' }
}
