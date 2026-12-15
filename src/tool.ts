/**
 * The hosted check_citations tool: input screening, payment gating, the
 * checker run, and run-record bookkeeping, composed in Gate 12's order.
 *
 * Per call:
 *   1. SCREEN — prepareCheck() validates the arguments and enforces the
 *      L-4 limits (<= 40 URLs, <= 1 MB of text). An over-limit or invalid
 *      submission returns a plain tool error here, BEFORE the payment
 *      wrapper is invoked: the payment is never verified, never settled,
 *      never charged.
 *   2. GATE — the @x402/mcp payment wrapper (see payment.ts):
 *      no payment attached -> PaymentRequired result (the 402 challenge);
 *      payment attached -> facilitator /verify.
 *   3. RUN — the checker executes (only after a successful verify).
 *   4. SETTLE — the wrapper settles ONLY on a non-error run. If the run
 *      fails, settlement is never called: no charge exists to refund.
 *   5. RECORD — on settlement, the wrapper's onAfterSettlement hook writes
 *      the §6 run record (counts + purchase reference only; see
 *      records.ts). If a verified run failed before settlement, the outer
 *      handler writes the failure record (settled: false) so the §5
 *      "failure detected" story is on the record too.
 */

import { buildReport, type CheckReport, type FetchFn } from "./checker";
import {
  CheckInputError,
  prepareCheck,
  type CheckCitationsArgs,
  type PreparedCheck,
} from "./limits";
import type { PaymentGate } from "./payment";
import {
  newRunRecordId,
  type RunRecord,
  type RunRecordStore,
} from "./records";

export interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
}

interface ToolExtra {
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
}

type ToolHandler = (
  args: CheckCitationsArgs,
  extra: ToolExtra,
) => Promise<ToolResult>;

function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function paymentFrom(extra: ToolExtra): Record<string, any> | undefined {
  // The payment wrapper invokes the inner handler with its own context
  // object ({ toolName, arguments, meta }) — the request _meta, payment
  // included, lives at `.meta` there; anywhere else it is at `._meta`.
  const carrier = extra as unknown as {
    _meta?: Record<string, unknown>;
    meta?: Record<string, unknown>;
  };
  const meta = carrier?._meta ?? carrier?.meta;
  const p = meta?.["x402/payment"];
  return p && typeof p === "object" ? (p as Record<string, any>) : undefined;
}

function paymentNonce(payment: Record<string, any>): string | null {
  return payment?.payload?.authorization?.nonce ?? null;
}

function paymentPayer(payment: Record<string, any>): string | null {
  return payment?.payload?.authorization?.from ?? null;
}

export interface CheckToolDeps {
  gate: PaymentGate;
  records: RunRecordStore;
  /** Checker fetch implementation (tests inject a stub). */
  fetchFn?: FetchFn;
  /**
   * Full check runner override (tests use it to force a run failure and
   * prove no settlement occurs). Defaults to the real checker.
   */
  runCheck?: (prepared: PreparedCheck) => Promise<CheckReport>;
}

interface PendingRun {
  urls_checked: number;
  summary: CheckReport["summary"] | null;
}

/**
 * Build the check_citations handler plus the settlement hook that must be
 * wired into the payment gate. Usage:
 *
 *   const tool = createCheckTool({ records, fetchFn });
 *   const gate = await createPaymentGate(config, { onAfterSettlement: tool.onAfterSettlement, ... });
 *   tool.bindGate(gate);
 *   server.tool("check_citations", desc, schema, tool.handler);
 *
 * (The gate needs the hook; the hook needs the tool's pending-run stash;
 * bindGate closes the loop.)
 */
