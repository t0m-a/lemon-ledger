# Lemon Ledger `v0.4` — Local Markdown & Vector Sync Template

Self-hostable, zero-dependency Node.js 20+ ESM daemon template for pushing local **Markdown vaults**, **Git documentation repositories**, or **local vector stores (such as Qdrant)** into **Lemon Ledger** over HTTPS or Cloudflare Zero-Trust tunnels.

## Quick Start

1. Copy the example configuration (never commit secrets):
   ```bash
   cp templates/local-sync/sync.config.example.json sync.config.json
   ```
2. Export your Lemon Ledger Bearer token (and optional Cloudflare Access Service Token headers if pushing through a Zero-Trust tunnel):
   ```bash
   export LEMON_LEDGER_TOKEN="your-mcp-bearer-token"
   # Optional for Cloudflare Zero-Trust protected origins:
   # export CF_ACCESS_CLIENT_ID="your-service-token-id.access"
   # export CF_ACCESS_CLIENT_SECRET="your-service-token-secret"
   ```
3. Preview changes with `--dry-run`:
   ```bash
   node templates/local-sync/sync-daemon.mjs --config ./sync.config.json --once --dry-run
   ```
4. Run a live incremental sync:
   ```bash
   node templates/local-sync/sync-daemon.mjs --config ./sync.config.json --once
   ```

## Sync Modes & Targets

| Option | Behavior |
| :--- | :--- |
| `--mode federation` (default) | Pushes incremental batches + deletions to `POST /federation/sync` (requires `FEDERATION_ENABLED="true"` or `ARCHIVE_DB` / `ARCHIVE_VECTOR_INDEX` bound on the Worker). |
| `--mode mcp` | Falls back to standard `POST /mcp` `bulk_remember` calls — works even when `/federation/*` routes are disabled. |
| `--target ledger` (default) | Stores chunks in `LemonLedgerDO` (L1 SQLite + FTS5 + primary Vectorize + KG). |
| `--target archive` | Stores chunks in Tier-2 `ARCHIVE_DB` (D1 + `archive_fts`) and optional `ARCHIVE_VECTOR_INDEX`. |
| `--target both` | Mirrors chunks into both `LemonLedgerDO` and Tier-2 D1/Vectorize archive. |

## Provisioning Tier-2 Archive Bindings (Optional)

```bash
# 1. Create Cloudflare D1 archive database and apply schema
npx wrangler d1 create lemon-ledger-archive
npx wrangler d1 execute lemon-ledger-archive --remote --file=templates/local-sync/archive-d1-schema.sql

# 2. Optional: create secondary Vectorize index for Tier-2 archive embeddings
npx wrangler vectorize create lemon-ledger-archive-vec --dimensions=1024 --metric=cosine
```

Uncomment `d1_databases` (`ARCHIVE_DB`) and the secondary `vectorize` (`ARCHIVE_VECTOR_INDEX`) entry in `wrangler.jsonc`, then run `npm run deploy`.

## Scheduling (cron / systemd / Task Scheduler)

Run every 15 minutes via cron:
```cron
*/15 * * * * LEMON_LEDGER_TOKEN="..." node /path/to/lemon-ledger/templates/local-sync/sync-daemon.mjs --config /path/to/sync.config.json --once >> /var/log/lemon-sync.log 2>&1
```

Or run in foreground watch mode (`--watch --interval 900`).
