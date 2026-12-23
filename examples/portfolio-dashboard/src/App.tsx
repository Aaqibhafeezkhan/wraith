import { useState, type FormEvent } from 'react';
import './index.css';

// Using Vite env vars if available, fallback to localhost
const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3000';

// Page size small enough that the seeded ALICE fixtures (five token transfers)
// span more than one page, so Load more can be exercised against local seed data.
const PAGE_SIZE = 2;

// Full seeded address from src/fixtures.ts (ALICE). Never shorten this.
const SEEDED_ADDRESS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

interface TokenSummary {
  contractId: string;
  totalReceived: string;
  totalSent: string;
  netFlow: string;
  displayTotalReceived: string;
  displayTotalSent: string;
  displayNetFlow: string;
  txCount: number;
}

interface SummaryResponse {
  address: string;
  window: {
    fromDate: string | null;
    toDate: string | null;
  };
  tokens: TokenSummary[];
}

interface Transfer {
  id: number;
  contractId: string;
  eventType: string;
  fromAddress: string | null;
  toAddress: string | null;
  amount: string;
  displayAmount: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  eventId: string;
  direction?: 'incoming' | 'outgoing';
}

interface TransfersResponse {
  total?: number;
  hasMore: boolean;
  nextCursor: string | null;
  limit: number;
  offset: number;
  transfers: Transfer[];
}

interface ApiErrorBody {
  error?: string;
}

async function readApiError(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as ApiErrorBody;
    if (typeof body.error === 'string' && body.error.trim()) {
      return body.error;
    }
  } catch {
    // The body was not JSON; fall through to the status text.
  }
  return res.statusText ? `${fallback}: ${res.status} ${res.statusText}` : fallback;
}

function partyLabel(address: string | null, eventType: string, side: 'from' | 'to'): string {
  if (address) return address;
  if (eventType === 'mint' && side === 'from') return 'mint (no sender)';
  if (eventType === 'burn' && side === 'to') return 'burn (no recipient)';
  if (eventType === 'clawback' && side === 'to') return 'clawback (no recipient)';
  return '—';
}

