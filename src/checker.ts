/**
 * Citation Doctor — checker core, TypeScript port.
 *
 * Faithful port of the verified Python implementation
 * (citation-doctor-repo/citation_doctor.py, v1.0). The taxonomy and failure
 * behavior are the product:
 *
 *   live        resolves at the cited address (HTTP 2xx final)
 *   moved       resolves, but at a different final URL (final_url reported)
 *   dead        the server says the page is gone (HTTP 404 / 410)
 *   blocked     the server refused the check (HTTP 401 / 403 / 429) —
 *               the page may exist; this tool could not verify it
 *   unreachable the check could not complete (DNS, timeout, TLS, other
 *               HTTP errors) — never counted as live
 *
 * Failure behavior (binding, same as the Python): an incomplete check is
 * reported as blocked or unreachable, NEVER as live. Blocked is not dead;
 * unreachable is not dead.
 *
 * Method behavior mirrors urllib in the Python original: HEAD first; one
 * GET retry when HEAD is refused with 403/405/501 or fails at the network
 * level; redirects followed; the verdict is taken from the FINAL status
 * after redirects.
 */

export const CHECKER_VERSION = "1.0";

export type Verdict = "live" | "moved" | "dead" | "blocked" | "unreachable";

export interface UrlResult {
  url: string;
  status: number | null;
  verdict: Verdict;
  final_url: string | null;
  error?: string;
}

export interface CheckReport {
  tool: "check_citations";
  version: string;
  source: string;
  urls_checked: number;
  summary: Partial<Record<Verdict, number>>;
  results: UrlResult[];
}

const URL_RE = /https?:\/\/[^\s)\]<>"'`]+/g;
const USER_AGENT = "CitationDoctor/1.0 (+agent citation checker)";
const DEAD_CODES = new Set([404, 410]);
const BLOCKED_CODES = new Set([401, 403, 429]);
// Servers that refuse HEAD get one GET retry for these codes (Python parity).
const HEAD_RETRY_CODES = new Set([403, 405, 501]);
const DEFAULT_TIMEOUT_SECONDS = 12;

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/** Strip trailing sentence punctuation captured by the regex (Python parity). */
export function cleanUrl(url: string): string {
  return url.replace(/[.,;:!]+$/, "");
}

export function extractUrlsFromText(text: string): string[] {
  const found = text.match(URL_RE) ?? [];
  return [...new Set(found.map(cleanUrl))].sort();
}

function stripTrailingSlashes(u: string): string {
  return u.replace(/\/+$/, "");
}

function verdictForErrorStatus(code: number): Verdict {
  if (DEAD_CODES.has(code)) return "dead";
  if (BLOCKED_CODES.has(code)) return "blocked";
  // Any other HTTP error means we could not verify the page.
  return "unreachable";
}

async function attempt(
  url: string,
  method: "HEAD" | "GET",
  timeoutSeconds: number,
  fetchFn: FetchFn,
): Promise<Response> {
  return fetchFn(url, {
    method,
    redirect: "follow",
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(timeoutSeconds * 1000),
  });
}

/**
 * Check one URL. Never throws: failure becomes a verdict (Python parity).
 * `fetchFn` is injectable for tests; in the Worker it is global fetch.
 */
export async function checkUrl(
  url: string,
  timeoutSeconds: number = DEFAULT_TIMEOUT_SECONDS,
  fetchFn: FetchFn = fetch,
): Promise<UrlResult> {
  for (const method of ["HEAD", "GET"] as const) {
    let resp: Response;
    try {
      resp = await attempt(url, method, timeoutSeconds, fetchFn);
    } catch (err) {
      // Network-level failure (DNS, TLS, timeout, connection reset).
      if (method === "HEAD") continue; // one GET retry, as urllib-driven code does
      return {
        url,
        status: null,
        verdict: "unreachable",
        final_url: null,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 160),
      };
    }
    // fetch() resolves for every HTTP status; urllib raises for non-2xx.
    // Mirror urllib: only a 2xx final status is a successful resolution.
    if (resp.status >= 200 && resp.status < 300) {
      const finalUrl = resp.url || url;
      const moved = stripTrailingSlashes(finalUrl) !== stripTrailingSlashes(url);
      return {
        url,
        status: resp.status,
        verdict: moved ? "moved" : "live",
        final_url: moved ? finalUrl : null,
      };
    }
    const code = resp.status;
    // Drain/cancel the body so the connection is released promptly.
    try {
      await resp.body?.cancel();
    } catch {
      /* ignore */
    }
    if (method === "HEAD" && HEAD_RETRY_CODES.has(code)) {
      continue; // some servers refuse HEAD; retry as GET
    }
    return { url, status: code, verdict: verdictForErrorStatus(code), final_url: null };
  }
  return { url, status: null, verdict: "unreachable", final_url: null };
}

export interface BuildReportOptions {
  timeoutSeconds?: number;
  fetchFn?: FetchFn;
  /** Max simultaneous in-flight URL checks (Python used a pool of 8). */
  concurrency?: number;
}

export async function buildReport(
  source: string,
  urls: string[],
  options: BuildReportOptions = {},
): Promise<CheckReport> {
  const timeout = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const fetchFn = options.fetchFn ?? fetch;
  const concurrency = options.concurrency ?? 8;

  const results: UrlResult[] = new Array(urls.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < urls.length) {
      const i = next++;
      results[i] = await checkUrl(urls[i], timeout, fetchFn);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, urls.length) }, () => worker()),
  );

  results.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  const summary: Partial<Record<Verdict, number>> = {};
  for (const r of results) {
    summary[r.verdict] = (summary[r.verdict] ?? 0) + 1;
  }
  return {
    tool: "check_citations",
    version: CHECKER_VERSION,
    source,
    urls_checked: urls.length,
    summary,
    results,
  };
}
