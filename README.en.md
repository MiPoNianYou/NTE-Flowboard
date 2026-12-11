<p align="center">
  <img src="./src/assets/nanally-icon.png" width="108" alt="Nanally icon for NTE Flowboard" />
</p>

<h1 align="center">NTE Flowboard</h1>

<p align="center">
  <a href="https://github.com/zzstar101/awesome-nte"><img src="https://raw.githubusercontent.com/zzstar101/awesome-nte/main/assets/badge-listed.svg" alt="Listed in Awesome NTE" /></a>
</p>

<p align="center">
  <a href="README.md"><img src="https://img.shields.io/badge/README-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-6E738D?style=for-the-badge&amp;labelColor=363A4F" alt="Switch to Simplified Chinese README" /></a>
  <img src="https://img.shields.io/badge/README-English-F5A97F?style=for-the-badge&amp;labelColor=363A4F" alt="English (current README)" />
</p>

<p align="center">
  A local-first NTE checklist for daily, weekly, and monthly tasks
</p>

<p align="center">
  <a href="https://miponianyou.github.io/NTE-Flowboard/">Open the app</a>
  <span>&nbsp;·&nbsp;</span>
  <a href="#quick-start">Run locally</a>
  <span>&nbsp;·&nbsp;</span>
  <a href="#optional-cloud-sync">Cloud sync</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/React-19-91D7E3?style=for-the-badge&amp;labelColor=363A4F&amp;logo=react&amp;logoColor=CAD3F5" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-6-8AADF4?style=for-the-badge&amp;labelColor=363A4F&amp;logo=typescript&amp;logoColor=CAD3F5" alt="TypeScript 6" />
  <img src="https://img.shields.io/badge/Vite-8-C6A0F6?style=for-the-badge&amp;labelColor=363A4F&amp;logo=vite&amp;logoColor=CAD3F5" alt="Vite 8" />
  <a href="https://github.com/MiPoNianYou/NTE-Flowboard/blob/main/LICENSE"><img src="https://img.shields.io/github/license/MiPoNianYou/NTE-Flowboard?style=for-the-badge&amp;label=License&amp;labelColor=363A4F&amp;color=A6DA95&amp;logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciICAgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IiNDQUQzRjUiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIiA%2BPHBhdGggZD0iTTEyIDN2MTgiLz48cGF0aCBkPSJtMTkgOCAzIDhhNSA1IDAgMCAxLTYgMHpWNyIvPjxwYXRoIGQ9Ik0zIDdoMWExNyAxNyAwIDAgMCA4LTIgMTcgMTcgMCAwIDAgOCAyaDEiLz48cGF0aCBkPSJtNSA4IDMgOGE1IDUgMCAwIDEtNiAwelY3Ii8%2BPHBhdGggZD0iTTcgMjFoMTAiLz48L3N2Zz4%3D&amp;logoColor=CAD3F5" alt="MIT License" /></a>
</p>

<p align="center">
  <img src="./src/assets/readme/hero.en.svg" width="100%" alt="NTE Flowboard showing daily tasks, progress, and daily, weekly, and monthly reset times" />
</p>

> Select a server, then work through your checklist. When the reset time arrives, the app starts the next cycle automatically.

## Checklists and progress

NTE Flowboard organizes recurring activities into daily, weekly, and monthly checklists. Each checklist supports custom tasks, tags, drag-and-drop ordering, and archiving. Completed tasks can be moved to the bottom automatically, and the progress ring shows how many tasks are complete in the current cycle.

| Cycle   | Default tracked activities                                                                                                                                                                                | Reset time                 |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Daily   | The Cafe by Origen earnings; a wish at Nacupeda's Pool; a fortune at The Witch's House; a wish at the Fortune Shades tree; character gifts and City Hangouts; Character Pixels; Anomaly Furniture rewards | Every day at 05:00         |
| Weekly  | Anomaly Pilgrimage, City Stamina, Realm of Greed, Special Delivery Commission, Ebisu's Auction House, and weekly Battle Pass tasks (project description; exact game label unverified)                     | Monday at 05:00            |
| Monthly | Lost Exchange, Hunter Exchange, and Otherworld Salvage Station                                                                                                                                            | 1st of each month at 05:00 |

