import https from "node:https";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";

// The target URL for the external API.
const EXTERNAL_API_URL = "https://bidplus.gem.gov.in/search-bids";
const CSRF_TOKEN = "1dbd23a8cf0acfcc1a455387d55f3670";
const REQUEST_TIMEOUT_MS = 15_000;
const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 200;

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);

const gemAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 1,
});

const searchParametersSchema = z.object({
  searchType: z.string().min(1),
  ministry: z.string(),
  buyerState: z.string(),
  organization: z.string().min(1),
  department: z.string(),
  bidEndFromMin: z.string(),
  bidEndToMin: z.string(),
  page: z.number().int().positive(),
  rows: z.number().int().positive().max(100).optional(),
});

interface BidResponse {
  status: number;
  code: number;
  message: string;
  response: {
    response: {
      numFound: number;
      start: number;
      numFoundExact: boolean;
      docs: Record<string, unknown>[];
    };
  };
  current_page: number;
}

interface HttpResult {
  status: number;
  body: string;
}

interface CacheEntry {
  data: BidResponse;
  expiresAt: number;
}

class UpstreamHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly payload: Record<string, unknown>,
  ) {
    super(
      typeof payload.message === "string"
        ? payload.message
        : "Upstream request failed",
    );
  }
}

const responseCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<BidResponse>>();

function getCachedResponse(key: string): BidResponse | null {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCachedResponse(key: string, data: BidResponse) {
  if (responseCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey !== undefined) {
      responseCache.delete(oldestKey);
    }
  }
  responseCache.set(key, {
    data,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

async function decodeResponseBody(
  buffer: Buffer,
  contentEncoding: string | undefined,
): Promise<string> {
  const encoding = contentEncoding?.toLowerCase().trim();
  if (encoding === "gzip") {
    return (await gunzip(buffer)).toString("utf8");
  }
  if (encoding === "deflate") {
    return (await inflate(buffer)).toString("utf8");
  }
  return buffer.toString("utf8");
}

/**
 * Sends a POST request using node:https instead of global fetch (undici),
 * because bidplus.gem.gov.in closes sockets from undici while accepting node:https.
 */
function postExternalForm(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: "POST",
        agent: gemAgent,
        headers: {
          ...headers,
          "Content-Length": String(Buffer.byteLength(body)),
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const rawBuffer = Buffer.concat(chunks);
          void decodeResponseBody(rawBuffer, res.headers["content-encoding"])
            .then((decoded) => {
              resolve({
                status: res.statusCode ?? 500,
                body: decoded,
              });
            })
            .catch(reject);
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(
        new Error(`Upstream request timed out after ${REQUEST_TIMEOUT_MS}ms`),
      );
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function fetchFromGeM(
  searchParams: z.infer<typeof searchParametersSchema>,
  csrfToken: string,
  clientUserAgent: string | null,
): Promise<BidResponse> {
  const encodedJsonString = encodeURIComponent(JSON.stringify(searchParams));
  const externalRequestBody = `payload=${encodedJsonString}&csrf_bd_gem_nk=${encodeURIComponent(csrfToken)}`;

  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    "X-Requested-With": "XMLHttpRequest",
    ...(clientUserAgent ? { "User-Agent": clientUserAgent } : {}),
    Origin: "https://bidplus.gem.gov.in",
    Referer: "https://bidplus.gem.gov.in/advance-search",
    Accept: "application/json, text/javascript, */*; q=0.01",
    "Accept-Encoding": "gzip, deflate",
    Cookie: `csrf_gem_cookie=${csrfToken};`,
  };

  const externalResponse = await postExternalForm(
    EXTERNAL_API_URL,
    headers,
    externalRequestBody,
  );

  if (externalResponse.status < 200 || externalResponse.status >= 300) {
    throw new UpstreamHttpError(externalResponse.status, {
      message: "External API request failed",
      error: externalResponse.body,
    });
  }

  let data: BidResponse;
  try {
    data = JSON.parse(externalResponse.body) as BidResponse;
  } catch {
    throw new UpstreamHttpError(502, {
      message:
        "GeM returned a non-JSON response (session/CSRF token may have expired).",
      error: externalResponse.body.slice(0, 300),
    });
  }

  return data;
}

export async function POST(req: NextRequest) {
  try {
    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json(
        { message: "Invalid JSON request body." },
        { status: 400 },
      );
    }

    const parsed = searchParametersSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        {
          message: "Invalid search parameters.",
          issues: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    const cacheKey = JSON.stringify(parsed.data);
    const bypassCache = req.headers.get("x-bypass-cache") === "1";

    if (!bypassCache) {
      const cached = getCachedResponse(cacheKey);
      if (cached) {
        return NextResponse.json(cached, {
          headers: { "X-Cache": "HIT" },
        });
      }
    }

    let pending = !bypassCache ? inFlightRequests.get(cacheKey) : undefined;
    if (!pending) {
      pending = fetchFromGeM(
        parsed.data,
        CSRF_TOKEN,
        req.headers.get("user-agent"),
      ).finally(() => {
        if (inFlightRequests.get(cacheKey) === pending) {
          inFlightRequests.delete(cacheKey);
        }
      });
      inFlightRequests.set(cacheKey, pending);
    }

    const data = await pending;
    if (data.status === 1) {
      setCachedResponse(cacheKey, data);
    }

    return NextResponse.json(data, {
      headers: { "X-Cache": "MISS" },
    });
  } catch (error) {
    if (error instanceof UpstreamHttpError) {
      return NextResponse.json(error.payload, { status: error.status });
    }
    console.error("API Route Error:", error);
    return NextResponse.json(
      { message: "Internal server error processing request" },
      { status: 500 },
    );
  }
}
