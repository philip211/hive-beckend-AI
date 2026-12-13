/**
 * What runs beside the load and writes into the run's journal, read-only, each line stamped with the
 * same clock (epoch ms) as the requests:
 * - bus: every event of the hive (hive.>) as it is published: plans, votes, the ladder, vitals of every
 *   instance, the fronts' reports. A plain subscription: nothing is stored or acknowledged.
 * - cpu: each second, the processor time of every hive process, by role, in cores (1.0 = one core busy
 *   the whole second: the ceiling of a Node process's JavaScript), and of the whole machine.
 * - db: each second, Postgres sessions of the app's database by state, and PgBouncer's pool queue.
 * - docker: every ~4 s (one `docker stats` takes that long), each container's processor and memory:
 *   Postgres, PgBouncer, NATS apart. Windows does not give the Docker VM's own processor time.
 * - log: new lines of the `hive dev` log, for what is not on the bus (the fronts' admission, the cache).
 * And once, before and after: what else on the machine took the processor (topProcesses).
 */
import { connect } from '@nats-io/transport-node'
import { spawn, execFile } from 'node:child_process'
import { closeSync, openSync, readSync, statSync, type WriteStream } from 'node:fs'
import { cpus } from 'node:os'
import { createInterface } from 'node:readline'
import pg from 'pg'

export type Journal = (line: Record<string, unknown> & { src: string }) => void
export const journalTo = (stream: WriteStream): Journal => (line) => {
  stream.write(`${JSON.stringify({ t: Number((performance.timeOrigin + performance.now()).toFixed(3)), ...line })}\n`)
}

type Stop = () => Promise<void>

export const recordBus = async (write: Journal, servers: string): Promise<Stop> => {
  // the HIVE account sees the hive's own topics and the vitals every app account exports to it
  const nc = await connect({ servers: servers.split(','), name: 'hive-loadtest-recorder', user: 'admin', pass: 'admin-dev' })
  const decoder = new TextDecoder()
  const sub = nc.subscribe('hive.>', {
    callback: (error, message) => {
      if (error) return write({ src: 'bus', subject: 'error', error: error.message })
      const text = decoder.decode(message.data)
      let event: unknown = text
      try {
        event = JSON.parse(text)
      } catch {
        // not every subject carries JSON: keep the text
      }
      write({ src: 'bus', subject: message.subject, event })
    },
  })
  return async () => {
    sub.unsubscribe()
    await nc.drain()
  }
}

type Proc = { pid: number; ppid: number; cmd: string }
/** Which hive process a node.exe is, from its command line and its parent. */
export const roleOf = (proc: Proc, all: Map<number, Proc>, self: number, heapRoles: Record<string, string>): string => {
  const { cmd } = proc
  // a cell instance: started by the orchestrator with the cell's heap ceiling and env file
  const isCell = (p: Proc) => p.cmd.includes('--env-file') && p.cmd.includes('--max-old-space-size')
  const isOrchestrator = (p: Proc) => p.cmd.includes('--watch-cells') || [...all.values()].some((child) => child.ppid === p.pid && isCell(child))
  if (proc.pid === self) return 'generator'
  if (isOrchestrator(proc)) return 'orchestrator'
  const parent = all.get(proc.ppid)
  if (parent && isOrchestrator(parent) && isCell(proc)) {
    const heap = /--max-old-space-size=(\d+)/.exec(cmd)?.[1]
    return `cell:${(heap && heapRoles[heap]) ?? 'unknown'}`
  }
  if (/apps[\\/]stream/.test(cmd)) return 'stream'
  if (/apps[\\/]entrance/.test(cmd)) return 'entrance'
  if (cmd.includes('vite')) return 'console'
  // queen, quorum, collector, keeper: `node src/main.ts`, or `node --watch src/main.ts` and the real one as its child
  if (/^\S*node(\.exe)?"?\s+src[\\/]main\.ts/.test(cmd.trim()) || (parent?.cmd.includes('--watch') && /src[\\/]main\.ts/.test(cmd))) return 'services'
  return 'other'
}

const powershell = (script: string) =>
  new Promise<string>((resolve, reject) =>
    execFile('powershell', ['-NoProfile', '-Command', script], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout))),
  )

const listNode = async (): Promise<Map<number, Proc>> => {
  const out = await powershell(
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { '{0}\t{1}\t{2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }",
  )
  const all = new Map<number, Proc>()
  for (const line of out.split(/\r?\n/)) {
    const [pid, ppid, ...rest] = line.split('\t')
    if (pid && ppid) all.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), cmd: rest.join('\t') })
  }
  return all
}

const machineTimes = () => cpus().reduce((sum, cpu) => ({ busy: sum.busy + cpu.times.user + cpu.times.sys + cpu.times.irq + cpu.times.nice, all: sum.all + cpu.times.user + cpu.times.sys + cpu.times.irq + cpu.times.nice + cpu.times.idle }), { busy: 0, all: 0 })