function App() {
  const [address, setAddress] = useState(SEEDED_ADDRESS);
  const [summary, setSummary] = useState<SummaryResponse | null>(null);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchTransfersPage = async (targetAddress: string, cursor?: string | null) => {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (cursor) params.set('cursor', cursor);
    const transfersRes = await fetch(
      `${API_URL}/transfers/address/${encodeURIComponent(targetAddress)}?${params.toString()}`
    );
    if (!transfersRes.ok) {
      throw new Error(await readApiError(transfersRes, 'Failed to fetch transfers'));
    }
    return (await transfersRes.json()) as TransfersResponse;
  };

  const fetchData = async (targetAddress: string) => {
    if (!targetAddress) return;
    setLoading(true);
    setError(null);
    try {
      const [summaryRes, transfersData] = await Promise.all([
        fetch(`${API_URL}/summary/${encodeURIComponent(targetAddress)}`),
        fetchTransfersPage(targetAddress),
      ]);

      if (!summaryRes.ok) {
        throw new Error(await readApiError(summaryRes, 'Failed to fetch summary'));
      }

      const summaryData = (await summaryRes.json()) as SummaryResponse;
      setSummary(summaryData);
      setTransfers(transfersData.transfers);
      setHasMore(Boolean(transfersData.hasMore));
      setNextCursor(transfersData.nextCursor ?? null);
    } catch (err: unknown) {
      setSummary(null);
      setTransfers([]);
      setHasMore(false);
      setNextCursor(null);
      setError(err instanceof Error ? err.message : 'An error occurred while fetching data.');
    } finally {
      setLoading(false);
    }
  };

  const loadMore = async () => {
    if (!summary || !hasMore || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await fetchTransfersPage(summary.address, nextCursor);
      setTransfers((current) => [...current, ...page.transfers]);
      setHasMore(Boolean(page.hasMore));
      setNextCursor(page.nextCursor ?? null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'An error occurred while fetching data.');
    } finally {
      setLoadingMore(false);
    }
  };

  const handleSearch = (e: FormEvent) => {
    e.preventDefault();
    fetchData(address.trim());
  };

  return (
    <div className="dashboard-container">
      <header className="glass-header">
        <h1>Wraith Portfolio</h1>
        <p className="header-note">
          Indexed token activity from a local Wraith API. Net flow is the sum of
          indexed transfers over the indexer window.
        </p>
        <form onSubmit={handleSearch} className="search-form">
          <input
            type="text"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="Enter Stellar Address (G...)"
            required
            pattern="^G[A-Z0-9]{55}$"
            title="Valid Stellar public key starting with G"
            spellCheck={false}
            autoComplete="off"
          />
          <button type="submit" disabled={loading}>
            {loading ? 'Searching...' : 'Search'}
          </button>
        </form>
      </header>

      {error && <div className="error-banner" role="alert">{error}</div>}

      {!loading && summary && (
        <main className="dashboard-content">
          <section className="holdings-section animate-in">
            <h2>Indexed net flow</h2>
            <p className="section-note">
              Each figure is net flow over indexed history. Tokens held before
              the indexer start ledger are missing from the sum, and a
              net-negative window can read below zero.
            </p>
            {summary.tokens.length === 0 ? (
              <p className="empty-state">No indexed token activity for this address.</p>
            ) : (
              <div className="cards-grid">
                {summary.tokens.map((token) => (
                  <div key={token.contractId} className="holding-card glass-card">
                    <div className="card-header">
                      <span className="token-id">{token.contractId}</span>
                    </div>
                    <div className="balance-display">
                      <span className="balance-amount">{token.displayNetFlow}</span>
                      <span className="balance-label">Net flow</span>
                    </div>
                    <div className="stats-row">
                      <div className="stat">
                        <span className="stat-value text-green">+{token.displayTotalReceived}</span>
                        <span className="stat-label">Received</span>
                      </div>
                      <div className="stat">
                        <span className="stat-value text-red">-{token.displayTotalSent}</span>
                        <span className="stat-label">Sent</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="transfers-section animate-in delay-1">
            <h2>Recent Transfers</h2>
            {transfers.length === 0 ? (
              <p className="empty-state">No recent transfers.</p>
            ) : (
              <>
                <div className="table-wrapper glass-card">
                  <table className="transfers-table">
                    <thead>
                      <tr>
                        <th>Direction</th>
                        <th>Event</th>
                        <th>From</th>
                        <th>To</th>
                        <th>Token</th>
                        <th>Amount</th>
                        <th>Date</th>
                      </tr>
                    </thead>
                    <tbody>
                      {transfers.map((tx) => (
                        <tr key={tx.id} className="table-row">
                          <td>
                            <span className={`badge ${tx.direction ?? ''}`}>
                              {tx.direction === 'incoming' ? '↓ IN' : tx.direction === 'outgoing' ? '↑ OUT' : tx.eventType}
                            </span>
                          </td>
                          <td className="mono">{tx.eventType}</td>
                          <td className="mono address-cell">{partyLabel(tx.fromAddress, tx.eventType, 'from')}</td>
                          <td className="mono address-cell">{partyLabel(tx.toAddress, tx.eventType, 'to')}</td>
                          <td className="mono address-cell">{tx.contractId}</td>
                          <td className="mono font-bold">
                            {tx.direction === 'incoming' ? '+' : tx.direction === 'outgoing' ? '-' : ''}
                            {tx.displayAmount}
                          </td>
                          <td className="date-cell">
                            {new Date(tx.ledgerClosedAt).toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {hasMore && nextCursor && (
                  <button
                    type="button"
                    className="load-more"
                    onClick={loadMore}
                    disabled={loadingMore}
                  >
                    {loadingMore ? 'Loading...' : 'Load more'}
                  </button>
                )}
              </>
            )}
          </section>
        </main>
      )}
    </div>
  );
}

export default App;
