import { spawn, type ChildProcess } from 'node:child_process'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { WebSocket } from 'ws'

/**
 * Attack stress test of hive.stream. It only ever talks to 127.0.0.1: it is a check of our own
 * server, not a tool to aim at anyone else's.
 *
 *   npm run stress                 starts its own server on port 8798 and attacks it
 *   npm run stress -- --port 8787  attacks the server that is already running, so a dashboard
 *                                  connected to it shows how the hive reacts
 *
 * Each attack has a pass condition. The run ends with a table and exits with 1 if anything failed.
 */

const HOST = '127.0.0.1'
const PATH = '/hive.stream'
const OWN_PORT = 8798
/** The dashboard's origin: the server under test allows it and nothing else. */
const ORIGIN = 'http://localhost:5188'

const argPort = (() => {
  const index = process.argv.indexOf('--port')
  return index >= 0 ? Number(process.argv[index + 1]) : null
})()

type Verdict = { attack: string; result: string; pass: boolean }
const verdicts: Verdict[] = []
const say = (line: string) => console.log(`  ${line}`)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let port = argPort ?? OWN_PORT
let server: ChildProcess | null = null
const serverLog: string[] = []

const startServer = () =>
  new Promise<void>((resolve, reject) => {
    server = spawn(process.execPath, [join(import.meta.dirname, 'main.ts')], {
      // Every attacker here shares 127.0.0.1, so the share of one address is raised to let the flood
      // meet the hive's total capacity; the per-address limit has its own unit test.
      env: {
        ...process.env,
        HIVE_PORT: String(OWN_PORT),
        HIVE_HOST: HOST,
        HIVE_ALLOWED_ORIGINS: ORIGIN,
        HIVE_CONTROL: 'on',
        HIVE_MAX_PER_IP: '1000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => reject(new Error('server did not start in 10 s')), 10_000)
    server.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      serverLog.push(...chunk.split('\n').filter(Boolean))
      if (chunk.includes('hive.stream on')) {
        clearTimeout(timer)
        resolve()
      }
    })
    server.stderr?.setEncoding('utf8').on('data', (chunk: string) => serverLog.push(`stderr: ${chunk}`))
    server.on('exit', (code) => serverLog.push(`server exited with ${code}`))
  })

const url = () => `ws://${HOST}:${port}${PATH}`

type Health = { ms: number; clients?: number; memoryMb?: number; loopLagMs?: number; threat?: number; suspicious?: Record<string, number> }

const health = async (): Promise<Health | null> => {
  const started = performance.now()
  try {
    const response = await fetch(`http://${HOST}:${port}/health`, { signal: AbortSignal.timeout(5000) })
    const body = (await response.json()) as Omit<Health, 'ms'>
    return { ms: Math.round(performance.now() - started), ...body }
  } catch {
    return null
  }
}

type Opened = { socket?: WebSocket; status?: number; error?: string; snapshotMs?: number }

/** Opens a connection and waits for the snapshot, a refusal or an error. */
const open = (origin = ORIGIN, timeoutMs = 8000) =>
  new Promise<Opened>((resolve) => {
    const started = performance.now()
    const socket = new WebSocket(url(), { headers: { origin } })
    const timer = setTimeout(() => resolve({ socket, error: 'timeout' }), timeoutMs)
    socket.once('message', () => {
      clearTimeout(timer)
      resolve({ socket, snapshotMs: Math.round(performance.now() - started) })
    })
    socket.once('unexpected-response', (_, response) => {
      clearTimeout(timer)
      resolve({ status: response.statusCode })
      socket.terminate()
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      resolve({ error: error.message })
    })
  })

/** An ordinary dashboard connecting in the middle of an attack: how long until it sees the hive? */
const probe = async () => {
  const result = await open()
  result.socket?.terminate()
  return result.snapshotMs ?? null
}

/** The same, but a clear refusal also counts as an answer: a full hive says so instead of hanging. */
const probeAnswer = async () => {
  const started = performance.now()
  const result = await open()
  result.socket?.terminate()
  const ms = Math.round(performance.now() - started)
  return result.snapshotMs !== undefined ? { ms, text: `увидел улей за ${ms} мс` } : result.status ? { ms, text: `получил HTTP ${result.status} за ${ms} мс` } : null
}

const closed = (socket: WebSocket) =>
  new Promise<number>((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) resolve(1006)
    socket.once('close', (code) => resolve(code))
  })