/** heapRoles: the heap ceiling the orchestrator gives each cell (--max-old-space-size) → the cell's name. */
export const recordCpu = async (write: Journal, heapRoles: Record<string, string>): Promise<Stop> => {
  let procs = await listNode()
  // Listing processes with their command lines costs PowerShell and WMI about 1.3 s of a core: done every
  // 10 s it was a burst of its own in every run (seen as a 10-second rhythm in the waits). Now it is done
  // only when the sampler below sees a node process it does not know yet, and at most every 5 s.
  let listing = false
  let listedAt = Date.now()
  const relist = () => {
    if (listing || Date.now() - listedAt < 5_000) return
    listing = true
    listNode()
      .then((next) => (procs = next))
      .catch(() => undefined)
      .finally(() => {
        listing = false
        listedAt = Date.now()
      })
  }
  // one long-lived PowerShell: each second the processor time so far of every node and of the Docker VM
  const child = spawn(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      "while ($true) { $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); $p = Get-Process -Name node,vmmemWSL,vmmem -ErrorAction SilentlyContinue | ForEach-Object { '{0}:{1}:{2}:{3}' -f $_.Id, $_.ProcessName, [math]::Round($_.TotalProcessorTime.TotalMilliseconds), $_.WorkingSet64 }; [Console]::Out.WriteLine(\"$t \" + ($p -join ' ')); [Console]::Out.Flush(); Start-Sleep -Milliseconds 1000 }",
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  let before: { t: number; cpu: Map<number, number>; machine: ReturnType<typeof machineTimes> } | null = null
  const cores = cpus().length
  createInterface({ input: child.stdout }).on('line', (line) => {
    const [stamp, ...items] = line.trim().split(' ')
    const t = Number(stamp)
    if (!Number.isFinite(t)) return
    const cpu = new Map<number, number>()
    const memory = new Map<number, number>()
    const names = new Map<number, string>()
    for (const item of items) {
      const [pid, name, ms, ws] = item.split(':')
      if (!pid) continue
      if (name === 'node' && !procs.has(Number(pid))) relist()
      cpu.set(Number(pid), Number(ms))
      memory.set(Number(pid), Number(ws))
      names.set(Number(pid), name ?? '')
    }
    const machine = machineTimes()
    if (before) {
      const wall = t - before.t
      const roles: Record<string, { cores: number; mb: number; n: number }> = {}
      for (const [pid, ms] of cpu) {
        const was = before.cpu.get(pid)
        if (was === undefined) continue
        const name = names.get(pid)!
        const role = name.startsWith('vmmem') ? 'docker' : (procs.get(pid) ? roleOf(procs.get(pid)!, procs, process.pid, heapRoles) : 'other')
        const entry = (roles[role] ??= { cores: 0, mb: 0, n: 0 })
        entry.cores += Math.max(0, ms - was) / wall
        entry.mb += (memory.get(pid) ?? 0) / 1_048_576
        entry.n++
      }
      for (const entry of Object.values(roles)) {
        entry.cores = Number(entry.cores.toFixed(3))
        entry.mb = Math.round(entry.mb)
      }
      const busy = (machine.busy - before.machine.busy) / Math.max(1, machine.all - before.machine.all)
      write({ src: 'cpu', machine: Number(busy.toFixed(3)), cores, roles })
    }
    before = { t, cpu, machine }
  })
  return async () => {
    child.kill()
  }
}

export type DbOptions = { host: string; port: number; bouncerPort: number; user: string; password: string; database: string }

export const recordDb = async (write: Journal, options: DbOptions): Promise<Stop> => {
  const postgres = new pg.Client({ host: options.host, port: options.port, user: options.user, password: options.password, database: options.database })
  const bouncer = new pg.Client({ host: options.host, port: options.bouncerPort, user: options.user, password: options.password, database: 'pgbouncer' })
  await postgres.connect()
  let bouncerUp = true
  await bouncer.connect().catch((error: Error) => {
    bouncerUp = false
    write({ src: 'db', error: `pgbouncer: ${error.message}` })
  })
  let busy = false
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      const sessions = await postgres.query<{ usename: string; state: string; wait: string; n: string; oldest_ms: string }>(
        `SELECT usename, coalesce(state, '') AS state, coalesce(wait_event_type, '') AS wait, count(*) AS n,
                max(extract(epoch FROM now() - coalesce(xact_start, state_change)) * 1000)::bigint AS oldest_ms
           FROM pg_stat_activity
          WHERE datname = $1 AND backend_type = 'client backend' AND pid <> pg_backend_pid()
          GROUP BY 1, 2, 3`,
        [options.database],
      )
      // what Postgres is doing this second: the longest-running statements, cut short
      const running = await postgres.query<{ usename: string; ms: string; wait: string; query: string }>(
        `SELECT usename, (extract(epoch FROM now() - query_start) * 1000)::bigint AS ms, coalesce(wait_event, '') AS wait, left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query
           FROM pg_stat_activity
          WHERE datname = $1 AND state = 'active' AND backend_type = 'client backend' AND pid <> pg_backend_pid()
          ORDER BY query_start LIMIT 3`,
        [options.database],
      )
      const pools = bouncerUp ? (await bouncer.query('SHOW POOLS')).rows.filter((row: { database: string }) => row.database === options.database) : []
      write({
        src: 'db',
        running: running.rows.map((row) => ({ user: row.usename, ms: Number(row.ms), wait: row.wait, query: row.query })),
        sessions: sessions.rows.map((row) => ({ user: row.usename, state: row.state, wait: row.wait, n: Number(row.n), oldestMs: Number(row.oldest_ms) })),
        pools: pools.map((row: Record<string, string>) => ({
          user: row.user,
          clActive: Number(row.cl_active),
          clWaiting: Number(row.cl_waiting),
          svActive: Number(row.sv_active),
          svIdle: Number(row.sv_idle),
          maxwaitMs: Number(row.maxwait) * 1000 + Math.round(Number(row.maxwait_us ?? 0) / 1000),
        })),
      })
    } catch (error) {
      write({ src: 'db', error: (error as Error).message })
    } finally {
      busy = false
    }
  }, 1_000)
  return async () => {
    clearInterval(timer)
    await postgres.end().catch(() => undefined)
    if (bouncerUp) await bouncer.end().catch(() => undefined)
  }
}

