# The console

The console is the hive's web UI (`apps/dashboard`). It answers one question per screen: is the hive healthy, which group is under strain, what happened, which plans need you, how each project is doing, whether you can restore.

```bash
npm run console            # demo scenario in the browser, no Docker
npm run console -- --live  # the live hive from NATS (needs `npm run hive -- dev`)
npm run console -- --port 5188
```

The console opens on http://localhost:5173. The interface is currently in **Russian**. This page explains every screen in English, with the Russian label in brackets.

**Live and demo data.** Some things the hive does not have yet, and the console shows them on demo data with a **демо** ("demo") badge: updates, the access log, the apiary, project costs and rollouts, and the queen's chat answers (rule-based, no language model). Everything else is live in a live hive:

- cells, groups, the journal, plans and storage changes;
- the threat level and breakers;
- apps and keys from `hive.config.yaml`;
- the entrance census;
- backups;
- the queen's election, heartbeat, homeostasis ladder and capacity plans;
- the quorum's votes and the orchestrator applying plans.

![Video tour of the console](media/console-tour.gif)

[Full-quality video (MP4)](media/console-tour.mp4)

## Layout

- **Left:** navigation in three sections: Hive (Улей), Projects (Проекты), System (Система).
- **Top:** the status line. It shows the demo/live badge, open alerts, decisions waiting for you, the stream connection ("В эфире", on air) and search.
- **Centre:** the sphere or a page. On a phone, three tabs at the bottom replace the navigation.

| Shortcut | Action |
|---|---|
| `Ctrl K` or `/` | command palette: every screen and action |
| `?` | keyboard cheat sheet |
| `g o` | Overview |
| `g g` | Groups |
| `g j` | Journal |
| `g a` | Plans |
| `g p` | Projects |
| `g q` | Sandbox |
| `g m` | Mechanisms |
| `g b` | Backups |
| `g u` | Updates |
| `g s` | Security |
| `g ,` | Settings |
| `g h` | Apiary |

Every screen has its own URL (`#/overview`, `#/plans`, `#/projects/letok`, …), so you can bookmark it or send a link.

## Hive

### Overview (Обзор)

Is the hive healthy, and what needs attention?

![Overview](media/overview.jpg)

- **Left column:** working cells out of the total, requests per second, the queen, the season, the threat level, homeostasis, breakers, errors, the last backup and the available update.
- **Right column:** "Needs attention" (Требует внимания) and "What changed" (Что изменилось) over 1, 6 or 24 hours. "What changed" lists deviations from each group's own norm together with hive events.
- **Sphere:** each hexagon is a cell instance. The legend at the bottom gives the states: working (работает), waiting for work (ждёт работы), tremor (тремор), error (ошибка), quarantine (карантин) and sleep (спит). Drag to rotate, scroll to zoom, click a cell to open it.

### Groups (Группы)

Which group is under strain, and why? Pick a group on the left or its label under the sphere.

![Groups](media/groups.jpg)

The group panel shows working cells, requests per second, average load, a state bar and the cells sorted problems first. It also shows the group's response-threshold spread (mechanism 1), its versions and the apps it serves.

![Group detail](media/group-orders.jpg)

Clicking a cell opens it with five tabs:

| Tab | Shows |
|---|---|
| Terminal (Терминал) | the cell's output |
| Data (Данные) | its data |
| Manifest (Манифест) | the manifest fields the stream reports |
| History (История) | past states |
| Links (Связи) | the cells it talks to |

### Journal (Журнал)

What happened, and when? Events are grouped into chains, for example a plan proposed → voted → applied → verified. You can filter by failures and healing, hive reactions, or queen and plans. A second tab shows storage changes.

![Journal](media/journal.jpg)

### Plans (Планы)

What waits for a decision, and what was decided? Classes A and B are applied by the hive itself after the quorum's checks. Class C waits for a human here. A decision is published on the bus together with the address it came from.

![Plans](media/plans.jpg)

## Projects

### Projects and project (Проекты)

Which project needs attention? Apps come from `hive.config.yaml` and are re-read every 5 seconds. An app with cells but no entry is marked "on the sphere, but not in hive.config.yaml". An entry without cells is marked "declared, no cells yet".

![Projects](media/projects.jpg)

A project page has five tabs: Overview, Connections, Data, Evolution and Budget. It shows the project's quotas and promises (requests per second per user and per app, storage, p95, error rate and capabilities), its share of the hive, and its homeostasis step.

![Project](media/project.jpg)

### Query sandbox (Песочница)

Build a query with the mouse: pick a table, add filters, choose who the query runs as. You get the answer, and the same query in JavaScript (the client SDK), C# and curl. Personal data in the answer is hidden.

![Sandbox](media/sandbox.jpg)

## System

### Mechanisms (Механизмы)

How does the hive regulate itself? The twelve mechanisms are drawn on the sphere:

1. Response threshold
2. Dance floor
3. Tremor dance
4. Stop signal (breakers)
5. Quorum
6. Thermoregulation (homeostasis)
7. Winter cluster
8. Guard and alarm
9. Hygiene
10. The queen
11. Stigmergy
12. Swarming

Each mechanism shows its bee analogy, what it means in the backend, how it looks on the sphere and its current state.

![Mechanisms](media/mechanisms.jpg)

### Backups (Бэкапы)

Can you restore, and to what moment? The page shows the last backup, the last restore drill and storage. **Time machine** (Машина времени) restores a copy of the whole hive, one project or one table, at any moment, next to the live data. Replacing live data is only done from the hive's machine (`npm run hive -- backup restore`). See [operations.md](operations.md#backups).

![Backups](media/backups.jpg)

### Security (Безопасность)

Keys, access, the threat level and kill switches. Live data:

- the threat level;
- external dependencies with their breakers and fallbacks;
- app keys from `hive.config.yaml`. To rotate a key without downtime, add the new key to `publishableKeys`, ship the frontends with it, then delete the old one.

The access log, guard triggers and kill switches are demo data for now. Kill switches have a cover and need to be held, so nobody flips one by accident.

![Security](media/security.jpg)

### Updates, Settings, Apiary

- **Updates** (Обновления): demo data for now.
- **Settings** (Настройки): people, notifications, sound and appearance. "2D instead of the sphere" draws the cells as hexagons by group, without WebGL, for weaker machines.
- **Apiary** (Пасека): all your hives on one screen. Demo data for now.

## First run and connecting an app

A new hive opens with a setup path:

1. Create the administrator.
2. Set up the hive: its name, backups, and a recovery key you can print.
3. Watch the hive being born.
4. Land on an empty hive.
5. Connect the first app.

The **connect wizard** (Подключение) has five steps: what you are connecting (web, mobile, Telegram, Unity or server), reading the frontend, the plan, the config entry and code, and the connection. It reads the real output of `npm run hive -- scan --json`. The last step marks only facts: the entry appeared in the file, the key and origin match, the entrance knows the app, the frontend made its first handshake.

![Connect wizard](media/connect.jpg)

## Command palette

`Ctrl K` opens the palette. Type part of a screen or action name; the names are Russian, for example `бэк` for backups or `план` for plans.

![Command palette](media/palette.jpg)

The console can be installed as an app: a manifest and an icon are in `apps/dashboard/public`.
