/**
 * x402 payment gate for the hosted check_citations tool.
 *
 * Implements Gate 12's adopted Route A exactly as the paper specifies:
 *   - remote MCP tool gated by x402, "exact" scheme, USDC on Base;
 *   - price exactly $2.00 per check;
 *   - settlement through a facilitator — the public x402.org facilitator
 *     on Base Sepolia (test), the CDP Facilitator on Base mainnet
 *     (production), authenticated with the house CDP API key;
 *   - ORDERING: verify -> run -> settle. This is not left to chance: the
 *     @x402/mcp payment wrapper, combined with the ExactEvmScheme's
 *     default EIP-3009 "authorization" payment flow (see @x402/core's
 *     PAYMENT_FLOWS table: verifyBeforeHandler=true,
 *     settleBeforeHandler=false, settleAfterHandler=true), verifies the
 *     payment, runs the tool handler, and settles ONLY when the handler
 *     returns a non-error result. A check that fails to run is therefore
 *     never settled — there is no charge to refund (terms §5's strongest
 *     form). Limits are enforced even earlier, before the wrapper is
 *     invoked at all (see tool.ts).
 *
 * The 402 challenge carries the Bazaar discovery extension so the tool is
 * catalog-discoverable (Gate 12 paper §4.3).
 */

import {
  HTTPFacilitatorClient,
  x402ResourceServer,
  type FacilitatorClient,
} from "@x402/core/server";
import type { Network, PaymentRequirements } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import {
  createPaymentWrapper,
  type PaymentWrapperConfig,
} from "@x402/mcp";
import {
  bazaarResourceServerExtension,
  declareDiscoveryExtension,
} from "@x402/extensions/bazaar";
import { createCdpFacilitatorClient } from "./cdp";

export const PRICE_USD = "$2.00";
export const TOOL_NAME = "check_citations";
export const TOOL_RESOURCE_URL = `mcp://tool/${TOOL_NAME}`;

export type X402NetworkName = "base" | "base-sepolia";

export interface X402Config {
  networkName: X402NetworkName;
  /** CAIP-2 network id, e.g. "eip155:8453" (Base) / "eip155:84532" (Base Sepolia). */
  network: Network;
  /** Address that receives USDC. From Worker secrets — never hardcoded. */
  payTo: string;
  /** Facilitator override (testnet default: https://x402.org/facilitator). */
  facilitatorUrl?: string;
  /** CDP credentials (mainnet facilitator). From Worker secrets. */
  cdpApiKeyId?: string;
  cdpApiKeySecret?: string;
}

export interface EnvWithX402 {
  X402_NETWORK?: string;
  X402_FACILITATOR_URL?: string;
  PAY_TO_ADDRESS?: string;
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
}

const NETWORKS: Record<X402NetworkName, Network> = {
  base: "eip155:8453",
  "base-sepolia": "eip155:84532",
};

export function x402ConfigFromEnv(env: EnvWithX402): X402Config {
  const networkName = (env.X402_NETWORK ?? "base-sepolia") as X402NetworkName;
  if (networkName !== "base" && networkName !== "base-sepolia") {
    throw new Error(
      `X402_NETWORK must be "base" or "base-sepolia" (got ${JSON.stringify(env.X402_NETWORK)})`,
    );
  }
  const payTo = (env.PAY_TO_ADDRESS ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) {
    throw new Error(
      "PAY_TO_ADDRESS is not set to a valid EVM address. Set it as a Worker secret (wrangler secret put PAY_TO_ADDRESS) — see README-DEPLOY.md.",
    );
  }
  return {
    networkName,
    network: NETWORKS[networkName],
    payTo,
    facilitatorUrl: env.X402_FACILITATOR_URL,
    cdpApiKeyId: env.CDP_API_KEY_ID,
    cdpApiKeySecret: env.CDP_API_KEY_SECRET,
  };
}

