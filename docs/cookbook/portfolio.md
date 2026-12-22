# Recipe: Portfolio Tracker

This recipe demonstrates how to build a React dashboard connecting the Wraith API's `/summary` and `/transfers` endpoints to display an address's indexed token activity and recent transfers.

![Portfolio Dashboard Preview](./dashboard-preview.jpg)

## Overview

While Wraith natively indexes Soroban contract events, it exposes a robust REST API perfect for building user-facing dashboards. In this example, we connect two powerful endpoints:

1. `GET /summary/:address` to read indexed net flow per token, along with total tokens received and sent. `displayNetFlow` is the net of indexed history. `src/api/accounts.ts` notes that a sum over the indexed window reads low when the address held the token before the indexer start ledger, and can read negative when the window is net-negative.
2. `GET /transfers/address/:address` to get a chronological history of incoming and outgoing token transfers. Pages are walked with `hasMore` and `nextCursor`. `fromAddress` is `null` on mints; `toAddress` is `null` on burns and clawbacks.

## Runnable Example

We have provided a complete, deployable Vite + React application in the repository under `examples/portfolio-dashboard`. See that directory's README for seeded-data setup and `VITE_API_URL`.

### Quick Start

1. Ensure the Wraith backend is running locally on port 3000 with seeded data (see [Quick Start](../../README.md#quick-start) and `npm run db:seed`). Skipping the indexer with `SKIP_INDEXER=true` is enough to serve the seeded fixtures.
2. Navigate to the example directory and start the frontend:

```bash
cd examples/portfolio-dashboard
cp .env.example .env
npm install
npm run dev
```

3. Open `http://localhost:5173` in your browser and search the seeded address `GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF`.

## Code Walkthrough

The core logic uses `Promise.all` to fetch data from both endpoints concurrently, minimizing the loading time for the user.

```typescript
// From examples/portfolio-dashboard/src/App.tsx

const [summaryRes, transfersRes] = await Promise.all([
  fetch(`${API_URL}/summary/${targetAddress}`),
  fetch(`${API_URL}/transfers/address/${targetAddress}?limit=2`)
]);

const summaryData = await summaryRes.json();
const transfersData = await transfersRes.json();
```

A later page is requested with the previous response's `nextCursor`:

```typescript
fetch(`${API_URL}/transfers/address/${targetAddress}?limit=2&cursor=${nextCursor}`)
```

### Data Structures

- **Summary endpoint** returns an array of `tokens`, giving us `displayNetFlow` (indexed net flow over transfer history) and `contractId`.
- **Transfers endpoint** returns `transfers` containing individual ledger events, marked with a `direction` of `incoming` or `outgoing`, plus `hasMore` and `nextCursor`. `total` is present only when the request set `includeTotal=true`.

By formatting this data into a grid of net-flow cards and a table of transfers, you get a working portfolio tracker without needing indexer logic on the frontend.
