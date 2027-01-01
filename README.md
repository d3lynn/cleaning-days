# Cleaning days

A private cleaning schedule. The schedule is encrypted, and opens only from a personal link.

- `index.html`, `app.js`, `sw.js`: the app.
- `worker/` and `wrangler.jsonc`: the updater for Cloudflare. It runs every 15 minutes and needs one secret, `CLEANING_CONFIG`.
- `update.mjs`, `push.mjs` and `.github/workflows/update.yml`: the older updater on GitHub. It stays on until Cloudflare takes over.
