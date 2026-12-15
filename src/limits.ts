/**
 * Input preparation and the listing's L-4 limits for the hosted endpoint.
 *
 * Listing L-4 (Gate 12 paper §6.2): "Limits: one check covers one document
 * or URL list of up to 40 URLs and 1 MB of text. A submission over the
 * limit does not run and is not charged."
 *
 * The 40-URL cap comes from the platform: Workers Free allows 50
 * subrequests per invocation; a check is ~1 subrequest per URL (plus
 * occasional HEAD->GET retries and redirect hops), so 40 leaves headroom.
 *
 * Enforcement point: prepareCheck() runs BEFORE any payment step in the
 * tool handler (see tool.ts). An over-limit submission is rejected with a
 * plain tool error — the payment payload, if one was attached, is never
 * verified and never settled, so the buyer is not charged.
 */

import { extractUrlsFromText } from "./checker";

export const MAX_URLS_PER_CHECK = 40;
/** 1 MB of text, read as 1 MiB of UTF-8 bytes. */
export const MAX_DOCUMENT_BYTES = 1_048_576;

export class CheckInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckInputError";
  }
}

export interface CheckCitationsArgs {
  document_text?: string;
  document_path?: string;
  urls?: string[];
  timeout_seconds?: number;
}

export interface PreparedCheck {
  urls: string[];
  source: string;
  timeoutSeconds: number;
}

const encoder = new TextEncoder();

/**
 * Validate tool arguments and resolve them to the URL list to check.
 * Mirrors the Python MCP wrapper's validation (exactly one input source;
 * timeout an integer 1..120, default 12), with two hosted differences:
 *  - document_path is rejected: the hosted endpoint has no filesystem and
 *    cannot read a path on the caller's machine. Send document_text.
 *  - the L-4 limits above are enforced.
 * Throws CheckInputError with a buyer-readable message.
 */
export function prepareCheck(args: CheckCitationsArgs): PreparedCheck {
  const sources = (["document_text", "document_path", "urls"] as const).filter(
    (k) => args[k] !== undefined && args[k] !== null,
  );
  if (sources.length !== 1) {
    throw new CheckInputError(
      "provide exactly one of document_text, document_path, or urls",
    );
  }

  const timeout = args.timeout_seconds ?? 12;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120) {
    throw new CheckInputError("timeout_seconds must be an integer from 1 to 120");
  }

  let urls: string[];
  let source: string;
  const kind = sources[0];
  if (kind === "document_path") {
    throw new CheckInputError(
      "document_path is not available on the hosted endpoint (it cannot read files on your machine). Send the document's full text as document_text instead.",
    );
  } else if (kind === "document_text") {
    const text = args.document_text;
    if (typeof text !== "string") {
      throw new CheckInputError("document_text must be a string");
    }
    if (encoder.encode(text).length > MAX_DOCUMENT_BYTES) {
      throw new CheckInputError(
        `document exceeds the hosted limit of 1 MB of text (${MAX_DOCUMENT_BYTES} bytes). Split the document, or use the free self-hosted package (pip install citation-doctor), which has no size limit.`,
      );
    }
    urls = extractUrlsFromText(text);
    source = "document_text";
  } else {
    const list = args.urls;
    if (!Array.isArray(list)) {
      throw new CheckInputError("urls must be an array of URL strings");
    }
    // Python MCP wrapper parity: keep only http/https strings, dedupe, sort.
    urls = [
      ...new Set(
        list.filter(
          (u): u is string =>
            typeof u === "string" &&
            (u.startsWith("http://") || u.startsWith("https://")),
        ),
      ),
    ].sort();
    source = "urls";
  }

  if (urls.length > MAX_URLS_PER_CHECK) {
    throw new CheckInputError(
      `this check covers ${urls.length} unique URLs; the hosted limit is ${MAX_URLS_PER_CHECK} URLs per check. Split the document or list, or use the free self-hosted package (pip install citation-doctor), which has no URL-count limit.`,
    );
  }

  return { urls, source, timeoutSeconds: timeout };
}