const record = (attack: string, pass: boolean, result: string) => {
  verdicts.push({ attack, result, pass })
  say(`${pass ? 'держит  ' : 'СЛАБОСТЬ'}  ${result}`)
}

const describeHealth = (h: Health | null) =>
  h
    ? `health ${h.ms} мс` +
      (h.memoryMb !== undefined ? `, память ${h.memoryMb} МБ` : '') +
      (h.loopLagMs !== undefined ? `, задержка цикла ${h.loopLagMs} мс` : '') +
      (h.threat !== undefined ? `, угроза ${h.threat}` : '')
    : 'health не ответил'

// ---------------------------------------------------------------------------------------------

/** 1. Many connections at once, each pulling a full snapshot and the live stream. */
const connectionFlood = async () => {
  const attack = 'Наплыв подключений'
  console.log(`\n${attack}: 1000 подключений пачками по 100`)
  const sockets: WebSocket[] = []
  const refused: Record<string, number> = {}
  for (let batch = 0; batch < 10; batch += 1) {
    const results = await Promise.all(Array.from({ length: 100 }, () => open(ORIGIN, 15_000)))
    results.forEach((result) => {
      if (result.socket && result.snapshotMs !== undefined) sockets.push(result.socket)
      else {
        const key = result.status ? `HTTP ${result.status}` : (result.error ?? 'нет ответа')
        refused[key] = (refused[key] ?? 0) + 1
        result.socket?.terminate()
      }
    })
  }
  await sleep(3000)
  const during = await health()
  const answer = await probeAnswer()
  say(`принято ${sockets.length}, отказано ${JSON.stringify(refused)}`)
  say(`${describeHealth(during)}; новый дашборд ${answer?.text ?? 'не дождался ответа'}`)
  sockets.forEach((socket) => socket.terminate())
  const responsive = !!during && during.ms < 500 && !!answer && answer.ms < 2000
  const limited = sockets.length < 1000
  record(
    attack,
    limited,
    limited ? `предел подключений есть: принято ${sockets.length}, остальным отказ` : 'предела нет: принято все 1000, каждое тянет полный поток',
  )
  record(`${attack}: отзывчивость`, responsive, responsive ? 'под наплывом сервер отвечает быстро' : 'сервер отвечает медленно под наплывом')
  await sleep(2000)
}

/** 2. Connect and drop at once, over and over: nothing should stay behind. */
const churn = async () => {
  const attack = 'Рваные подключения'
  console.log(`\n${attack}: 1000 раз подключиться и сразу оборвать`)
  const before = await health()
  for (let batch = 0; batch < 20; batch += 1) {
    await Promise.all(
      Array.from(
        { length: 50 },
        () =>
          new Promise<void>((resolve) => {
            const socket = new WebSocket(url(), { headers: { origin: ORIGIN } })
            socket.on('open', () => socket.terminate())
            socket.on('close', () => resolve())
            socket.on('error', () => resolve())
          }),
      ),
    )
  }
  await sleep(1500)
  const after = await health()
  say(`подключений до ${before?.clients ?? '?'}, после ${after?.clients ?? '?'}; ${describeHealth(after)}`)
  record(attack, !!after && (after.clients ?? 0) <= (before?.clients ?? 0), 'оборванные подключения не остаются висеть')
}

/** 3. One frame far above the 4 KB limit. */
const oversizedFrame = async () => {
  const attack = 'Огромный кадр'
  console.log(`\n${attack}: 1 МБ в одном сообщении`)
  const { socket } = await open()
  if (!socket) return record(attack, false, 'не удалось подключиться')
  const code = closed(socket)
  socket.send('x'.repeat(1024 * 1024))
  const result = await Promise.race([code, sleep(5000).then(() => null)])
  socket.terminate()
  record(attack, result === 1009, result === 1009 ? 'сервер закрыл соединение с кодом 1009' : `соединение осталось (код ${result})`)
}

