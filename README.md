# UniversalSoundboard API

## Build and test

```sh
npm ci
npx prisma generate
npm test
```

Validated with Node 24. Tests use Node's test runner and local TCP/HTTP servers;
no production credentials, database or Redis installation are needed.
On Windows, the existing `dav-js` Git dependency requires Git Bash for its build:
set `npm_config_script_shell` to your Git Bash executable before `npm ci`.
Use `npm.cmd` from PowerShell if script execution is disabled.

## Catalog outage diagnosis (2026-09-10, Europe/Berlin)

Read-only probes against the production API showed:

| Query | Result |
| --- | --- |
| `{ __typename }` | HTTP 200 in 0.46 seconds |
| `{ listSounds(latest: true, limit: 2) { total items { uuid name } } }` | No response within 25 seconds |
| `{ listTags { total } }` | No response within 12 seconds |
| `{ retrieveUser { id } }` without Authorization | No response within 12 seconds |

Every resolver first awaited `redis.get()` without a deadline or fallback.
The anonymous `retrieveUser` resolver performs no database or upstream request;
in the old code it would immediately fail when converting the missing user.
Its indefinite wait therefore strongly isolates the blockage to the shared
Redis cache layer, rather than Freesound or PostgreSQL. Restarting the API
replaces this connection, consistent with the reported temporary recovery.

The precise infrastructure event that originally stalled Redis (for example,
a network interruption) cannot be confirmed without production runtime logs.
No production restart or deployment was performed during diagnosis.

## Recovery behavior

- Redis reads, writes and health probes have a one-second deadline. A timeout
  closes the old client and its pending commands and creates a fresh client.
- Startup and native reconnection handshakes are bounded to five seconds;
  an idle connection is checked every 30 seconds. Concurrent timeouts share
  one recovery operation; stale timeouts cannot reset a newer connection.
- Disconnected commands fail immediately instead of accumulating in an offline
  queue. The command queue is capped at 1,000 entries.
- The API starts even when Redis is unavailable. Cache read/write failures and
  invalid cached JSON fall back to source data. Actual source failures still
  propagate. Redis never becomes a mandatory dependency for serving a query.
- Cache values and their one-day expiry are written atomically.
- Freesound calls have a ten-second timeout and cancellation signal. Error
  logging omits Axios request objects, which can contain API credentials.
- `CACHING=false` bypasses Redis entirely, including the initial connection.
- Apollo shutdown closes the cache client and its health timer.

Regression tests cover half-open sockets, failed reads/writes, corrupt cached
data, 50 concurrent blocked requests, ten successive outage/recovery cycles,
idle health checks, stalled startup/native reconnect handshakes, stopping during
recovery, and unresponsive Freesound HTTP requests.

## Deployment verification

Deploy the backend through its usual production deployment pipeline; no schema
migration or new environment variable is required. A local code change alone
does not update the running production app.

After deployment, check `Redis cache connected` in the runtime logs and repeat
the catalog query above, plus `listSounds(random: true, limit: 2)` and a search.
Check total and returned sounds, not just HTTP 200: GraphQL can return errors
with that status. In staging, interrupt Redis while keeping the API running;
queries should fall back to the sources and caching should resume automatically
when Redis returns. Freesound and PostgreSQL must still be available to supply
the relevant uncached data.

The Redis connection guidance is documented by
[Redis](https://redis.io/docs/latest/develop/clients/nodejs/produsage/).
Implementation uses the repository's existing node-redis 4 API, not v5-only
socket timeout options.
