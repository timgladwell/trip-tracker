# Provision an environment

Provisioning. For creating the dev or prod environment on Cloudflare: the two
resources Tim makes by hand, the API token scoped to them, and the GitHub
secrets the workflows read. Everything inside the resources (schema, code,
secrets, route data) then comes from GitHub Actions.

The split is deliberate ([ADR 0001](../adr/0001-trip-tracker.md#repositories-environments-and-operations)):
creating a Worker or a D1 database needs an Admin-level token, and a mistake
with one could reach the zerpzorp.com setup the homelab depends on. So CI's
token can change this Worker and D1 data, and can't create or delete
anything.

Below, `<env>` is `dev` or `prod`, the Worker is `trip-tracker-<env>` and the
database is `trip-<env>` (the names `wrangler.toml` uses).

## Pre-checks

- **The gate is approved**: Gate 1 for dev, Gate 2 for prod.
- **Tim does steps 1 to 4.** Claude never creates resources or tokens and
  never sees a secret's value.
- **The account has a `*.workers.dev` subdomain** (Workers & Pages, "Your
  subdomain"). Dev is served from it.

## Steps

1. **D1 database.** Dashboard → D1 → Create database, named `trip-<env>`.
   Copy its id: it goes into `wrangler.toml`'s `[env.<env>]` database block,
   in a PR. The id isn't secret.
2. **Worker.** Create a Worker named `trip-tracker-<env>` with any placeholder
   code; the first deploy replaces it. For dev, leave its `workers.dev` route
   on.
3. **API token.** Manage Account → Account API Tokens → Create Token (it must
   be account-owned for Wrangler to honour resource-scoped permissions):
   - Workers **Editor**, scope **Specified Workers**, `trip-tracker-<env>` only;
   - D1 **Editor**, account-wide: Cloudflare can't scope D1 to one database.
     Editor can read and write every D1 database on the account but can't
     create or delete one;
   - no zone permissions; an expiry after the trip.

   This is under Manage Account → Account API Tokens. The tokens under My
   Profile are user tokens, which can only be scoped to the entire account.
4. **GitHub secrets**, on the `<env>` environment of `timgladwell/trip-tracker`
   (the workflows declare `environment: <env>`), from Tim's machine:

   ```sh
   R=timgladwell/trip-tracker; E=dev   # or prod
   gh api -X PUT repos/$R/environments/$E >/dev/null
   gh secret set CLOUDFLARE_API_TOKEN  -R $R --env $E   # the token from step 3
   gh secret set CLOUDFLARE_ACCOUNT_ID -R $R --env $E
   openssl rand -base64 32 | tr -d '\n' | pbcopy        # also into the password manager, for Overland
   pbpaste | gh secret set "$(echo $E | tr a-z A-Z)_INGEST_TOKEN" -R $R --env $E
   ```

   Once, for both environments: a read-only deploy key on trip-data, its
   private half as `TRIP_DATA_DEPLOY_KEY`.

   ```sh
   ssh-keygen -t ed25519 -N "" -C trip-tracker-actions -f /tmp/trip-data-deploy
   gh repo deploy-key add /tmp/trip-data-deploy.pub -R timgladwell/trip-data --title "trip-tracker Actions (read-only)"
   gh secret set TRIP_DATA_DEPLOY_KEY -R $R --env $E < /tmp/trip-data-deploy && rm /tmp/trip-data-deploy*
   ```

5. **Pin the database id** (Claude): a PR putting step 1's id into
   `wrangler.toml`, merged on green CI.
6. **Deploy** (Claude, or Tim with Run workflow): `Deploy <env>`. It migrates,
   deploys, sets `INGEST_TOKEN` and smoke-checks `/healthz` and `/state`.
7. **`<ENV>_URL` variable**: the address the deploy printed in its summary,
   `gh variable set DEV_URL -R $R --env $E` for dev. `Load route` needs it.
8. **Load the route**: `Load route (<env>)`, per [load trip data](load-trip-data.md).

## Post-checks

- `GET <url>/healthz` and `<url>/state` return 200; `<url>/route` shows the
  route from trip-data's newest `processed/route-v*.sql`.
- The token can't do more than it should: its summary in the dashboard lists
  the one Worker, D1 Editor, and nothing else.
