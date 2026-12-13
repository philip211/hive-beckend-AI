# Hive documentation

Start with **Getting started**. The rest can be read in any order.

## Use the hive

| Guide | What you learn |
|---|---|
| [Getting started](getting-started.md) | install, the demo console, the real backend, a first order through two cells |
| [The console](console.md) | every screen of the web UI, with screenshots and a video tour |
| [Connecting an app](connecting-apps.md) | registering an app, the Hello/Welcome handshake, the `@hive/client` SDK, quotas and error codes |
| [Writing a cell](writing-cells.md) | the `hive/v1` manifest, contracts, cell-kit, the outbox and the inbox, migrations, the example cells |
| [Configuration](configuration.md) | `hive.config.yaml` key by key, what is re-read live, generated infrastructure files, environment variables |

## Understand it

| Guide | What you learn |
|---|---|
| [Concepts](concepts.md) | the vocabulary: cells, the signal vector, plans and classes, the queen, the quorum, the orchestrator, storage evolution, backups, pollen |
| [Architecture](architecture.md) | components, a request and a plan step by step, NATS subjects and accounts, the Postgres layout, ports, ADRs |

## Run it

| Guide | What you learn |
|---|---|
| [Operations](operations.md) | the Ubuntu 24.04 installer, systemd units, logs, configuration changes, backups and restore, upgrades |
| [Security](security.md) | secrets, isolation, entrance and guard protections, log scrubbing, and a checklist before going public |
| [Load testing](load-testing.md) | reproducible load runs, the report, comparing two machines |

## Media

The screenshots and the video in [`media/`](media) were recorded from the built-in demo scenario (`npm run console`):

- [console-tour.mp4](media/console-tour.mp4): about one minute, with English captions;
- [console-tour.gif](media/console-tour.gif): the first 24 seconds, for the README.

To record them again, run the console and capture `http://localhost:5173/#/<screen>`. The screen ids are `overview`, `groups`, `journal`, `plans`, `projects`, `sandbox`, `mechanisms`, `backups` and `security`.

## Language

The documentation is in English. The console UI, some log lines and API messages, and the [ADRs](adr/README.md) are in Russian for now. Each guide gives the Russian label next to its English name where you will meet it.
