# trip-tracker

Cloudflare Worker that receives location pings, stores them in D1 and serves a trip map page.

- `npm install`
- `npm test` runs the Workers test suite against a local D1 database.
- `npm run dev` starts `wrangler dev --local` on the build machine.
- Design: [docs/design.md](docs/design.md)

No Cloudflare access needed for local work.