/** A line of `hive dev` (turbo's dev task) or `hive dev --no-watch` (its start task): service, then what it said. */
export const LOG_LINE = /^(?:@hive\/[\w-]+:(?:dev|start): )?\[(\w+)\]\s+[\d:]{8}\s+(.*)$/

/** Follows a log file from its current end; lines of the cells' request log (JSON with "level") are left out. */
export const recordLog = (write: Journal, path: string): Stop => {
  let offset = statSync(path).size
  let rest = ''
  const timer = setInterval(() => {
    const size = statSync(path).size
    if (size < offset) offset = 0
    if (size === offset) return
    const fd = openSync(path, 'r')
    const buffer = Buffer.alloc(size - offset)
    readSync(fd, buffer, 0, buffer.length, offset)
    closeSync(fd)
    offset = size
    const lines = (rest + buffer.toString('utf8')).split(/\r?\n/)
    rest = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim() || line.includes('"level"')) continue
      const match = LOG_LINE.exec(line)
      write({ src: 'log', service: match?.[1] ?? '', line: match ? match[2] : line })
    }
  }, 250)
  return async () => clearInterval(timer)
}

const dockerName = (name: string) => name.replace(/^hive-/, '').replace(/-\d+$/, '')
export const recordDocker = (write: Journal): Stop => {
  let stopped = false
  const loop = async () => {
    while (!stopped) {
      const out = await new Promise<string>((done) => execFile('docker', ['stats', '--no-stream', '--format', '{{json .}}'], (error, stdout) => done(error ? '' : stdout)))
      const containers: Record<string, { cores: number; mb: number }> = {}
      for (const line of out.split(/\r?\n/).filter(Boolean)) {
        try {
          const entry = JSON.parse(line) as { Name: string; CPUPerc: string; MemUsage: string }
          const [used] = entry.MemUsage.split(' / ')
          const mb = /GiB/.test(used ?? '') ? parseFloat(used!) * 1024 : /KiB/.test(used ?? '') ? parseFloat(used!) / 1024 : parseFloat(used ?? '0')
          containers[dockerName(entry.Name)] = { cores: Number((parseFloat(entry.CPUPerc) / 100).toFixed(3)), mb: Math.round(mb) }
        } catch {
          // a line that is not JSON: skip it
        }
      }
      if (Object.keys(containers).length) write({ src: 'docker', containers })
    }
  }
  const running = loop()
  return async () => {
    stopped = true
    await running
  }
}

/** What took the processor over 3 s, every process of the machine: the background a run shares the machine with. */
export const topProcesses = async (heapRoles: Record<string, string>, limit = 10) => {
  // the machine first, alone: PowerShell's own start would count in it
  const busy = machineTimes()
  await new Promise((done) => setTimeout(done, 3_000))
  const after = machineTimes()
  const procs = await listNode()
  const out = await powershell(
    "$a=@{}; Get-Process | ForEach-Object { try { $a[$_.Id]=$_.TotalProcessorTime.TotalMilliseconds } catch {} }; Start-Sleep -Seconds 3; Get-Process | ForEach-Object { try { $d=$_.TotalProcessorTime.TotalMilliseconds - $a[$_.Id]; if ($d -gt 0) { '{0}\t{1}\t{2}' -f $_.ProcessName, $_.Id, [math]::Round($d/3000,3) } } catch {} }",
  )
  const processes = out
    .split(/\r?\n/)
    .map((line) => line.split('\t'))
    .filter((parts) => parts.length === 3)
    .map(([name, pid, cores]) => {
      const proc = procs.get(Number(pid))
      return { name: proc ? `node (${roleOf(proc, procs, process.pid, heapRoles)})` : name!, pid: Number(pid), cores: Number(String(cores).replace(',', '.')) }
    })
    .sort((a, b) => b.cores - a.cores)
  return { machine: Number(((after.busy - busy.busy) / Math.max(1, after.all - busy.all)).toFixed(3)), top: processes.slice(0, limit) }
}