async function defaultFacilitatorClient(
  config: X402Config,
): Promise<FacilitatorClient> {
  if (config.networkName === "base") {
    if (!config.cdpApiKeyId || !config.cdpApiKeySecret) {
      throw new Error(
        "Mainnet (X402_NETWORK=base) requires CDP_API_KEY_ID and CDP_API_KEY_SECRET Worker secrets for the CDP Facilitator — see README-DEPLOY.md.",
      );
    }
    // Hand-rolled CDP facilitator client (src/cdp.ts): the CDP SDK's
    // facilitator is just an HTTPFacilitatorClient + JWT auth headers,
    // but the SDK bundle drags in megabytes of wallet/Solana libraries
    // that pushed the Worker past the free-plan 1 MiB gzipped limit.
    return createCdpFacilitatorClient({
      apiKeyId: config.cdpApiKeyId,
      apiKeySecret: config.cdpApiKeySecret,
    });
  }
  return new HTTPFacilitatorClient({
    url: config.facilitatorUrl ?? "https://x402.org/facilitator",
  });
}

export interface PaymentGateDeps {
  /** Inject a facilitator client (tests use a fake; production uses CDP / x402.org). */
  facilitatorClient?: FacilitatorClient;
  /** Called by the wrapper after a successful settlement. */
  onAfterSettlement?: NonNullable<
    PaymentWrapperConfig["hooks"]
  >["onAfterSettlement"];
}

export interface PaymentGate {
  config: X402Config;
  resourceServer: x402ResourceServer;
  accepts: PaymentRequirements[];
  /** Wrap a checker handler with verify -> run -> settle payment gating. */
  wrap: ReturnType<typeof createPaymentWrapper>;
}

/** The tool's input schema, shared by tools/list and the Bazaar extension. */
export const CHECK_CITATIONS_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  oneOf: [
    { required: ["document_text"] },
    { required: ["document_path"] },
    { required: ["urls"] },
  ],
  properties: {
    document_text: {
      type: "string",
      description:
        "Full text of the document to scan; every http/https URL in it is extracted and checked.",
    },
    document_path: {
      type: "string",
      description:
        "Path to a markdown/text file to scan for URLs. (Self-hosted package only — the hosted endpoint cannot read caller files and rejects this with instructions to send document_text.)",
    },
    urls: {
      type: "array",
      items: { type: "string", format: "uri" },
      description: "An explicit list of URLs to check.",
    },
    timeout_seconds: {
      type: "integer",
      default: 12,
      description: "Per-request timeout in seconds.",
    },
  },
} as const;

export async function createPaymentGate(
  config: X402Config,
  deps: PaymentGateDeps = {},
): Promise<PaymentGate> {
  const facilitatorClient =
    deps.facilitatorClient ?? (await defaultFacilitatorClient(config));

  const resourceServer = new x402ResourceServer(facilitatorClient);
  resourceServer.register(config.network, new ExactEvmScheme());
  resourceServer.registerExtension(bazaarResourceServerExtension);
  await resourceServer.initialize();

  const accepts = await resourceServer.buildPaymentRequirements({
    scheme: "exact",
    network: config.network,
    payTo: config.payTo,
    price: PRICE_USD,
    // EIP-712 domain parameters for USDC (per the CDP seller example).
    extra: { name: "USDC", version: "2" },
  });

  const wrap = createPaymentWrapper(resourceServer, {
    accepts,
    resource: {
      url: TOOL_RESOURCE_URL,
      description:
        "Citation Doctor hosted check: verify every URL in a document — live / moved / dead / blocked / unreachable — $2.00 per check, paid per call in USDC via x402. Settlement happens only when the check runs.",
      mimeType: "application/json",
      serviceName: "Citation Doctor (The Widget Shop)",
      tags: ["citation-checker", "link-checker", "url-checker", "mcp"],
    },
    extensions: declareDiscoveryExtension({
      toolName: TOOL_NAME,
      description:
        "Check every URL in a document and classify each live / moved / dead / blocked / unreachable.",
      transport: "streamable-http",
      inputSchema: CHECK_CITATIONS_INPUT_SCHEMA as unknown as Record<
        string,
        unknown
      >,
      example: {
        urls: ["https://example.com/", "https://example.com/no-such-page"],
      },
    }),
    hooks: deps.onAfterSettlement
      ? { onAfterSettlement: deps.onAfterSettlement }
      : undefined,
  });

  return { config, resourceServer, accepts, wrap };
}
