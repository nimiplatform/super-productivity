# Super Productivity

Super Productivity is an offline-first GTD task manager, daily timeboxer, Pomodoro focus timer, and time tracker adapted for Nimi.

## What You Can Do Right Away

Open the app immediately in **Guest Preview** with no sign-in wall. Click **+** (or press `Shift+A`) to add your first task, set a time estimate, organize projects and tags, start time tracking or Focus Mode (Pomodoro), and plan your schedule in Today, Planner, Schedule, or Boards.

## Nimi AI Coach (`coach` slot)

Click the **AI Coach** sparkle button in the top header to open three focused workflows powered by your configured Nimi `coach` text model:

- **Task Breakdown**: Pick any existing task (or enter a complex goal) to break it into concrete GTD subtasks with realistic time estimates, then add the selected subtasks directly into Super Productivity's task store.
- **Daily Timeboxing Planner**: Analyze your current Today list and backlog to suggest a realistic Top-3 priority list and timeboxed blocks for your available hours, with one-click actions to schedule recommended tasks into Today.
- **Evening Reflection**: Generate a grounded end-of-day review from today's tracked time, completed tasks, and remaining items, with one-click copy or note export.

AI requests run only when you trigger them. If Nimi is disconnected or the `coach` slot is unset, Nimi Center opens with guided setup.

## Data Storage & Nimi PC Sync

- **Guest Mode**: Tasks, projects, time logs, and preferences are stored locally in browser IndexedDB on this device.
- **Nimi PC Sync**: Click the **Nimi PC Sync** button in the top header to explicitly save your complete Super Productivity backup (`super-productivity/v1/backup.json`, automatically overflowing large backups over 200 KiB to Nimi managed assets) or restore a saved backup from your connected Nimi PC.
- **Account Isolation**: Guest IndexedDB data is kept isolated from Nimi PC backups. When connecting with non-empty guest tasks and an existing Nimi PC backup, the app prompts explicitly once before importing or replacing data. Signing out or revoking access aborts active AI calls and clears authenticated sync session caches.
- **Portable Backups**: Upstream JSON export and import under Settings remain fully supported.

## Limitations & Scope

- Runs as a client-side `managed-web` and Hosted Web app without local Electron OS hooks (global OS shortcuts, local shell scripts, or local filesystem auto-backup paths).
- Third-party issue trackers and external sync providers that require browser CORS or external OAuth remain optional and user-configured.

## Help & Source

- Upstream project: https://github.com/super-productivity/super-productivity
- Nimi adaptation issues and support: https://github.com/nimiplatform/super-productivity/issues
