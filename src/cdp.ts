/**
 * Minimal CDP Facilitator client — a hand-rolled replacement for
 * `@coinbase/cdp-sdk/x402`'s createCdpFacilitatorClient.
 *
 * Why this exists: the CDP SDK statically drags in the full Coinbase
 * wallet stack (Solana kits, axios, viem, …) — megabytes of bundle for
 * what is, on inspection of the SDK source, a very small behavior:
 *
 *   new HTTPFacilitatorClient({
 *     url: "https://api.cdp.coinbase.com/platform/v2/x402",
 *     createAuthHeaders: () => per-endpoint CDP JWT bearer headers,
 *   })
 *
 * This module reproduces exactly that behavior (same base URL, same
 * /verify + /settle + /supported endpoints via @x402/core's
 * HTTPFacilitatorClient, same JWT shape) with nothing but WebCrypto:
 *
 *   JWT header:  { alg: "EdDSA" | "ES256", kid: <apiKeyId>,
 *                  typ: "JWT", nonce: <16 random bytes, hex> }
 *   JWT claims:  { sub: <apiKeyId>, iss: "cdp",
 *                  uris: ["<METHOD> <host><path>"],
 *                  iat, nbf, exp = iat + 120 }
 *
 * Key formats (mirroring the CDP SDK's generateJwt):
 *   - Ed25519: CDP_API_KEY_SECRET is base64 of 64 bytes
 *     (32-byte seed || 32-byte public key) → EdDSA.
 *   - EC:      CDP_API_KEY_SECRET is a PEM PKCS8 P-256 private key
 *     ("-----BEGIN PRIVATE KEY-----…") → ES256.
 *
 * WebCrypto notes: ECDSA signatures from crypto.subtle are already in
 * the raw r||s (IEEE P1363) form JOSE requires; Ed25519 keys are
 * imported as JWK (kty OKP) built from the seed/public-key halves,
 * exactly as the SDK builds them for jose.
 */

import { HTTPFacilitatorClient } from "@x402/core/server";

/** CDP facilitator base URL (same constant the CDP SDK exports). */
export const CDP_FACILITATOR_URL =
  "https://api.cdp.coinbase.com/platform/v2/x402";

const JWT_LIFETIME_SECONDS = 120;

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function base64Decode(text: string): Uint8Array {
  const binary = atob(text.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  return base64Decode(body);
}

function randomNonceHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface SigningKey {
  alg: "EdDSA" | "ES256";
  key: CryptoKey;
}

/**
 * Import a CDP API key secret as a WebCrypto signing key.
 * PEM input → EC P-256 (ES256); base64 64-byte input → Ed25519 (EdDSA).
 */
async function importSigningKey(apiKeySecret: string): Promise<SigningKey> {
  const secret = apiKeySecret.trim();
  if (secret.startsWith("-----BEGIN")) {
    try {
      const key = await crypto.subtle.importKey(
        "pkcs8",
        pemToDer(secret) as BufferSource,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      return { alg: "ES256", key };
    } catch (error) {
      throw new Error(`Failed to import EC CDP API key secret: ${error}`);
    }
  }
  let decoded: Uint8Array;
  try {
    decoded = base64Decode(secret);
  } catch {
    decoded = new Uint8Array(0);
  }
  if (decoded.length === 64) {
    const seed = decoded.subarray(0, 32);
    const publicKey = decoded.subarray(32);
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        {
          kty: "OKP",
          crv: "Ed25519",
          d: base64UrlEncode(seed),
          x: base64UrlEncode(publicKey),
        },
        { name: "Ed25519" },
        false,
        ["sign"],
      );
      return { alg: "EdDSA", key };
    } catch (error) {
      throw new Error(`Failed to import Ed25519 CDP API key secret: ${error}`);
    }
  }
  throw new Error(
    "Invalid CDP API key secret format — must be either a PEM EC key or a base64 Ed25519 key",
  );
}

export interface GenerateCdpJwtOptions {
  apiKeyId: string;
  apiKeySecret: string;
  requestMethod: string;
  requestHost: string;
  requestPath: string;
  /** Seconds until expiry. Defaults to 120, as in the CDP SDK. */
  expiresIn?: number;
}

/**
 * Generate a CDP JWT for one REST request, byte-for-byte the same
 * claims/header shape the CDP SDK's generateJwt produces.
 */
export async function generateCdpJwt(
  options: GenerateCdpJwtOptions,
): Promise<string> {
  if (!options.apiKeyId) throw new Error("Key name is required");
  if (!options.apiKeySecret) throw new Error("Private key is required");

  const { alg, key } = await importSigningKey(options.apiKeySecret);
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = options.expiresIn || JWT_LIFETIME_SECONDS;

  const header = {
    alg,
    kid: options.apiKeyId,
    typ: "JWT",
    nonce: randomNonceHex(),
  };
  const claims = {
    sub: options.apiKeyId,
    iss: "cdp",
    uris: [
      `${options.requestMethod} ${options.requestHost}${options.requestPath}`,
    ],
    iat: now,
    nbf: now,
    exp: now + expiresIn,
  };

  const encoder = new TextEncoder();
  const signingInput = `${base64UrlEncode(encoder.encode(JSON.stringify(header)))}.${base64UrlEncode(encoder.encode(JSON.stringify(claims)))}`;
  const signature = await crypto.subtle.sign(
    alg === "ES256"
      ? { name: "ECDSA", hash: "SHA-256" }
      : { name: "Ed25519" },
    key,
    encoder.encode(signingInput) as BufferSource,
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export interface CdpFacilitatorCredentials {
  apiKeyId: string;
  apiKeySecret: string;
  /** Facilitator base URL override (defaults to CDP_FACILITATOR_URL). */
  baseUrl?: string;
}

/**
 * Drop-in replacement for the CDP SDK's createCdpFacilitatorClient:
 * an HTTPFacilitatorClient pointed at the CDP facilitator, with a
 * createAuthHeaders callback that mints one JWT per endpoint
 * (verify/settle are POST; supported is GET), exactly as the SDK does.
 */
export function createCdpFacilitatorClient(
  credentials: CdpFacilitatorCredentials,
): HTTPFacilitatorClient {
  const baseUrl = credentials.baseUrl ?? CDP_FACILITATOR_URL;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(
      `Invalid facilitator baseUrl "${baseUrl}": must be a valid URL (e.g. "https://api.cdp.coinbase.com/platform/v2/x402").`,
    );
  }
  const basePath = parsed.pathname.replace(/\/$/, "");
  const host = parsed.host;
  const paths = {
    verify: `${basePath}/verify`,
    settle: `${basePath}/settle`,
    supported: `${basePath}/supported`,
  };

  const authHeadersFor = async (
    path: string,
    method: string,
  ): Promise<Record<string, string>> => {
    const jwt = await generateCdpJwt({
      apiKeyId: credentials.apiKeyId,
      apiKeySecret: credentials.apiKeySecret,
      requestMethod: method,
      requestHost: host,
      requestPath: path,
    });
    return {
      Authorization: "Bearer " + jwt,
      "Correlation-Context":
        "sdkLanguage=typescript,source=citation-doctor-hosted,sourceVersion=0.2.0",
    };
  };

  return new HTTPFacilitatorClient({
    url: baseUrl,
    createAuthHeaders: async () => {
      const [verify, settle, supported] = await Promise.all([
        authHeadersFor(paths.verify, "POST"),
        authHeadersFor(paths.settle, "POST"),
        authHeadersFor(paths.supported, "GET"),
      ]);
      return { verify, settle, supported };
    },
  });
}
