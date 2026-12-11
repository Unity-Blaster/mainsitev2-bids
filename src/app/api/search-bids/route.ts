import https from 'node:https';
import { type NextRequest, NextResponse } from 'next/server';
import { env } from '~/env';

// The target URL for the external API.
const EXTERNAL_API_URL = 'https://bidplus.gem.gov.in/search-bids';
const REQUEST_TIMEOUT_MS = 15_000;

// --- REQUEST INTERFACE ---
/**
 * Defines the structure for the search parameters sent from your Next.js client.
 */
interface SearchParameters {
  searchType: string;
  ministry: string;
  buyerState: string;
  organization: string;
  department: string;
  bidEndFromMin: string;
  bidEndToMin: string;
  page: number;
  rows?: number;
}

// --- RESPONSE INTERFACES ---
/**
 * Defines the structure for a single bid document in the response array.
 * (Only includes a few key fields for brevity)
 */
interface BidDocument {
  id: string;
  b_bid_number: string[];
  b_category_name: string[];
  final_end_date_sort: string[];
  ba_official_details_minName: string[];
}

/**
 * Defines the inner response object containing the documents array and metadata.
 */
interface InnerResponse {
  numFound: number;
  start: number;
  numFoundExact: boolean;
  docs: BidDocument[];
}

/**
 * Defines the top-level structure of the response from the external API.
 */
interface BidResponse {
  status: number;
  code: number;
  message: string;
  response: {
    response: InnerResponse;
  };
  current_page: number;
}

interface HttpResult {
  status: number;
  body: string;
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
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(Buffer.byteLength(body)),
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 500,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Upstream request timed out after ${REQUEST_TIMEOUT_MS}ms`));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

export async function POST(req: NextRequest) {
  try {
    // 1. Read the JSON body sent from the Next.js client
    const searchParams = (await req.json()) as SearchParameters;

    const csrfToken =
      env.GEM_CSRF_TOKEN ??
      env.GEM_COOKIE?.match(/(?:^|;\s*)csrf_gem_cookie=([^;]+)/)?.[1];

    if (!csrfToken) {
      return NextResponse.json(
        { message: 'GeM session configuration missing (GEM_CSRF_TOKEN / GEM_COOKIE).' },
        { status: 500 },
      );
    }

    // 2. Construct the URL-encoded payload required by the external API
    const jsonString = JSON.stringify(searchParams);
    const encodedJsonString = encodeURIComponent(jsonString);
    const externalRequestBody = `payload=${encodedJsonString}&csrf_bd_gem_nk=${encodeURIComponent(csrfToken)}`;

    // 3. Forward the connected client's User-Agent and send only csrf_gem_cookie
    // (avoids User-Agent mismatches with browser-bound F5 TS* cookies).
    const clientUserAgent = req.headers.get('user-agent');
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      ...(clientUserAgent ? { 'User-Agent': clientUserAgent } : {}),
      'Origin': 'https://bidplus.gem.gov.in',
      'Referer': 'https://bidplus.gem.gov.in/advance-search',
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'Cookie': `csrf_gem_cookie=${csrfToken};`,
    };

    // 4. Make the external HTTPS request
    const externalResponse = await postExternalForm(
      EXTERNAL_API_URL,
      headers,
      externalRequestBody,
    );

    if (externalResponse.status < 200 || externalResponse.status >= 300) {
      return NextResponse.json(
        { message: 'External API request failed', error: externalResponse.body },
        { status: externalResponse.status },
      );
    }

    // 5. Parse and return the JSON data to the client
    let data: BidResponse;
    try {
      data = JSON.parse(externalResponse.body) as BidResponse;
    } catch {
      return NextResponse.json(
        {
          message: 'GeM returned a non-JSON response (session/CSRF token may have expired).',
          error: externalResponse.body.slice(0, 300),
        },
        { status: 502 },
      );
    }

    return NextResponse.json(data);
  } catch (error) {
    console.error('API Route Error:', error);
    return NextResponse.json(
      { message: 'Internal server error processing request' },
      { status: 500 },
    );
  }
}
