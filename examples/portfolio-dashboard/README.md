# Wraith portfolio dashboard

This Vite + React example is a plain `fetch` client for a local Wraith API. It
looks up one Stellar account and shows:

- indexed net flow per token from `GET /summary/:address`
- recent token transfers from `GET /transfers/address/:address`, including
  mints, burns, and clawbacks whose `fromAddress` or `toAddress` is `null`
- further transfer pages through `hasMore` and `nextCursor`

`displayNetFlow` is the net of indexed received minus sent over indexed
history. `src/api/accounts.ts` explains the caveat: the figure is a sum over
indexed history, so an address that held a token before the indexer start
ledger reads low, and a net-negative window can read negative. Treat it as
indexed net flow.

The dashboard does not use the `@wraith/react-query` client. The point of the
example is how little a `fetch` call needs.

## Prerequisites

- Node.js 20+
- A running Wraith API with seeded data (Postgres is enough; live Soroban RPC
  is not required when the indexer is skipped)

## Run against a local Wraith with seeded data

From the repository root:

```bash
npm ci
npx prisma generate
cp .env.example .env
```

Start Postgres. With Docker:

```bash
docker compose up -d db
```

Or point `DATABASE_URL` and `DIRECT_DATABASE_URL` in `.env` at any local
Postgres 16 instance that has a `wraith` user, password, and database.

Create the schema, seed the deterministic fixtures, and serve the read API
without the indexer:

```bash
npm run db:push
npm run db:seed
SKIP_INDEXER=true npm run dev
```

The API listens on `http://localhost:3000`.

In a second terminal, start this example:

```bash
cd examples/portfolio-dashboard
cp .env.example .env
npm install
npm run dev
```

Open `http://localhost:5173`. The search box is prefilled with the seeded
account from `src/fixtures.ts`:

```
GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
```

Press **Search**. You should see two token cards and the first page of
transfers. Mints show `mint (no sender)` in the From column. Use **Load more**
to follow `nextCursor` until `hasMore` is false.

Other seeded accounts from the same file:

```
GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWWHF
GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCWWHF
```

## `VITE_API_URL`

The example reads the API origin from `VITE_API_URL`. Copy `.env.example` to
`.env` (or set the variable in the shell) before `npm run dev` or
`npm run build`:

```
VITE_API_URL=http://localhost:3000
```

If the variable is unset, the app falls back to `http://localhost:3000`.

When a request fails, the page shows the API JSON `error` string when the
response includes one.

## Build

```bash
cd examples/portfolio-dashboard
npm run build
```