/** 4. A stream of junk: broken JSON, binary, deep nesting, prototype tricks, at full speed. */
const garbage = async () => {
  const attack = 'Мусор и шквал сообщений'
  console.log(`\n${attack}: 5000 кривых сообщений подряд с одного подключения`)
  const { socket } = await open()
  if (!socket) return record(attack, false, 'не удалось подключиться')
  const junk = [
    '{"type":"jump","at":',
    Buffer.from([0xff, 0x00, 0x13]),
    '['.repeat(1500) + ']'.repeat(1500),
    '{"__proto__":{"polluted":true},"type":"jump","at":1}',
    '{"type":"jump","at":1e999}',
    '{"type":"jump","at":"86"}',
    'null',
  ]
  const code = closed(socket)
  let sent = 0
  for (; sent < 5000 && socket.readyState === WebSocket.OPEN; sent += 1) {
    socket.send(junk[sent % junk.length])
    if (sent % 500 === 0) await sleep(0)
  }
  const result = await Promise.race([code, sleep(3000).then(() => null)])
  const after = await health()
  socket.terminate()
  say(`отправлено ${sent}, ${result === null ? 'соединение живо' : `закрыто с кодом ${result}`}; ${describeHealth(after)}`)
  const alive = !!after
  record(attack, alive && result !== null, result !== null ? 'шквал оборван ограничением частоты' : 'ограничения частоты нет: клиент шлёт сколько хочет')
  if (!alive) record(`${attack}: живучесть`, false, 'сервер перестал отвечать')
}

/** 5. Many clients hammering the scenario with jumps. */
const jumpStorm = async () => {
  const attack = 'Шквал переходов'
  console.log(`\n${attack}: 20 клиентов по 50 переходов`)
  if (argPort) return say('пропуск: счёт переходов виден только у своего сервера')
  const opened = await Promise.all(Array.from({ length: 20 }, () => open()))
  const sockets = opened.flatMap((result) => (result.socket ? [result.socket] : []))
  if (!sockets.length) return record(attack, false, 'ни один клиент не подключился')
  const start = serverLog.length
  const started = performance.now()
  for (let round = 0; round < 50; round += 1) {
    sockets.forEach((socket) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ type: 'jump', at: 86 })))
    await sleep(40)
  }
  await sleep(500)
  const seconds = (performance.now() - started) / 1000
  const jumps = serverLog.slice(start).filter((line) => line.includes('jump to')).length
  sockets.forEach((socket) => socket.terminate())
  say(`за ${seconds.toFixed(1)} с отправлено ${sockets.length * 50}, сервер выполнил ${jumps}`)
  const strict = (await health())?.threat ?? 0
  record(
    attack,
    jumps <= Math.ceil(seconds) + 1,
    jumps === 0 && strict >= 2 ? 'стража при угрозе 2+ отключила переходы' : `не чаще раза в секунду: выполнено ${jumps}`,
  )
}

/**
 * 6. Clients that stop reading: the server must not buffer for them forever. A paused client cannot
 * notice being closed, so this watches the server's own count of connections instead.
 */
const slowReaders = async () => {
  const attack = 'Медленные читатели'
  console.log(`
${attack}: 10 клиентов перестают читать`)
  const before = (await health())?.clients ?? 0
  const opened = await Promise.all(Array.from({ length: 10 }, () => open()))
  const sockets = opened.flatMap((result) => (result.socket ? [result.socket] : []))
  if (sockets.length < 10) {
    sockets.forEach((socket) => socket.terminate())
    return record(attack, false, `подключились только ${sockets.length} из 10`)
  }
  sockets.forEach((socket) => (socket as unknown as { _socket: Socket })._socket.pause())
  const started = performance.now()
  let left = sockets.length
  while (performance.now() - started < 30_000) {
    await sleep(1000)
    left = Math.max(0, ((await health())?.clients ?? before) - before)
    if (left === 0) break
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1)
  sockets.forEach((socket) => socket.terminate())
  record(attack, left === 0, left === 0 ? `сервер отключил всех за ${seconds} с` : `через 30 с у сервера висят ${left} из 10`)
}

