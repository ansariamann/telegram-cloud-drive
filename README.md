# Vault — Telegram Cloud Drive

Vault is a self-hosted file manager that uses a Telegram chat as its binary store and Supabase Postgres as its metadata store. A React single-page application provides the drive UI; a Spring Boot API enforces the passcode gate, coordinates uploads and downloads, and keeps Telegram and database records in sync.

> Vault is intended for personal or trusted-use deployments. Telegram Bot API and account limits still apply; this project does not turn Telegram into a general-purpose object-store SLA.

## Contents

- [What it does](#what-it-does)
- [Architecture](#architecture)
- [Technology](#technology)
- [Repository layout](#repository-layout)
- [Requirements](#requirements)
- [Configuration](#configuration)
- [Set up locally](#set-up-locally)
- [Run with Docker](#run-with-docker)
- [How files move through the system](#how-files-move-through-the-system)
- [Data model](#data-model)
- [API overview](#api-overview)
- [Security notes](#security-notes)
- [Development and verification](#development-and-verification)
- [Troubleshooting](#troubleshooting)

## What it does

- Locks the private drive behind one application passcode.
- Stores file metadata, folders, tags, file-part references, and sharing settings in Supabase Postgres.
- Uploads file bytes to a Telegram bot chat. The client splits larger uploads into parts; the backend records the Telegram file/message identifiers only after validated finalization.
- Browses, searches, filters, sorts, renames, moves, previews, streams, downloads, and deletes files.
- Organizes files into nested folders and exposes folder breadcrumbs.
- Creates public, revocable folder links with separate upload and download permissions plus optional expiry.
- Streams files from Telegram and packages selected files or folder contents into ZIP downloads.

## Architecture

```mermaid
flowchart TB
    user[Private drive user]
    visitor[Share-link visitor]

    subgraph browser[Browser]
        spa[React + Vite single-page app]
        shared[Public shared-folder route]
    end

    subgraph edge[Web delivery]
        vite[Vite dev server<br/>:5173]
        nginx[Nginx production container<br/>:80]
    end

    subgraph api[Spring Boot API :8080]
        auth[AuthController<br/>passcode + revocable 15-minute session]
        files[FileController<br/>files, streams, thumbnails, ZIPs]
        folders[FolderController<br/>folder CRUD + breadcrumbs]
        shares[ShareController<br/>shares, uploads, upload receipts]
        dbservices[Supabase REST services]
        tgservice[Telegram service / Bot API client]
    end

    subgraph data[External services]
        postgres[(Supabase Postgres<br/>files • folders • folder_shares)]
        telegram[Telegram Bot API + storage chat<br/>messages hold file parts and thumbnails]
    end

    user --> spa
    visitor --> shared
    spa -. development .-> vite
    vite -->|/api proxy| api
    spa -. production .-> nginx
    shared -. production .-> nginx
    nginx -->|/api reverse proxy| api

    spa -->|authenticated API calls| auth
    spa --> files
    spa --> folders
    spa --> shares
    shared -->|token-scoped API calls| shares
    files --> dbservices
    folders --> dbservices
    shares --> dbservices
    dbservices -->|service-role REST requests| postgres
    files --> tgservice
    shares --> tgservice
    tgservice -->|send, getFile, download, delete message| telegram
```

### Trust boundaries

- The browser never receives the Telegram bot token, Supabase service-role key, or session secret.
- Only the Spring Boot service talks to Supabase with `SUPABASE_SERVICE_ROLE_KEY` and to Telegram with `TELEGRAM_BOT_TOKEN`.
- Metadata lives in Postgres; the actual file bytes live in Telegram messages referenced by `parts` JSON.
- Public share routes are authorized by an active, non-expired share token and its permissions, not by a private-drive session.

## Technology

| Layer | Implementation |
| --- | --- |
| Frontend | React 19, Vite 8, React Router, TanStack Query, Tailwind CSS, Radix UI |
| API | Java 17, Spring Boot 3.3, Spring MVC, Jackson |
| Metadata | Supabase Postgres, accessed through its REST API with the service-role key |
| Binary storage | Telegram Bot API and a bot-administered chat/channel |
| Deployment | Docker multi-stage builds, Nginx reverse proxy |

## Repository layout

```text
.
├── frontend/                   # React single-page application
│   ├── src/components/         # File manager, previews, folder and share dialogs
│   ├── src/routes/             # Unlock, Settings, and public-share pages
│   ├── src/lib/                # API client, upload/chunk, formatting helpers
│   ├── nginx.conf              # SPA serving and /api production proxy
│   └── Dockerfile
├── backend/                    # Spring Boot application
│   ├── src/main/java/com/vault/
│   │   ├── controller/         # Auth, file, folder, share/upload endpoints
│   │   ├── service/            # Telegram, Supabase, session, receipt services
│   │   └── model/              # Database row representations
│   ├── src/test/               # Upload receipt tests
│   └── Dockerfile
├── supabase/migrations/        # Postgres schema, RLS, indexes, share tables
├── docker-compose.yml          # Backend + Nginx frontend services
├── .env.example                # Configuration template
└── package.json                # Convenient root development commands
```

## Requirements

- JDK 17+ (the backend Maven wrapper downloads Maven if needed)
- Node.js 20+ and npm for frontend development
- Docker Desktop and Docker Compose for the container deployment path
- A Telegram bot, added as an administrator to a private target chat/channel
- A Supabase project

## Configuration

Copy the template before starting:

```powershell
Copy-Item .env.example .env
```

Set the following variables in `.env`. Keep this file private; it is intentionally ignored by Git.

| Variable | Required | Purpose |
| --- | --- | --- |
| `SUPABASE_URL` | Yes | Supabase project URL used by the backend. |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Server-only key used for metadata CRUD. Never put it in browser code. |
| `TELEGRAM_BOT_TOKEN` | Yes | Bot token issued by BotFather. |
| `TELEGRAM_CHAT_ID` | Yes | Numeric ID of the storage chat/channel, usually beginning with `-100`. |
| `APP_PASSCODE` | Yes | Passcode required to unlock the private drive. |
| `SESSION_SECRET` | Yes | Random secret used to sign upload receipts. |
| `FILE_URL_SIGNING_SECRET` | No, currently unused by this backend | Reserved in the template for compatibility/future URL-signing work. |
| `SUPABASE_PROJECT_ID`, `SUPABASE_PUBLISHABLE_KEY`, `VITE_*` | No, currently unused by this frontend/backend path | Optional project metadata values retained in the template. Do not expose service-role credentials through `VITE_*`. |

Generate a suitable secret, for example:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Telegram preparation

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Create a private group or channel for storage.
3. Add the bot and grant enough administrator rights to post messages and delete messages.
4. Send a message in the target chat, call Telegram's `getUpdates` endpoint for the bot, and use the returned chat ID as `TELEGRAM_CHAT_ID`.

### Database preparation

Apply the SQL files in [`supabase/migrations`](supabase/migrations) to the target Supabase project in chronological order. They create:

- `files`, including metadata, tags, thumbnail ID, folder ID, and a JSONB array of Telegram part references;
- `folders`, with a self-referencing parent relation;
- `folder_shares`, with token, permissions, lifecycle, and expiry fields;
- indexes, timestamp triggers, Row Level Security, and deny-all direct-access policies.

The backend uses the service-role key, so it can operate despite the deny-all public policies. Do not replace that arrangement with client-side service-role access.

## Set up locally

Install frontend dependencies and start both processes in separate terminals:

```powershell
# Terminal 1 — from the repository root
npm run dev:backend

# Terminal 2 — from the repository root
npm install
npm run dev:frontend
```

Open <http://localhost:5173>. Vite proxies `/api` requests to `http://localhost:8080`.

The backend's dotenv configuration searches for `.env` in its working directory and then in the parent directory. Therefore, the root `.env` works when running `npm run dev:backend` or launching from `backend/`.

Quick health check:

```powershell
Invoke-RestMethod http://localhost:8080/api/status
```

Expected response:

```json
{ "status": "ok" }
```

## Run with Docker

With `.env` configured in the repository root:

```powershell
docker compose up --build
```

Open <http://localhost>. The frontend container serves the SPA through Nginx and proxies `/api/` to the backend container. The backend receives root `.env` values through Compose's `env_file` setting.

To stop the local containers:

```powershell
docker compose down
```

### HTTPS on amanvault.duckdns.org

On this EC2 deployment, the host Nginx service uses the existing Let's Encrypt certificate. Its site configuration is stored in `deploy/amanvault.nginx.conf` and installed at `/etc/nginx/conf.d/telegram-vault.conf`. Keep the DuckDNS hostname pointed at the instance and allow inbound TCP ports 80 and 443. With Docker Compose 2.24.4 or later, use the deployment override when updating production:

```sh
docker-compose -f docker-compose.yml -f docker-compose.https.yml up -d --build
```

The EC2 checkout also links `docker-compose.override.yml` to `docker-compose.https.yml` so ordinary Compose commands there pick up the production settings. The host Nginx redirects HTTP to HTTPS and forwards HTTPS requests to the frontend on `127.0.0.1:8300`. The backend is reachable only over the Docker network. The `nginx.service` and `certbot-renew.timer` systemd units should both be enabled on the host.

```sh
curl -I http://amanvault.duckdns.org/
curl --fail https://amanvault.duckdns.org/api/status
```

The first request should redirect to HTTPS. The second should return `{"status":"ok"}`.

## How files move through the system

### Private upload

1. The frontend checks for duplicate names/sizes in the selected folder with `POST /api/upload-check`.
2. It divides the file into upload parts and sends each part to `POST /api/upload-chunk` as multipart form data.
3. The backend uploads the bytes to the configured Telegram chat. Telegram returns a file ID, message ID, and, when available, thumbnail ID.
4. The backend returns a signed, 30-minute upload receipt per part. The receipt is scoped to the private upload flow.
5. The frontend sends the ordered receipts and final metadata to `POST /api/upload-finalize`.
6. The backend verifies every receipt, order, scope, and declared total size, then inserts the file row in Supabase.

Public share uploads use the equivalent `/api/shares/{token}/…` routes. Their receipts are scoped to that share token and the target folder must remain inside the shared folder tree.

### Download, preview, and streaming

Inline previews use a media allowlist, file signatures, and a sandboxed response. PDFs, SVGs, HTML, and unknown formats download as attachments. The upload limit is 19 MiB per chunk, with four simultaneous multipart requests per backend.

The backend looks up the file's metadata in Supabase, resolves its Telegram part IDs, then relays the bytes to the browser. Single-part files have a direct fast path. Multi-part files are streamed sequentially; range requests are resolved against the matching part. This supports normal file downloads and browser previews without exposing the Telegram bot token.

### Deletion

Deleting a file attempts to delete each referenced Telegram message, then removes its metadata row. Folder deletion delegates to the database folder hierarchy; review the desired retention behavior before using destructive actions in production.

## Data model

| Entity | Key fields | Responsibility |
| --- | --- | --- |
| `files` | `filename`, `mime`, `size_bytes`, `kind`, `parts`, `thumb_file_id`, `folder_id`, `tags` | A logical file and the Telegram references needed to retrieve it. |
| `folders` | `name`, `parent_id` | A nested directory tree. A null parent is the root. |
| `folder_shares` | `folder_id`, `token`, `allow_upload`, `allow_download`, `expires_at`, `is_active` | A public capability link for a folder subtree. |

`parts` is ordered metadata containing the Telegram file identifier, Telegram message identifier, part index, and part byte size. It is not a copy of the binary file.

## API overview

Unless labeled **Public**, endpoints require a valid private session supplied as the `tfv_session` cookie or a Bearer token. The cookie is issued after a successful passcode unlock and has a 15-minute lifetime.

### Auth

| Method | Route | Notes |
| --- | --- | --- |
| `GET` | `/api/status` | Health check. |
| `POST` | `/api/unlock` | Accepts `{ "passcode": "…" }`; issues the session cookie. |
| `POST` | `/api/lock` | Revokes the active session and clears the cookie. |
| `GET` | `/api/whoami` | Returns Telegram chats found in bot updates when authenticated. |

### Files and folders

| Method | Route | Notes |
| --- | --- | --- |
| `GET` | `/api/files` | Supports `q`, `kind`, `sort`, and `folder_id`. |
| `GET` | `/api/files/{id}` | File metadata. |
| `PATCH` | `/api/files/{id}` | Updates `filename`, `folder_id`, and/or `tags`. |
| `DELETE` | `/api/files/{id}` | Deletes Telegram messages best-effort, then metadata. |
| `GET` | `/api/files/{id}/stream` | Relayed file bytes; add `?dl=1` to force download. |
| `GET` | `/api/files/{id}/thumb` | Relayed thumbnail. |
| `GET` | `/api/files/{id}/link` | Returns the same-origin download URL. |
| `POST` | `/api/files/download-zip` | Streams a ZIP for selected files. |
| `GET`, `POST` | `/api/folders` | List root/child folders or create one. |
| `GET`, `PATCH`, `DELETE` | `/api/folders/{id}` | Read with breadcrumbs, rename, or delete. |

### Private uploads and shares

| Method | Route | Notes |
| --- | --- | --- |
| `POST` | `/api/upload-check` | Checks duplicate candidates. |
| `POST` | `/api/upload-chunk` | Multipart part upload; expects `blob`, `filename`, `mime`, `index`, `totalParts`. |
| `POST` | `/api/upload-finalize` | Persists verified upload receipts and metadata. |
| `GET`, `POST`, `PATCH`, `DELETE` | `/api/folders/{id}/share` | List, create/update, modify, or revoke folder shares. |
| `GET` | `/api/shares/{token}` | **Public** shared-folder details and contents. |
| `GET` | `/api/shares/{token}/files/{fileId}/stream` | **Public** if download is allowed. |
| `GET` | `/api/shares/{token}/files/{fileId}/thumb` | **Public** if download is allowed. |
| `POST` | `/api/shares/{token}/upload-check`, `/upload-chunk`, `/upload-finalize` | **Public** only when the share allows uploads. |
| `POST` | `/api/shares/{token}/create-folder` | **Public** only when uploads are allowed. |
| `POST` | `/api/shares/{token}/download-zip` | **Public** only when downloads are allowed. |

See the request handling code in [`backend/src/main/java/com/vault/controller`](backend/src/main/java/com/vault/controller) for exact payload shapes and response objects.

## Security notes

- `APP_PASSCODE` is compared using a constant-time digest comparison.
- The backend keeps opaque sessions in memory for 15 minutes. Logout and backend restarts invalidate them. Upload receipts use HMAC-SHA256 with `SESSION_SECRET`.
- Upload receipts expire after 30 minutes and are bound to either the private upload scope or one share token.
- Private session cookies are `HttpOnly`; `Secure` is enabled when the request is HTTPS (including `X-Forwarded-Proto: https`).
- Supabase RLS migrations deny direct public access; only the backend should use the service-role key.
- Share access is checked against active status, expiry, upload/download permission, and folder-tree membership.
- Keep this service behind HTTPS in production. Treat public share URLs as bearer capabilities: anyone who has a valid URL gets the permissions attached to it.

## Development and verification

Useful root commands:

```powershell
npm run build:frontend
npm run build:backend
```

Run backend tests directly:

```powershell
Set-Location backend
.\mvnw.cmd test
```

The current automated test suite covers upload-receipt signing, integrity checking, and scope binding. A full deployment verification should also upload, preview, download, delete, and share a small test file against a non-production Telegram chat and Supabase project.

## Troubleshooting

| Symptom | Likely cause | Resolution |
| --- | --- | --- |
| Unlock always returns `401` | `APP_PASSCODE` missing or different from the entered value | Set `APP_PASSCODE` in root `.env`, restart the backend, and try again. |
| Backend reports `SESSION_SECRET` is not set | `.env` was not loaded or has an empty secret | Set a non-empty `SESSION_SECRET`; run from `backend/` or use the root script. |
| Telegram returns `chat not found` or `forbidden` | Wrong `TELEGRAM_CHAT_ID` or insufficient bot permissions | Recheck the numeric chat ID and make the bot an administrator. |
| Supabase requests fail with authorization errors | Incorrect URL/key or migrations not applied | Use the project URL and service-role key; apply all migrations. |
| Browser cannot reach `/api` locally | Backend is not running on 8080 | Start `npm run dev:backend`; Vite expects `http://localhost:8080`. |
| Upload finalization says the receipt is invalid | Receipt expired, was altered, or belongs to another share/session scope | Retry the upload from the start; do not reuse receipt values. |
| Public link returns `403` | Link expired, was revoked, or lacks the requested permission | Update/recreate the share from the private drive. |

## License

No license file is currently included in this repository. Add an explicit license before distributing or accepting external contributions.
