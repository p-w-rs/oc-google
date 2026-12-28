# oc-google

Google Drive, Docs, Sheets and Slides for OpenCode agents: find, read, export, upload and organize Drive files, and
edit Google Docs, Sheets and Slides natively, as the signed-in user, through your **own** Google OAuth client.
Agents can also back up local folders to Drive and restore them, as ordinary files or encrypted. Changing who has
access (sharing, ownership) and permanent deletes ask first by default, and the built-in `google` skill teaches agents
the Drive query syntax, `fields` masks, exports, and how to edit Docs safely. macOS and Linux; the current OpenCode
(2.6.7) and Pixi.

## Setup: your own OAuth client (once, about 3 minutes)

Google does not offer a shared client for this, so you create one for yourself in **Personal mode**: no app
verification, no 7-day token expiry, no "unverified app" screen — and only your Google account can use it
(any other account gets `client_user_mismatch`).

1. Open <https://console.cloud.google.com/auth/overview/personal>, signed in as the Google account you want to use.
   Select or create the Personal-mode project, choose application type **Desktop app**, accept the terms and click
   **Continue**.
2. Copy the **Client ID** (`….apps.googleusercontent.com`) and the **Client secret** (`GOCSPX-…`). The secret is
   shown only once (or download the JSON). If you lose it, add a new secret to the client under
   Google Auth Platform → Clients.
