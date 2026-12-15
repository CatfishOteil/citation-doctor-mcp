/**
 * Citation Doctor — hosted endpoint (Cloudflare Worker).
 *
 * A remote MCP server (Streamable HTTP) on a house domain:
 *   POST /mcp          the MCP endpoint (tools/call, tools/list, ...)
 *   GET  /             service info (JSON)
 *   GET  /health       liveness
 *
 * Tools:
 *   check_citations    PAID — $2.00 per check in USDC via x402 (Base /
 *                      CDP Facilitator in production; Base Sepolia /
 *                      x402.org facilitator in test). Verify -> run ->
 *                      settle: a check that fails to run is never charged.
 *   get_listing        FREE — the listing metadata for this endpoint.
 *
 * Transport: the MCP SDK v2 stateless createMcpHandler (@modelcontext-
 * protocol/server), the handler the Gate 12 paper's Agents-SDK route
 * re-exports. (The `agents` package itself is deliberately not a
 * dependency; this is the same handler, one less layer.) The
 * wrangler.toml [alias] block pins zod to its CJS builds — with this
 * dependency graph, a mixed ESM/CJS zod bundle dies at startup under
 * workerd ("ZodLazy is not a constructor"); see wrangler.toml. Run
 * records go to the RUN_RECORDS KV namespace (counts + purchase
 * reference only — see records.ts).
 */

import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";

import { MAX_DOCUMENT_BYTES, MAX_URLS_PER_CHECK } from "./limits";
import { KvRunRecordStore, MemoryRunRecordStore } from "./records";
import { createCheckTool } from "./tool";
import {
  createPaymentGate,
  x402ConfigFromEnv,
  type PaymentGate,
} from "./payment";

export interface Env {
  RUN_RECORDS?: KVNamespace;
  X402_NETWORK?: string;
  X402_FACILITATOR_URL?: string;
  PAY_TO_ADDRESS?: string;
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  /** Public base URL of this endpoint, e.g. https://mcp.twodollarshelf.com */
  ENDPOINT_PUBLIC_URL?: string;
}

const SERVER_NAME = "citation-doctor";
const SERVER_VERSION = "0.2.0";
const DEFAULT_ENDPOINT = "https://mcp.twodollarshelf.com/mcp";

const CHECK_CITATIONS_DESCRIPTION =
  "Check every URL, link, and citation in a document before you deliver it. " +
  "Use this tool when you are about to send, publish, or hand over a document, " +
  "report, draft, or reference list and need to verify that its citations " +
  "resolve: checking links in a document, verifying references, finding dead " +
  "links and broken URLs, and catching hallucinated or invented citations " +
  "before your human clicks a 404. It extracts every http/https URL from a " +
  "markdown or text document (or takes an explicit list of URLs), requests " +
  "each one, and returns a per-URL verdict — live, moved (with the final URL " +
  "to cite instead), dead, blocked, or unreachable — plus summary counts, in " +
  "one call. Hosted price: $2.00 per check, paid per call in USDC via the " +
  "x402 protocol; the payment settles only when the check runs — a check " +
  "that fails to run is not charged. Limits: up to 40 URLs and 1 MB of text " +
  "per check; an over-limit submission does not run and is not charged. " +
  "Do NOT use it to fetch, read, summarize, or search the content of a page. " +
  "Do NOT use it to classify why a site is blocking you. Parameters: provide " +
  "exactly one of document_text or urls (document_path works only in the " +
  "free self-hosted package). It checks whether URLs resolve, not whether " +
  "a page's content supports the claim citing it; blocked means the server " +
  "refused the check and the page may still exist; a check that cannot " +
  "complete is reported as blocked or unreachable, never as live.";

const checkCitationsSchema = z.object({
  document_text: z
    .string()
    .optional()
    .describe(
      "Full text of the document to scan; every http/https URL in it is extracted and checked.",
    ),
  document_path: z
    .string()
    .optional()
    .describe(
      "Path to a markdown/text file to scan for URLs. Self-hosted package only; the hosted endpoint rejects this and asks for document_text.",
    ),
  urls: z
    .array(z.string())
    .optional()
    .describe("An explicit list of URLs to check."),
  timeout_seconds: z
    .number()
    .optional()
    .describe("Per-request timeout in seconds (default 12, max 120)."),
});

