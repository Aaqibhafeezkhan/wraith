import type { RawEvent } from "../../rpc";
import { createHorizonSource, type FetchLike, type HorizonSourceConfig } from "./horizon";
import { createRpcSource, type EventSource } from "./rpc";
import type { Network } from "../../network";

export const SOURCE_FAILURES_BEFORE_FALLBACK = 3;
export const SOURCE_FALLBACK_COOLDOWN_MS = 60_000;

export type SourceSwitcherConfig = {
  horizonUrl?: string;
  horizonEventsPath?: string;
  fetchImpl: FetchLike;
  network?: Network;
  onActiveSourceChange?: (source: string) => void;
};

export interface SourceSwitcher {
  getLatestLedger(): Promise<number>;
  fetchEvents(
    startLedger: number,
    endLedger: number,
    contractIds: string[],
    limit?: number
  ): Promise<{ events: RawEvent[]; highestLedger: number }>;
  getActiveSourceName(): Promise<string>;
}

function isTruthySource(source: EventSource | null): source is EventSource {
  return source !== null;
}

export function createSourceSwitcherWithConfig(config: SourceSwitcherConfig): SourceSwitcher {
  const sources = [
    createRpcSource(config.network),
    config.horizonUrl
      ? createHorizonSource({
          baseUrl: config.horizonUrl.replace(/\/$/, ""),
          eventPath: config.horizonEventsPath ?? "/events",
          fetchImpl: config.fetchImpl,
          network: config.network,
        } satisfies HorizonSourceConfig)
      : null,
  ].filter(isTruthySource);
  if (sources.length === 0) {
    throw new Error("[indexer] No event sources configured.");
  }

  const primary = sources[0];
  let active = primary;
  let consecutiveFailures = 0;
  let fallbackSince: number | null = null;
  let lastReportedName = "";

  const report = (name: string): void => {
    if (name === lastReportedName) return;
    lastReportedName = name;
    config.onActiveSourceChange?.(name);
  };

  function pickSource(): EventSource {
    const now = Date.now();
    if (active !== primary && fallbackSince !== null && now - fallbackSince >= SOURCE_FALLBACK_COOLDOWN_MS) {
      active = primary;
      consecutiveFailures = 0;
      fallbackSince = null;
    }
    return active;
  }

  function onSuccess(source: EventSource): void {
    consecutiveFailures = 0;
    report(source.name);
  }

  function onFailure(source: EventSource): void {
    consecutiveFailures++;
    if (consecutiveFailures >= SOURCE_FAILURES_BEFORE_FALLBACK) {
      const next = sources.find((s) => s.name !== source.name);
      if (next) {
        active = next;
        consecutiveFailures = 0;
        fallbackSince = Date.now();
        report(next.name);
      }
    }
  }

  report(primary.name);

  return {
    async getLatestLedger() {
      const source = pickSource();
      try {
        const ledger = await source.getLatestLedger();
        onSuccess(source);
        return ledger;
      } catch (error) {
        onFailure(source);
        throw error;
      }
    },
    async fetchEvents(startLedger, endLedger, contractIds, limit) {
      const source = pickSource();
      try {
        const result = await source.fetchEvents(startLedger, endLedger, contractIds, limit);
        onSuccess(source);
        return result;
      } catch (error) {
        onFailure(source);
        throw error;
      }
    },
    async getActiveSourceName() {
      return active.name;
    },
  };
}

export function createSourceSwitcher(config: SourceSwitcherConfig): SourceSwitcher {
  return createSourceSwitcherWithConfig(config);
}
