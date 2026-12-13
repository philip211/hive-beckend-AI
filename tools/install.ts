/**
 * Screen 0: the installer. Checks the machine, then starts the hive's services one at a time and says where
 * the console is. Every failed check comes with the command or step that fixes it.
 *
 *   npm run hive -- install                checks, then start
 *   npm run hive -- install --check        checks only, nothing started
 *   npm run hive -- install --domain hive.example.com   also check ports 80/443 and the domain's DNS
 *   --json   one JSON object at the end, for scripts      --quiet   only problems and the result
 */
import { execFile } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { statfsSync } from 'node:fs'
import { createServer } from 'node:net'
import { arch, cpus, platform, release, totalmem } from 'node:os'

const GB = 1024 ** 3

/** What the machine is, gathered once; the verdicts below are pure functions of it. */
export type Facts = {
  platform: NodeJS.Platform
  release: string
  arch: string
  cores: number
  memoryBytes: number
  /** Free space where the hive keeps its data, null when the system would not say. */
  diskFreeBytes: number | null
  docker: { version: string | null; compose: string | null; daemon: boolean }
  /** Ports the hive needs, and whether something else holds them. */
  ports: { port: number; service: string; busy: boolean; holder?: string }[]
  /** Hive services already running: their ports are busy because of us, which is fine. */
  running: string[]
  domain?: { name: string; addresses: string[] | null }
}

export type CheckState = 'ok' | 'warn' | 'fail'
export type Check = { id: string; title: string; state: CheckState; detail: string; fix?: string }

const gb = (bytes: number) => `${(bytes / GB).toFixed(bytes < 10 * GB ? 1 : 0)} ГБ`

const portFix = (facts: Facts, port: number, holder?: string) =>
  holder
    ? `его держит контейнер ${holder} другого проекта: остановите его (docker stop ${holder}), если он сейчас не нужен`
    : facts.platform === 'win32'
      ? `кто держит порт: netstat -ano | findstr :${port}, затем остановите этот процесс`
      : `кто держит порт: sudo lsof -i :${port}, затем остановите этот процесс`

/** The verdicts, in the order a person reads them. Pure: same facts, same answer. */
export const evaluate = (facts: Facts): Check[] => {
  const checks: Check[] = []

  const supported = facts.platform === 'linux' || facts.platform === 'darwin' || facts.platform === 'win32'
  checks.push({
    id: 'os',
    title: 'Система',
    state: !supported ? 'fail' : facts.platform === 'linux' ? 'ok' : 'warn',
    detail: `${facts.platform} ${facts.release}, ${facts.arch}`,
    fix: !supported ? 'нужен Linux, macOS или Windows с Docker' : facts.platform === 'linux' ? undefined : 'для разработки подходит; боевой улей ставьте на Linux',
  })

  checks.push({
    id: 'cpu',
    title: 'Процессор',
    state: facts.cores >= 4 ? 'ok' : facts.cores >= 2 ? 'warn' : 'fail',
    detail: `${facts.cores} ${facts.cores === 1 ? 'ядро' : facts.cores < 5 ? 'ядра' : 'ядер'}`,
    fix: facts.cores >= 4 ? undefined : facts.cores >= 2 ? 'улей запустится, но под нагрузкой нужно от 4 ядер' : 'нужно хотя бы 2 ядра',
  })

  checks.push({
    id: 'memory',
    title: 'Память',
    state: facts.memoryBytes >= 4 * GB ? 'ok' : facts.memoryBytes >= 2 * GB ? 'warn' : 'fail',
    detail: gb(facts.memoryBytes),
    fix: facts.memoryBytes >= 4 * GB ? undefined : facts.memoryBytes >= 2 * GB ? 'хватит для пробы; для работы нужно от 4 ГБ' : 'нужно хотя бы 2 ГБ памяти',
  })

  checks.push(
    facts.diskFreeBytes === null
      ? { id: 'disk', title: 'Диск', state: 'warn', detail: 'система не сообщила свободное место', fix: 'проверьте вручную: нужно от 10 ГБ' }
      : {
          id: 'disk',
          title: 'Диск',
          state: facts.diskFreeBytes >= 10 * GB ? 'ok' : facts.diskFreeBytes >= 5 * GB ? 'warn' : 'fail',
          detail: `свободно ${gb(facts.diskFreeBytes)}`,
          fix: facts.diskFreeBytes >= 10 * GB ? undefined : facts.diskFreeBytes >= 5 * GB ? 'данных и бэкапов скоро станет больше: освободите до 10 ГБ' : 'нужно хотя бы 5 ГБ: освободите место',
        },
  )

  const { docker } = facts
  checks.push({
    id: 'docker',
    title: 'Docker',
    state: docker.version && docker.compose && docker.daemon ? 'ok' : 'fail',
    detail: !docker.version ? 'не найден' : !docker.compose ? `${docker.version}, без compose` : !docker.daemon ? `${docker.version}, но служба не запущена` : `${docker.version}, compose ${docker.compose}`,
    fix: !docker.version
      ? 'установите Docker: https://docs.docker.com/get-started/get-docker/'
      : !docker.compose
        ? 'нужен плагин compose v2: https://docs.docker.com/compose/install/'
        : !docker.daemon
          ? facts.platform === 'linux'
            ? 'запустите службу: sudo systemctl start docker'
            : 'запустите Docker Desktop и дождитесь, пока он будет готов'
          : undefined,
  })

  for (const { port, service, busy, holder } of facts.ports) {
    const ours = facts.running.includes(service)
    checks.push({
      id: `port-${port}`,
      title: `Порт ${port}`,
      state: busy && !ours ? 'fail' : 'ok',
      detail: ours ? `${service} улья уже работает` : busy ? `занят${holder ? ` контейнером ${holder}` : ''}: нужен для ${service}` : `свободен (${service})`,
      fix: busy && !ours ? portFix(facts, port, holder) : undefined,
    })
  }

  if (facts.domain) {
    const { name, addresses } = facts.domain
    checks.push({
      id: 'dns',
      title: 'Домен',
      state: addresses?.length ? 'ok' : 'fail',
      detail: addresses?.length ? `${name} → ${addresses.join(', ')}` : `${name} не находится в DNS`,
      fix: addresses?.length ? undefined : `создайте запись A для ${name} на адрес этого сервера и подождите, пока она разойдётся`,
    })
  }

  return checks
}