English game names follow official NTE patch notes where available ([1.1](https://nte.perfectworld.com/en/article/news/gamebroad/20260602/262479.html), [1.3](https://nte.perfectworld.com/en/article/news/gamenews/20260817/263605.html), and [1.5](https://nte.perfectworld.com/en/article/news/gamenews/20261109/264948.html)).

Community checklists and guides provide other names and activity wording ([GameWith](https://gamewith.net/nte/74144), [NTE Daily](https://ntedaily.com/), [Mobalytics](https://mobalytics.gg/neverness-to-everness/guides/daily-weekly-checklist), [Game8](https://game8.co/games/Neverness-to-Everness/archives/599757), and [Prima Games](https://primagames.com/tips/best-way-to-earn-fons-in-neverness-to-everness)).

<p align="center">
  <img src="./src/assets/readme/cycle-flow.en.svg" width="100%" alt="Diagram of the current checklist, completion progress, automatic reset, and the next cycle" />
</p>

## Automatic resets on server time

- Choose Asia, America, or Europe. America and Europe adjust for daylight saving time.
- Daily checklists reset at 05:00, weekly checklists on Monday at 05:00, and monthly checklists on the 1st at 05:00.
- An already-open page can be viewed and edited offline, and multiple browser tabs stay aligned through local storage. The app does not currently cache the full navigation shell, so opening or refreshing the page while offline may fail. Cloud sync can only continue after connectivity returns.

## Data stays in your browser by default

Checklists and preferences are stored in the browser's `localStorage` by default. No account or network connection is required.

The app no longer migrates data from older releases. On startup, it removes known retired keys and recognizable retired data structures before reading the checklist. If both current and retired formats are present, the current format is kept. If only retired local data exists, the app deletes it and starts with defaults without creating a backup. If cleanup fails, the app still starts, shows a warning, and retries on the next launch.

The upgrade also removes retired Supabase settings and sync timestamps. To use cloud sync again, re-enter the Project URL and Publishable Key.

Manual import accepts only the current JSON format. Checklist records saved in Supabase by older releases remain in place, but the new release returns `INVALID_DATA` when it reads them.

## Optional cloud sync

To use the app across devices, enter your Supabase Project URL and Publishable Key in Settings:

```text
Local changes  →  IndexedDB pending queue  →  conditional-write RPC  →  Supabase
Supabase       →  pull_sync + conflict merge                     →  local state
```

Chromium browsers with Background Sync support make a best-effort attempt to finish pending uploads after the page closes. Other browsers resume sync when the page is reopened. If the cloud sync database is outdated, the Settings screen shows a one-time upgrade SQL script. After running it, select **Sync now**; the app rechecks background upload support and enables it automatically.

Project URL and Publishable Key are stored only in the current browser. When background upload is enabled, both values are also written to the browser's IndexedDB so the same-origin service worker can call Supabase. The Publishable Key is a public frontend credential; data access is governed by Supabase Row Level Security (RLS). Existing projects can still use an Anon Key.

> Warning: Enable and verify RLS in your Supabase project before enabling cloud sync. If RLS is misconfigured, anyone with the project's public credentials may be able to read or write synced data.

## Quick start

Open the app: <https://miponianyou.github.io/NTE-Flowboard/>

Node.js 22.22.2 is recommended for local development. Supported versions are 22.22.2 and later 22.x releases, 24.15.0 and later 24.x releases, and 26 or later. The project pins pnpm 12.18.0; install that version using the [official pnpm installation guide](https://pnpm.io/installation), then run:

```bash
git clone https://github.com/MiPoNianYou/NTE-Flowboard.git
cd NTE-Flowboard
pnpm install --frozen-lockfile
pnpm run dev
```

## Development and verification

| Command                              | Purpose                                              |
| ------------------------------------ | ---------------------------------------------------- |
| `pnpm run dev`                       | Start the development server                         |
| `pnpm run test`                      | Run Vitest tests                                     |
| `pnpm run test:watch`                | Run tests in watch mode                              |
| `pnpm run test:browser`              | Run Playwright end-to-end tests                      |
| `pnpm run test:integration:supabase` | Run real Supabase integration tests                  |
| `pnpm run lint`                      | Check `src/` and `tests/`                            |
| `pnpm run typecheck`                 | Run TypeScript checks                                |
| `pnpm run format:check`              | Check formatting                                     |
| `pnpm run build`                     | Run lint, type checks, and create a production build |

The default test run does not include tests against a real Supabase project. To verify RPC and Realtime, use a local or dedicated Supabase test environment. Set the environment variables in your terminal, explicitly enable writes, and run:

```powershell
$env:SUPABASE_TEST_URL='https://your-project.supabase.co'
$env:SUPABASE_TEST_PUBLISHABLE_KEY='sb_publishable_...'
$env:SUPABASE_TEST_ALLOW_WRITE='true'
pnpm run test:integration:supabase
```

The dedicated integration test command fails if any of these variables is missing.

> Warning: Do not run this test against a production project. It temporarily replaces the cloud record named `NTE Flowboard`.

After verifying RPC and Realtime, the test restores the original JSON and refreshes the record's `updated_at`.

<details>
<summary>Project structure</summary>

```text
src/
  app/              App-level composition components
  features/         Checklist, cloud synchronization, notifications, and settings slices
  shared/           Cross-feature UI, React state, platform adapters, data contracts, and time rules
  assets/           App icons and README illustrations
  system.css        Liquid Glass design tokens
tests/
  app/              App composition tests
  features/         Unit tests mirroring the capability slices
  shared/           Cross-feature contract and infrastructure tests
  integration/      Optional integration tests against real services
  e2e/              Playwright end-to-end tests
  public/           Static service worker tests
  supabase/         Edge Function and shared-runtime tests
public/              Published manifest, theme bootstrap, and service worker
supabase/             SQL migrations and Deno Edge Functions
config/               Vite, Vitest, Playwright, and Stryker configuration
```

</details>

## Tech stack

React 19 · TypeScript · Vite 8 · Tailwind CSS 4 · Motion · dnd-kit · Supabase · Vitest · Playwright

## Deployment

After you push to `main`, GitHub Actions checks formatting, runs tests, builds the app, and deploys it to GitHub Pages.