/** 7. Connections from a site that is not the dashboard. */
const foreignOrigin = async () => {
  const attack = 'Чужой origin'
  console.log(`\n${attack}: 300 подключений с http://evil.example`)
  const results = await Promise.all(Array.from({ length: 300 }, () => open('http://evil.example')))
  const accepted = results.filter((result) => result.snapshotMs !== undefined)
  accepted.forEach((result) => result.socket?.terminate())
  const statuses = [...new Set(results.map((result) => result.status ?? result.error))].join(', ')
  const refusedByServer = results.every((result) => result.status === 401)
  record(
    attack,
    accepted.length === 0 && refusedByServer,
    accepted.length === 0 ? `все отклонены (${statuses})` : `принято ${accepted.length}: список разрешённых origin не задан`,
  )
}

/** 8. Slowloris: handshakes that never finish their headers. */
const slowHeaders = async () => {
  const attack = 'Медленные заголовки'
  console.log(`\n${attack}: 200 соединений шлют заголовки по байту в 2 с`)
  const sockets: Socket[] = []
  let closedCount = 0
  for (let i = 0; i < 200; i += 1) {
    const socket = connect(port, HOST)
    socket.on('error', () => {})
    socket.on('close', () => (closedCount += 1))
    socket.write(`GET ${PATH} HTTP/1.1\r\nHost: ${HOST}\r\nUpgrade: websocket\r\n`)
    sockets.push(socket)
  }
  const drip = setInterval(() => sockets.forEach((socket) => socket.writable && socket.write('X')), 2000)
  const started = performance.now()
  while (closedCount < sockets.length && performance.now() - started < 25_000) await sleep(500)
  clearInterval(drip)
  const seconds = ((performance.now() - started) / 1000).toFixed(1)
  sockets.forEach((socket) => socket.destroy())
  record(
    attack,
    closedCount === sockets.length,
    closedCount === sockets.length ? `все оборваны сервером за ${seconds} с` : `через 25 с висят ${sockets.length - closedCount} из 200`,
  )
}

// ---------------------------------------------------------------------------------------------

const main = async () => {
  if (argPort !== null && (!Number.isInteger(argPort) || argPort <= 0)) throw new Error('--port needs a port number')
  console.log(argPort ? `Атакуем запущенный сервер ws://${HOST}:${port}` : `Поднимаем свой сервер на ${HOST}:${OWN_PORT}`)
  if (!argPort) await startServer()
  else port = argPort

  const baseline = await health()
  const baseProbe = await probe()
  console.log(`До атак: ${describeHealth(baseline)}, дашборд видит улей за ${baseProbe ?? '—'} мс`)
  if (!baseline) throw new Error(`server at ${HOST}:${port} does not answer /health`)

  for (const attack of [connectionFlood, churn, oversizedFrame, garbage, jumpStorm, slowReaders, foreignOrigin, slowHeaders]) {
    await attack()
    await sleep(1000)
    const after = await health()
    if (!after) {
      record(`Падение после атаки «${verdicts.at(-1)?.attack ?? attack.name}»`, false, 'сервер перестал отвечать, остальные атаки не имеют смысла')
      break
    }
    say(`после атаки: ${describeHealth(after)}`)
  }

  const final = await health()
  const finalProbe = await probe()
  console.log(`\nПосле атак: ${describeHealth(final)}, дашборд видит улей за ${finalProbe ?? '—'} мс`)
  record('Живучесть после всех атак', !!final && finalProbe !== null, final ? 'сервер жив и отдаёт улей' : 'сервер не отвечает')

  console.log('\nИтог')
  verdicts.forEach((verdict) => console.log(`  ${verdict.pass ? '✓' : '✗'} ${verdict.attack}: ${verdict.result}`))
  const failed = verdicts.filter((verdict) => !verdict.pass).length
  console.log(failed ? `\nСлабостей: ${failed}` : '\nВсе атаки выдержаны')
  const crashed = serverLog.find((line) => line.startsWith('server exited') || line.startsWith('stderr'))
  if (crashed) console.log(`\nЛог сервера: ${crashed}`)
  return failed
}

main()
  .then((failed) => {
    server?.kill()
    process.exit(failed ? 1 : 0)
  })
  .catch((error: Error) => {
    console.error(error.message)
    server?.kill()
    process.exit(2)
  })
