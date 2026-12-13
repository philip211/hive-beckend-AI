# Load testing

`npm run loadtest` drives the `orders` cell through the entrance, step by step. It records everything with the same clock: every request, the hive's events, processor time by process, Postgres, PgBouncer and NATS. Then it writes a report. Two runs with the same seed on the same data size can be compared line by line.

## Before you start

The run needs a live hive, the entrance (requests go through it) and the stream (the recorder reads the hive's events from it):

```bash
npm run hive -- dev --no-watch      # no file watching: a restart in the middle would spoil the run
npm run console -- --live           # second terminal: starts the entrance, the live stream and the console
```

Instead of the console you can start the two separately: `npm run entrance` and `npm run stream:live`.

On an Ubuntu server installed with [`scripts/install-server.sh`](../scripts/install-server.sh), both are already running as services.

Before it starts, the run waits up to 10 minutes for a calm hive: homeostasis step 0, no plan being voted, one instance per cell. That way two runs start from the same state. `--force` starts anyway and notes it in the report.

## Run

```bash
npm run loadtest
```

On a server, pass the service log too, so it goes into the run's journal:

```bash
cd /opt/hive && sudo -u hive -H npm run loadtest -- --hive-log /var/log/hive/hive.log
```

| Option | Default | Meaning |
|---|---|---|
| `--steps` | `50,100,200,400,700,1000` | requests per second, one step after another |
| `--step-s` | `120` | seconds per step |
| `--warmup-s` | `20` | warm-up before the first step |
| `--after-s` | `180` | recording continues this long after the load stops, to see the hive recover |
| `--workers` | `4` | generator threads |
| `--seed` | `42` | seed for the request mix and values |
| `--mix` | `75,15,10` | share of reads by id, reads by promo code and new orders |
| `--customers` | `200` | distinct customer keys (`x-hive-key`), spread evenly |
| `--attack N` | `0` | add an attacker that walks non-existent order ids at N/s |
| `--attack-step` | `1` | the step (0-based) at which the attack starts |
| `--attack-key` | `thief` | the attacker's key |
| `--hive-log` | none | a log file to merge into the journal |
| `--out` | `.runs/loadtest-<time>` | output folder |
| `--force` | off | do not wait for a calm hive |

The load stops at the first step that fails: errors above 5%, p95 above 2 s, or the generator itself falling behind. Each request is recorded with the time it was due, sent and done. So the latency a user would see is *done − due*, even when the generator is late.

## Output

| File | Contents |
|---|---|
| `requests.csv` | every request with due, sent and done times, route and status |
| `journal.jsonl` | hive events, CPU by process, `docker stats` for Postgres, PgBouncer and NATS, and log lines, on one clock |
| `run.json` | the setup of the run |
| `report.md` | the report: what users got per step, where the bottleneck was, how the hive reacted, pollen and the guard, the attack, and a timeline |

To rebuild the report from an existing run:

```bash
npm run loadtest:report -- <run folder>
```

The report text is currently in Russian.

## Comparing two machines

The size of the `orders` table changes the result, so fill both machines to the same row count before you compare:

```bash
npm run loadtest:fill -- --rows 424399
```

`loadtest:fill` adds rows shaped like the generator's own, in batches of 50 000, and runs `ANALYZE` at the end. It never deletes rows. The server installer takes the same option: `--fill-orders 424399`.

Then run with the same `--seed` and `--steps` on both machines. The process recorder reads `/proc` on Linux and uses PowerShell on Windows. It recognises the hive's services both under `npm run hive -- dev` and under systemd.

## Reading the numbers

- **The entrance is a single process by default.** On a multi-core server, set `HIVE_ENTRANCE_WORKERS` (or pass `--entrance-workers N` to the installer). The workers share one port and one signing key, and split the app's quota by demand.
- **The entrance logs its own stalls** (`slow:` over 10 ms, `stall:` over 50 ms, with CPU time). When there is a stall but little CPU time, the process was waiting for a processor rather than working.
- **On Windows, writes on loopback are slow** (about 200 µs per write), so Windows numbers are not a good guide for Linux servers.