export function createCheckTool(deps: Omit<CheckToolDeps, "gate">) {
  const pending = new Map<string, PendingRun>();
  let gate: PaymentGate | null = null;

  const runCheck =
    deps.runCheck ??
    ((prepared: PreparedCheck) =>
      buildReport(prepared.source, prepared.urls, {
        timeoutSeconds: prepared.timeoutSeconds,
        fetchFn: deps.fetchFn,
      }));

  /** The checker handler the payment wrapper runs after a successful verify. */
  const checkerHandler = async (
    rawArgs: Record<string, unknown>,
    extra: unknown,
  ): Promise<ToolResult> => {
    const args = rawArgs as CheckCitationsArgs;
    const prepared = prepareCheck(args); // already screened; cannot fail
    const payment = paymentFrom((extra ?? {}) as ToolExtra);
    const nonce = payment ? paymentNonce(payment) : null;
    if (nonce) pending.set(nonce, { urls_checked: prepared.urls.length, summary: null });
    const report = await runCheck(prepared);
    if (nonce) {
      pending.set(nonce, {
        urls_checked: prepared.urls.length,
        summary: report.summary,
      });
    }
    return {
      content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
      structuredContent: report as unknown as Record<string, unknown>,
      isError: false,
    };
  };

  /**
   * Wrapper hook: fires after a successful settlement. Writes the §6 run
   * record — counts and the purchase reference (settlement tx + payer).
   * Never throws into the payment flow: a record failure must not fail a
   * completed, paid check.
   */
  const onAfterSettlement = async (context: {
    paymentPayload: Record<string, any>;
    settlement: {
      success: boolean;
      transaction?: string;
      network?: string;
      payer?: string;
      amount?: string;
    };
  }): Promise<void> => {
    try {
      const nonce = paymentNonce(context.paymentPayload);
      const entry = nonce ? pending.get(nonce) : undefined;
      if (nonce) pending.delete(nonce);
      const record: RunRecord = {
        id: newRunRecordId(),
        timestamp: new Date().toISOString(),
        tool: "check_citations",
        urls_checked: entry?.urls_checked ?? 0,
        summary: entry?.summary ?? {},
        payment: {
          settled: true,
          network: context.settlement.network ?? gate?.config.network ?? "",
          amount:
            context.settlement.amount ??
            (context.paymentPayload?.accepted?.amount as string) ??
            "",
          payer:
            context.settlement.payer ??
            paymentPayer(context.paymentPayload) ??
            null,
          transaction: context.settlement.transaction ?? null,
        },
      };
      await deps.records.put(record);
    } catch {
      /* bookkeeping must never break a settled check */
    }
  };

  const handler: ToolHandler = async (args, extra) => {
    // 1. SCREEN — limits and validation, before any payment step.
    let prepared: PreparedCheck;
    try {
      prepared = prepareCheck(args);
    } catch (err) {
      if (err instanceof CheckInputError) return errorResult(err.message);
      throw err;
    }
    if (!gate) {
      return errorResult(
        "The hosted endpoint is not configured for payments yet; no charge was made. The free self-hosted package is available: pip install citation-doctor.",
      );
    }

    // 2-4. GATE -> RUN -> SETTLE (the wrapper owns this ordering).
    const payment = paymentFrom(extra);
    const wrapped = gate.wrap(checkerHandler) as unknown as ToolHandler;

    // 5. RECORD (failure path) — a payment was attached and verified (the
    // checker ran: a pending entry exists) but the run did not settle.
    // The settlement hook removes the pending entry when it records the
    // settled run, so a leftover entry here means failure-before-settle.
    // (The wrapper rethrows checker failures, so this runs on both the
    // return and throw paths.)
    const recordFailureIfPending = async (): Promise<void> => {
      if (!payment || !gate) return;
      const nonce = paymentNonce(payment);
      const leftover = nonce ? pending.get(nonce) : undefined;
      if (!leftover) return;
      pending.delete(nonce as string);
      try {
        await deps.records.put({
          id: newRunRecordId(),
          timestamp: new Date().toISOString(),
          tool: "check_citations",
          urls_checked: leftover.urls_checked,
          summary: leftover.summary ?? {},
          payment: {
            settled: false,
            network: gate.config.network,
            amount: (payment.accepted?.amount as string) ?? "",
            payer: paymentPayer(payment),
            transaction: null,
          },
        });
      } catch {
        /* bookkeeping must never break the response */
      }
    };

    try {
      const result = await wrapped(args, extra);
      await recordFailureIfPending();
      return result;
    } catch (err) {
      await recordFailureIfPending();
      throw err;
    }
  };

  return {
    handler,
    onAfterSettlement,
    bindGate(g: PaymentGate): void {
      gate = g;
    },
    /** Test/diagnostic view of in-flight runs. */
    pendingCount: () => pending.size,
  };
}