3. Enable the five APIs for the same project (open each, click **Enable**):
   [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com),
   [Google Docs API](https://console.cloud.google.com/apis/library/docs.googleapis.com),
   [Google Sheets API](https://console.cloud.google.com/apis/library/sheets.googleapis.com),
   [Google Slides API](https://console.cloud.google.com/apis/library/slides.googleapis.com),
   [Google Drive Activity API](https://console.cloud.google.com/apis/library/driveactivity.googleapis.com).
   (A missing one shows up later as "… API has not been used in project … or it is disabled"; the plugin names the
   API and links to it.)
4. In OpenCode, either
   - open **Settings › Accounts › Google** (or `/google` in a session), click **Add account**, paste the Client ID
     and the Client secret, and sign in in the browser; or
   - ask your agent ("connect my Google Drive"): it calls `google_account_upsert` with the Client ID and your email,
     then `google_request_secret` — you enter the secret in the Google view (or in a terminal:
     `pixi run secret-set personal`), never in the chat — then `google_signin` and gives you the link; or
   - in a terminal in this folder: `pixi run secret-set personal` after
     `pixi run signin personal --client-id <id>.apps.googleusercontent.com --email you@gmail.com` tells you to.

Sign-in uses the browser on the OpenCode computer (a loopback redirect to `http://127.0.0.1:<port>`, PKCE). Google's
device-code flow does not allow Drive scopes, so there is no code-on-another-device option. The client secret, access
and refresh tokens are stored encrypted in `~/.local/share/oc-google` and are never shown to agents (tool output is
also scanned and masked).

Google Workspace accounts work too if your administrator allows them to use their own OAuth clients
(otherwise `admin_policy_enforced`).

| Preset | Scopes |
|---|---|
| `full` (default) | openid, email, drive, documents, spreadsheets, presentations, drive.activity.readonly |
| `read` | openid, email, drive.readonly, documents.readonly, spreadsheets.readonly, presentations.readonly, drive.activity.readonly |
| `custom` | your list (e.g. `drive.file`) |

## What agents get

| Tool | |
|---|---|
| `google_list` | Accounts, who is signed in, storage used, granted scopes, what the agent may do |
| `google_api` | Any Drive v3, Docs v1, Sheets v4, Slides v1 or Drive Activity v2 request (`api` + path, `query`, JSON `body`) |
| `google_download` | Files to disk; Google Docs/Sheets/Slides/Drawings exported (docx, xlsx, pptx, pdf, md, csv, …) |
| `google_upload` | Files to Drive (any size), new or replacing a file's content; optional conversion to Google formats |
| `google_backup` / `google_backup_list` | Back up a local folder to Drive and check it; what is backed up and when |
| `google_restore` | Preview, then bring back a folder or a single file as it was at any backup |
| `google_backup_prune` | Preview, then remove old states |
| `google_account_upsert` / `_remove`, `google_request_secret`, `google_signin`, `google_refresh` | Setup |

**rclone** works without its own login: any `rclone` command in the agent's shell that names the `gdrive:` remote
(`rclone lsd gdrive:`, `rclone copy ./out gdrive:backup`, also through `pixi exec --spec rclone rclone …`) gets the
signed-in account as environment variables for that one command (your OAuth client and token; nothing is written to
disk, secrets are masked in the output). The same permissions apply: reads and uploads run; `rclone delete`, `purge`,
`cleanup` and `--drive-use-trash=false` count as delete and `rclone link` as share, so they ask. Several accounts:
`OC_GOOGLE_ACCOUNT=<id> rclone …`, which also works in front of a script that calls rclone itself. restic
repositories on Drive (`restic -r rclone:gdrive:…`) work the same way. If your own `rclone.conf` defines a `[gdrive]`
remote, it is used as it is.

The plugin brings its own rclone and restic, conda-forge packages installed with Pixi into
`~/.local/share/oc-google/tools` (once per version, never system-wide). Commands that use `gdrive:` run with them;
other rclone and restic commands use yours if you have them.

## Backups

Ask your agent ("back up my notes folder to Drive", "get last week's version of plan.md back"). Everything is in
`Backups/<computer>/<name>` in your Drive, in one of two styles:

| | `mirror` | `encrypted` |
|---|---|---|
| In Drive | your files as they are, in `current`; replaced and deleted ones by date in `versions` | restic snapshots |
| Who can read it | anyone with access to those Drive files | only who has the backup key |
| Good for | documents, photos, media | private data, source code, many small files |
| Without this plugin | open or download them in Drive | [restic](https://restic.net) with the backup key |

Every backup is checked after the upload, and one with unreadable or changing files is reported as incomplete.
`node_modules`, `.pixi`, `.venv`, `__pycache__` and `.DS_Store` are skipped. Restores go into a new folder and are
checked before they appear; restoring over existing files asks first and keeps the replaced ones next to the target.
Pruning asks too, and what it removes stays in the Drive trash for 30 days. Nothing runs on a schedule by itself.

**Save your backup key.** The first encrypted backup makes one key for the account and stores it encrypted on this
computer. Agents never see it. Copy it into your password manager with **Settings › Accounts › Google › Copy backup
key** (or `/google`): if this computer is lost, that copy is the only way to open the encrypted backups. On another
computer, choose **Enter backup key**; it is checked against the backups in your Drive first. Removing the account
keeps the key on this computer, and exports include it.

## Google's terms for AI agents

From 1 February 2027, Google's [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools) requires tools
driven by an AI agent to reach Workspace data through Google's own MCP servers or its `gwscli` command. This plugin
calls the Google APIs directly, and so do rclone and restic, so agent use of it does not follow that rule unless an
exception applies to you (Google describes one for internal projects of Workspace organizations). Google may limit or
block such access. Read the terms and decide for yourself whether to use the plugin with your account.

## Permissions

Per account: **read**, **write** (create, edit, move, copy, upload, trash), **share** (anything that changes who has
access), **delete** (permanent deletion, emptying the trash, pruning backups), **overwrite** (restoring over local
files), plus edit/remove account. Each request is classified by method and path. Defaults: read and write run; share,
delete, overwrite and removing an account ask. Editable in the Google tab of **Settings › Accounts** in the Desktop
app, or with `/google` in the terminal; **Allow always** on a prompt writes allow.

## In the terminal

The OpenCode TUI has the same view: type `/google` (or pick it in the command palette,
Ctrl-P). It shows your accounts, your OAuth client's ID and secret, browser sign-in, links for setting up the client, permissions, what agents are waiting for, and export and import. Secrets are typed into a masked field and go straight to the plugin,
as in the desktop app; the agent only learns that they are set.

## Install

Requires the current [OpenCode](https://opencode.ai) (2.6.7; CLI or Desktop) and [Pixi](https://pixi.sh); macOS or Linux.

```sh
pixi exec git clone https://github.com/p-w-rs/oc-google.git && cd oc-google   # git from conda-forge
pixi run --locked install          # runs the tests, then installs a verified snapshot into your OpenCode config
```

OpenCode picks up the change by itself (or use `/reload`). Then follow **Setup** above.

```sh
pixi run --locked install-status   # what is installed, and whether its files are intact
pixi run --locked rollback         # back to the previous snapshot
pixi run --locked uninstall        # removes only this plugin's entry; your data stays
```

Updating: `pixi exec git pull && pixi run --locked install`. Accounts, secrets, sign-ins and permissions live in
`~/.local/share/oc-google` and survive updates; move them between computers with **Export** / **Import** in the view
(an encrypted file). Removing an account revokes the plugin's access at Google.

## Development

```sh
pixi run --locked test            # fake Google OAuth + APIs; backups with the real rclone and restic to a local folder
pixi run --locked smoke-host      # real OpenCode CLI (pinned in the script), scripted model, fake Google
```