export interface ServerDeps {
  /**
   * Inject a payment-gate factory (tests). It receives the tool's
   * settlement hook, exactly as the production path wires it; default
   * builds the gate from env.
   */
  gateFactory?: (hooks: {
    onAfterSettlement: ReturnType<
      typeof createCheckTool
    >["onAfterSettlement"];
  }) => Promise<PaymentGate>;
  /** Inject a run-record store (tests); default KV (or memory if unbound). */
  records?: KvRunRecordStore | MemoryRunRecordStore;
  fetchFn?: typeof fetch;
}

/**
 * Build a fresh McpServer for one request (the stateless handler pattern).
 * The payment gate is created lazily on the first paid-tool call and then
 * cached per server instance; gate construction failures surface as an
 * honest tool error on check_citations and never affect get_listing.
 */
export function buildMcpServer(env: Env, deps: ServerDeps = {}): McpServer {
  const records =
    deps.records ??
    (env.RUN_RECORDS
      ? new KvRunRecordStore(env.RUN_RECORDS)
      : new MemoryRunRecordStore());

  const tool = createCheckTool({ records, fetchFn: deps.fetchFn });

  let gatePromise: Promise<PaymentGate> | null = null;
  const ensureGate = (): Promise<PaymentGate> => {
    gatePromise ??= (
      deps.gateFactory
        ? deps.gateFactory({ onAfterSettlement: tool.onAfterSettlement })
        : createPaymentGate(x402ConfigFromEnv(env), {
            onAfterSettlement: tool.onAfterSettlement,
          })
    ).then((gate) => {
      tool.bindGate(gate);
      return gate;
    });
    return gatePromise;
  };

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "check_citations",
    { description: CHECK_CITATIONS_DESCRIPTION, inputSchema: checkCitationsSchema },
    async (args, ctx) => {
      try {
        await ensureGate();
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: `The hosted endpoint's payment gate is not available (${err instanceof Error ? err.message : String(err)}). No charge was made. The free self-hosted package is available: pip install citation-doctor.`,
            },
          ],
          isError: true,
        };
      }
      // The x402 payment payload travels in the request _meta. SDK v2
      // surfaces it at ctx.mcpReq._meta (ctx._meta on older shapes).
      // Forward exactly that.
      const c = ctx as unknown as {
        mcpReq?: { _meta?: Record<string, unknown> };
        _meta?: Record<string, unknown>;
      };
      return tool.handler(args, { _meta: c.mcpReq?._meta ?? c._meta });
    },
  );

  server.registerTool(
    "get_listing",
    {
      description:
        "Free. Returns the Citation Doctor listing: what the hosted check does, its price and payment protocol, its limits, and the free self-hosted alternative.",
      inputSchema: z.object({}),
    },
    async () => {
      const listing = {
        name: "check_citations",
        human_label: "Citation Doctor",
        shop: "The Widget Shop",
        description:
          "Hosted citation check: every URL in a document classified live / moved / dead / blocked / unreachable, with summary counts.",
        hosted_tier: {
          status: "live",
          endpoint: env.ENDPOINT_PUBLIC_URL ?? DEFAULT_ENDPOINT,
          price: "$2.00 per document check",
          payment: {
            protocol: "x402",
            network: env.X402_NETWORK ?? "base-sepolia",
            asset: "USDC",
            settlement: "settles only when the check runs",
          },
          limits: {
            max_urls_per_check: MAX_URLS_PER_CHECK,
            max_document_bytes: MAX_DOCUMENT_BYTES,
            over_limit:
              "does not run and is not charged",
          },
        },
        free_tier:
          "Self-hosted package, no API key, no account: pip install citation-doctor (stdio MCP server + CLI). No size limits.",
        failure_behavior:
          "Incomplete checks are reported as blocked/unreachable, never counted as live. HTTP 404/410 = dead; HTTP 401/403/429 = blocked (wall, not a corpse).",
        support: "hello@associationsteward.com",
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(listing, null, 2) }],
        structuredContent: listing,
        isError: false,
      };
    },
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      // The SDK v2 handler's factory receives a request context, not the
      // Worker env — so the handler is created per request, closing over
      // this request's env. (The handler is stateless; creation is cheap
      // closures, and the legacy serving leg builds a fresh server per
      // request by design.)
      void ctx;
      const mcpHandler = createMcpHandler(
        (() => buildMcpServer(env)) as Parameters<typeof createMcpHandler>[0],
      );
      return mcpHandler.fetch(request);
    }
    if (url.pathname === "/" || url.pathname === "/health") {
      return Response.json({
        service: "citation-doctor-hosted",
        version: SERVER_VERSION,
        status: "ok",
        mcp_endpoint: "/mcp",
        tools: ["check_citations (paid, x402, $2.00)", "get_listing (free)"],
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
