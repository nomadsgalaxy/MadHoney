# verify-worker

The Cloudflare Worker (`madhoney-verify`) that answers every Discord interaction for the hosted MadHoney: verification and captchas, the setup and deploy panels, Undo, review and appeal buttons. The gateway bot keeps the socket work (honeypot, ban-share on join, sweeps) and runs the bulk jobs this worker queues in the D1 `jobs` table.

Self-hosters don't need it. Without it, the bot's own interaction handler does the same work.

## Deploy

From this folder:

```sh
npm install
unset CLOUDFLARE_API_TOKEN   # an expired token in the shell overrides wrangler's OAuth login
npx wrangler deploy
```

`wrangler.jsonc` binds the shared `madhoney` D1 database as `DB` and sets `PUBLIC_URL`. `src/store.js` imports `../../src/incident.js`, so deploy from a full checkout, not from this folder alone.

Secrets live in Cloudflare and never in the repo. Set them once with `wrangler secret put`:

- `DISCORD_TOKEN`: the bot token, for bans, roles, DMs and invites
- `DISCORD_PUBLIC_KEY`: the app's public key, for checking request signatures
- `APPEAL_KEY`: must equal the bot's `APPEAL_SIGNING_KEY`, or appeal buttons from one side won't verify on the other

Discord sends interactions here because the app's Interactions Endpoint URL points at the worker. Clearing that URL in the Developer Portal sends everything back to the gateway bot, which is the rollback.

## Tests

```sh
node test.mjs        # request signatures, captcha rendering
node test-store.mjs  # ban/appeal folds match the bot's store
node test-mod.mjs    # Approve/Undo: resolve first, lift ban-share/ban-sync copies, notices toggle
```