export const blocking = (checks: Check[]) => checks.filter((check) => check.state === 'fail')

/** Services in the order they start: storage first, then its pool, then the bus. */
export const SERVICES = [
  { service: 'postgres', label: 'Хранилище (Postgres)', ports: [5532] },
  { service: 'pgbouncer', label: 'Пул соединений (PgBouncer)', ports: [6432] },
  { service: 'nats', label: 'Шина (NATS)', ports: [4222, 8222] },
  { service: 'minio', label: 'Хранилище бэкапов (MinIO)', ports: [9120, 9121] },
] as const

/** Ten hexes, filled as the steps go: ⬢ done, ⬡ still ahead. */
export const hexProgress = (done: number, total: number) => {
  const filled = total === 0 ? 10 : Math.round((done / total) * 10)
  return `${'⬢'.repeat(filled)}${'⬡'.repeat(10 - filled)} ${done}/${total}`
}

const MARK: Record<CheckState, string> = { ok: '✓', warn: '!', fail: '✗' }

export const formatCheck = (check: Check) => `  ${MARK[check.state]} ${check.title.padEnd(11)} ${check.detail}${check.fix ? `\n      → ${check.fix}` : ''}`

// ---------- Gathering the facts ----------

const capture = (command: string, args: string[]) =>
  new Promise<string | null>((resolve) => {
    execFile(command, args, { timeout: 15_000, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim()))
  })

const bindFails = (port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    const server = createServer()
    // Only "address in use" means someone holds it; no right to bind 80/443 without root is not that.
    server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'EADDRINUSE'))
    server.once('listening', () => server.close(() => resolve(false)))
    server.listen(port, host)
  })

/** Both addresses: a process may hold only one of them. */
const portBusy = async (port: number) => (await bindFails(port, '127.0.0.1')) || (await bindFails(port, '0.0.0.0'))

const freeSpace = (path: string) => {
  try {
    const stats = statfsSync(path)
    return stats.bavail * stats.bsize
  } catch {
    return null
  }
}

export const gatherFacts = async (root: string, composeArgs: string[], domain?: string): Promise<Facts> => {
  const version = await capture('docker', ['--version'])
  const composeVersion = version ? await capture('docker', ['compose', 'version', '--short']) : null
  const daemon = version ? (await capture('docker', ['info', '--format', '{{.ServerVersion}}'])) !== null : false
  const running = daemon && composeVersion ? ((await capture('docker', [...composeArgs, 'ps', '--services', '--status', 'running'])) ?? '').split(/\s+/).filter(Boolean) : []
  const needed: { port: number; service: string }[] = SERVICES.flatMap(({ service, ports }) => ports.map((port) => ({ port, service })))
  if (domain) needed.push({ port: 80, service: 'входа по HTTP' }, { port: 443, service: 'входа по HTTPS' })
  const ports = await Promise.all(
    needed.map(async (entry) => {
      // A container of another project is the usual culprit on a developer's machine. Docker Desktop
      // publishes its ports so that a bind test does not see them, so Docker itself is asked first.
      const holder = daemon ? ((await capture('docker', ['ps', '--filter', `publish=${entry.port}`, '--format', '{{.Names}}'])) ?? '').split(/\s+/).find((name) => name && !name.startsWith('hive-')) : undefined
      const busy = !!holder || (await portBusy(entry.port))
      return holder ? { ...entry, busy, holder } : { ...entry, busy }
    }),
  )
  return {
    platform: platform(),
    release: release(),
    arch: arch(),
    cores: cpus().length,
    memoryBytes: totalmem(),
    diskFreeBytes: freeSpace(root),
    docker: { version: version?.replace(/^Docker version\s*/, '').split(',')[0] ?? null, compose: composeVersion, daemon },
    ports,
    running,
    domain: domain ? { name: domain, addresses: await lookup(domain, { all: true }).then((found) => found.map((entry) => entry.address)).catch(() => null) } : undefined,
  }
}
