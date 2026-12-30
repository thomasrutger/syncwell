# Syncwell

Free, fully open-source two-way vault sync for [Obsidian](https://obsidian.md), with pluggable storage backends. No paid tiers, no accounts, no servers of our own.

First backend: **Infomaniak kDrive**.

> **Status:** early development. Not ready for real vaults yet. Test on a copy of your vault only.

> Syncwell is an independent project and is not affiliated with Obsidian or Infomaniak.

## Why

- **Your storage, your files.** Syncwell syncs your vault directly with storage you already pay for or control.
- **Fully open source.** Every feature is Apache 2.0. There is no "pro" edition and nothing is held back.
- **Pluggable backends.** One sync engine, many storage services. Adding a backend means implementing a small, well-defined interface.
- **Safety first.** Sync bugs lose notes. Syncwell prefers keeping both versions over guessing, and never permanently deletes anything.

## Features

Planned for the first release:

- Two-way sync between a vault and a remote folder
- Works on desktop and mobile (Android, iOS)
- Sync on startup, on an interval, or manually
- Conflict handling that **keeps both versions** (`note.conflict-<device>-<date>.md`); nothing is silently overwritten
- Deletions go to the Obsidian trash locally and to the backend's trash remotely
- **Dry-run mode**: show what a sync would do without changing anything
- **Safety brake**: stop and ask when a sync would delete or overwrite an unusual number of files (by default more than 10 files, or more than 10% of synced files once at least 5 are affected), or when one side suddenly appears empty
- Configurable ignore rules (by default `.obsidian/workspace*.json` and Syncwell's own settings, which contain your credentials, are never synced)

## Backends

| Backend | Status | Notes |
|---|---|---|
| Infomaniak kDrive | 🚧 in progress | Uses the kDrive REST API with a personal API token. Works on plans without WebDAV access (e.g. my kSuite). |

Ideas for later: WebDAV, S3-compatible storage, local folder (for testing).

## Installation

Syncwell is not yet in the Obsidian community plugin list. Until then, install it with [BRAT](https://github.com/TfTHacker/obsidian42-brat):

1. Install and enable **BRAT** from Settings → Community plugins.
2. In BRAT, choose **Add beta plugin** and enter this repository's URL: `https://github.com/thomasrutger/syncwell`.
3. Enable **Syncwell** under Settings → Community plugins.

BRAT installs the files attached to the latest GitHub release and checks for new releases to update the plugin.

### Manual installation

Download `main.js`, `manifest.json` and `styles.css` from the latest release and copy them to:

```
<your vault>/.obsidian/plugins/syncwell/
```

Then restart Obsidian and enable Syncwell under Settings → Community plugins.

## Setup: Infomaniak kDrive

1. Find your **kDrive ID**: open kDrive in your browser; it is the number after `/drive/` in the URL.
2. Create an **API token** in the Infomaniak Manager (Profile → Developer → API tokens) with the **kDrive** scope. This is *not* an application password.
3. In Obsidian, open Settings → Syncwell, choose **kDrive**, and enter the kDrive ID, the API token and the remote folder to sync with (e.g. `/Private/notes`). Use **Test connection** to check them, or **Create folder** to also create a missing remote folder. The token is stored unencrypted in the vault's plugin folder (`data.json`), which Syncwell never syncs. Changing the kDrive ID or remote folder later makes the next sync a first sync: files that differ are kept as both versions and nothing is deleted.
4. Run a **dry run** first and check the planned changes before your first real sync.

Limitations:

- Files larger than 1 GB cannot be uploaded to kDrive yet (chunked uploads are not implemented). Uploads and downloads hold the whole file in memory, which can fail on mobile devices well below that limit.
- kDrive treats names that differ only in case as the same, so Syncwell never creates such a name next to an existing one; it renames the extra name to a conflict copy instead (see [How it works](#how-it-works)).
- When kDrive provides an ETag for the file, overwrites are guarded server-side (`If-Match`), so a remote edit made during a sync is not overwritten; otherwise they are only checked right before the upload. If the file is renamed, moved or deleted remotely during the upload, the write fails as a conflict and the next sync re-plans it. Renames and deletes are only checked right before they are sent; a remote edit in that short window is moved or deleted with the file. Remote deletes go to the kDrive trash and overwrites keep a version, so both can be recovered.

## How it works

Syncwell keeps a small local record of the state of every file after each successful sync. On the next sync it compares three things per file (the local file, the remote file, and the last synced state) to decide whether a file was created, changed or deleted, and on which side:

| Local | Remote | Action |
|---|---|---|
| changed | unchanged | upload |
| unchanged | changed | download |
| changed | changed | conflict: keep both |
| deleted | unchanged | delete remotely (to trash) |
| unchanged | deleted | delete locally (to trash) |
| deleted | changed | restore the remote version |
| changed | deleted | re-upload the local version |

When in doubt, Syncwell keeps data rather than deleting it.

Deletes always go to a trash, never permanently: locally to the system trash or the vault's `.trash` folder, following Obsidian's "Deleted files" setting (`.trash` also when that setting says to delete permanently), and remotely to the backend's trash (the kDrive trash). A file edited on one side and deleted on the other is restored, and a file that changes between listing and deleting is left alone until the next sync. A folder is only deleted when it is empty, so files added to it on the other side are kept. If either side cannot be listed completely, the sync stops before planning, so a missing listing never deletes anything.

On a conflict Syncwell keeps both versions. If both files turn out to have identical content, they are simply linked. Otherwise the remote version keeps the original name and the local version is saved on both sides as `note.conflict-<device>-<YYYY-MM-DD>.md`, using the device name from the settings (`-2`, `-3`, ... is added if that name is taken, ignoring case, and long names are shortened to fit 255 bytes). The conflict copy is written before the original is replaced; if a sync is interrupted, the next one reuses the copy it already wrote instead of adding another. A file that clashes with a folder of the same name, or a name that differs only in case from one on the other side (kDrive cannot hold both), is renamed the same way and then synced.

Progress is recorded file by file, so an interrupted sync simply continues next time; files that failed to sync are retried on the next sync, and only one sync runs at a time.

## Architecture

```
src/
  main.ts            Obsidian plugin entry point and commands
  settings.ts        Settings type, defaults and migration
  engine/            Backend-independent sync engine (state, diffing, conflicts, safety checks)
  ui/                Settings tab, modals and other Obsidian UI (e.g. the safety brake confirmation)
  backends/
    backend.ts       Backend interface
    kdrive/          Infomaniak kDrive backend
```

A backend implements a small interface (`list`, `stat`, `read`, `write`, `mkdir`, `rename`, `delete`, and optionally `changesSince` for faster syncs). The engine never talks to a storage service directly.

## Development

```bash
npm install
npm run dev     # build and watch
npm run build   # production build
npm test        # run tests
npm run lint    # lint and format check (Biome; `npm run format` fixes)
```

To try a development build, link or copy the build output into a **test vault's** `.obsidian/plugins/syncwell/` folder and point the plugin at a **test folder** on your storage.

### Releasing

Releases are created by the [release workflow](.github/workflows/release.yml) when a version tag is pushed. Following the Obsidian convention, the tag is the bare version (`0.1.0`, **not** `v0.1.0`); tags with a `v` prefix do not trigger a release. Tags with a suffix such as `0.2.0-beta.1` are published as pre-releases.

1. If the release needs a newer Obsidian version, update `minAppVersion` in `manifest.json` first.
2. On an up-to-date `main`, run `npm version patch` (or `minor`, `major`, or an explicit version). This updates `package.json`, `manifest.json` and `versions.json`, commits, and creates the tag without a `v` prefix (see `.npmrc`).
3. Push the commit and the tag: `git push origin main --follow-tags`.

The workflow fails if the tag does not equal the version in `manifest.json` and `package.json`, or if `versions.json` has no entry for it that matches `minAppVersion`. Otherwise it runs lint, tests and the build, and creates a GitHub release with `main.js`, `manifest.json` and `styles.css` attached, which BRAT uses to install and update the plugin. Re-running the workflow for an existing release replaces its attached files.

## Contributing

Contributions are welcome, especially new backends. Please open an issue first for larger changes. Every contribution is accepted under the Apache 2.0 license; there is no CLA.

## License

[Apache License 2.0](LICENSE)
