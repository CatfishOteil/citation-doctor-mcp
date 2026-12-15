/**
 * Run records — terms §6, held to the Dec 14 build-verification standard.
 *
 * The adopted terms (§6) permit retaining: the URLs checked, the verdict
 * for each, the HTTP status observed, the timestamp, and the purchase
 * reference, for 24 months. The Dec 14 verification of the test-phase
 * build established the house standard: the build retains LESS than §6
 * describes. This build matches that standard:
 *
 *   A run record contains ONLY:
 *     id            — random record id
 *     timestamp     — ISO 8601 time the check completed (or failed)
 *     tool          — "check_citations"
 *     urls_checked  — COUNT of unique URLs checked (never the URLs)
 *     summary       — aggregate verdict counts (never per-URL verdicts)
 *     payment       — the §6 "purchase reference": settled flag, network,
 *                     amount (atomic USDC), payer address, and the
 *                     settlement transaction hash when settled. This is
 *                     what makes the §5 post-settlement refund (return
 *                     transfer to the paying address) mechanically
 *                     possible, and it is the one §6 item beyond counts
 *                     that is retained — no URLs, no statuses per URL,
 *                     and never any document text.
 *
 * Document text is extracted from and discarded inside the same request
 * lifecycle; it is never written anywhere.
 */

import type { Verdict } from "./checker";

export interface RunRecord {
  id: string;
  timestamp: string;
  tool: "check_citations";
  urls_checked: number;
  summary: Partial<Record<Verdict, number>>;
  payment: {
    settled: boolean;
    network: string;
    amount: string;
    payer: string | null;
    transaction: string | null;
  };
}

/** 24 months, per terms §6. */
export const RUN_RECORD_RETENTION_SECONDS = 730 * 24 * 60 * 60;

export interface RunRecordStore {
  put(record: RunRecord): Promise<void>;
}

/** Cloudflare KV-backed store (production). Keys expire after 24 months. */
export class KvRunRecordStore implements RunRecordStore {
  constructor(private readonly kv: KVNamespace) {}

  async put(record: RunRecord): Promise<void> {
    await this.kv.put(`run:${record.id}`, JSON.stringify(record), {
      expirationTtl: RUN_RECORD_RETENTION_SECONDS,
    });
  }
}

/** In-memory store for local tests and `wrangler dev` without KV. */
export class MemoryRunRecordStore implements RunRecordStore {
  readonly records: RunRecord[] = [];
  async put(record: RunRecord): Promise<void> {
    this.records.push(record);
  }
}

export function newRunRecordId(): string {
  return crypto.randomUUID();
}
