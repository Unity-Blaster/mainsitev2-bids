"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { Github, Loader2, RefreshCw, Search, X } from "lucide-react";
import { BidSkeleton } from "~/app/_components/chipSkeleton";
import { BidChip, MainHeader } from "~/app/_components/chips";

type PlantKey = "RSP" | "BSP";
type SortOption = "default" | "closing-soon" | "newest";

interface SearchParameters {
  searchType: string;
  ministry: string;
  buyerState: string;
  organization: string;
  department: string;
  bidEndFromMin: string;
  bidEndToMin: string;
  page: number;
  rows: number;
}

interface BidDocument {
  id: string;
  b_bid_number: string[];
  b_category_name: string[];
  final_start_date_sort: string[];
  final_end_date_sort: string[];
  ba_official_details_minName: string[];
  ba_official_details_deptName: string[];
  "b.b_created_by": string[];
  b_total_quantity: (string | number)[];
  b_id: (string | number)[];
  b_id_parent?: (string | number)[];
}

interface InnerResponse {
  numFound: number;
  start: number;
  numFoundExact: boolean;
  docs: BidDocument[];
}

interface BidResponse {
  status: number;
  code: number;
  message: string;
  response?: {
    response?: InnerResponse;
  };
  current_page: number;
}

interface ApiErrorData {
  message?: string;
  error?: string;
}

interface StoredPlantSnapshot {
  bids: BidDocument[];
  numFound: number;
  updatedAt: number;
}

type StoredCacheMap = Partial<Record<PlantKey, StoredPlantSnapshot>>;

class NonRetryableError extends Error {}

const ACTIVE_PLANT_STORAGE_KEY = "gem_active_plant_v1";
const BIDS_CACHE_STORAGE_KEY = "gem_bids_cache_v1";

const RESULTS_PER_PAGE = 10;
const MAX_RETRIES = 2;
const BASE_DELAY_MS = 1000;
const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 502]);

const PLANT_PRESETS: Record<
  PlantKey,
  {
    label: string;
    name: string;
    params: Omit<SearchParameters, "page" | "rows">;
  }
> = {
  RSP: {
    label: "RSP",
    name: "Rourkela Steel Plant",
    params: {
      searchType: "ministry-search",
      ministry: "Ministry of Steel",
      buyerState: "",
      organization: "Rourkela Steel Plant",
      department: "Steel Authority of India Limited",
      bidEndFromMin: "",
      bidEndToMin: "",
    },
  },
  BSP: {
    label: "BSP",
    name: "Bokaro Steel Plant",
    params: {
      searchType: "ministry-search",
      ministry: "Ministry of Steel",
      buyerState: "",
      organization: "Bokaro Steel Plant",
      department: "Steel Authority of India Limited",
      bidEndFromMin: "",
      bidEndToMin: "",
    },
  },
};

const delay = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

function firstValue(values?: (string | number)[]): string {
  const value = values?.[0];
  return value !== undefined && value !== null && value !== ""
    ? String(value)
    : "N/A";
}

function formatBidDate(values?: string[]): string {
  const raw = values?.[0];
  if (!raw) return "N/A";
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime())
    ? "N/A"
    : parsed.toLocaleDateString("en-GB");
}

function parseDateTimestamp(values?: string[]): number {
  const raw = values?.[0];
  if (!raw) return Number.NaN;
  return Date.parse(raw);
}

function readStoredPlant(): PlantKey {
  try {
    const saved = window.localStorage.getItem(ACTIVE_PLANT_STORAGE_KEY);
    return saved === "BSP" ? "BSP" : "RSP";
  } catch {
    return "RSP";
  }
}

function writeStoredPlant(plant: PlantKey): void {
  try {
    window.localStorage.setItem(ACTIVE_PLANT_STORAGE_KEY, plant);
  } catch {
    // Ignore storage errors (e.g. private mode / quota)
  }
}

function readStoredCache(): StoredCacheMap {
  try {
    const raw = window.localStorage.getItem(BIDS_CACHE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};

    const result: StoredCacheMap = {};
    for (const plant of ["RSP", "BSP"] as const) {
      const entry = (parsed as Record<string, unknown>)[plant];
      if (
        entry &&
        typeof entry === "object" &&
        Array.isArray((entry as StoredPlantSnapshot).bids) &&
        typeof (entry as StoredPlantSnapshot).numFound === "number" &&
        typeof (entry as StoredPlantSnapshot).updatedAt === "number"
      ) {
        result[plant] = entry as StoredPlantSnapshot;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeStoredPlantSnapshot(
  plant: PlantKey,
  snapshot: StoredPlantSnapshot,
): void {
  try {
    const existing = readStoredCache();
    const updated: StoredCacheMap = {
      ...existing,
      [plant]: snapshot,
    };
    window.localStorage.setItem(
      BIDS_CACHE_STORAGE_KEY,
      JSON.stringify(updated),
    );
  } catch {
    // Ignore storage quota or serialization errors
  }
}

async function fetchPageWithRetry(
  searchParams: SearchParameters,
  signal: AbortSignal,
  bypassCache: boolean,
): Promise<InnerResponse> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const response = await fetch("/api/search-bids", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(bypassCache ? { "x-bypass-cache": "1" } : {}),
        },
        body: JSON.stringify(searchParams),
        signal,
      });

      if (!response.ok) {
        let errorMessage = `HTTP error! Status: ${response.status} on page ${searchParams.page}`;
        try {
          const errorData = (await response.json()) as ApiErrorData;
          errorMessage = errorData.message ?? errorData.error ?? errorMessage;
        } catch {
          // Ignore if response body isn't JSON
        }

        if (NON_RETRYABLE_STATUSES.has(response.status)) {
          throw new NonRetryableError(errorMessage);
        }

        lastError = new Error(errorMessage);
        if (attempt === MAX_RETRIES - 1) {
          throw lastError;
        }
      } else {
        const data = (await response.json()) as BidResponse;
        const inner = data.response?.response;
        if (data.status === 1 && inner?.docs) {
          return inner;
        }
        throw new NonRetryableError(
          data.message ||
            `Received unexpected data structure on page ${searchParams.page}.`,
        );
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err;
      }
      if (err instanceof NonRetryableError) {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt === MAX_RETRIES - 1) {
        throw lastError;
      }
    }

    const waitTime = BASE_DELAY_MS * 2 ** attempt;
    await delay(waitTime, signal);
  }

  throw lastError ?? new Error(`Failed to fetch page ${searchParams.page}.`);
}

export default function App() {
  const [bids, setBids] = useState<BidDocument[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activePlant, setActivePlant] = useState<PlantKey>("RSP");
  const [loadingPlant, setLoadingPlant] = useState<PlantKey>("RSP");
  const [plantSnapshots, setPlantSnapshots] = useState<StoredCacheMap>({});
  const [fetchedPlants, setFetchedPlants] = useState<
    Partial<Record<PlantKey, boolean>>
  >({});
  const [progress, setProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [onlyAmendments, setOnlyAmendments] = useState(false);
  const [sortBy, setSortBy] = useState<SortOption>("default");

  const snapshotsRef = useRef<StoredCacheMap>({});
  const abortControllerRef = useRef<AbortController | null>(null);

  const fetchAllBids = useCallback(
    async (plant: PlantKey, options?: { forceRefresh?: boolean }) => {
      const forceRefresh = options?.forceRefresh ?? false;

      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const existingSnapshot = snapshotsRef.current[plant];
      const hasCachedBids = (existingSnapshot?.bids.length ?? 0) > 0;

      setLoadingPlant(plant);
      setLoading(true);
      setError(null);

      const preset = PLANT_PRESETS[plant];
      const collectedBids: BidDocument[] = [];
      let detectedNumFound = 0;

      try {
        // 1. Fetch page 1 first to detect total count
        setProgress({ completed: 0, total: 1 });

        const firstPage = await fetchPageWithRetry(
          {
            ...preset.params,
            page: 1,
            rows: RESULTS_PER_PAGE,
          },
          controller.signal,
          forceRefresh,
        );

        if (controller.signal.aborted) return;

        detectedNumFound = firstPage.numFound;
        collectedBids.push(...firstPage.docs);

        const totalPages = Math.max(
          1,
          Math.ceil(firstPage.numFound / RESULTS_PER_PAGE),
        );
        setProgress({ completed: 1, total: totalPages });

        // Only stream partial results to UI when there is no cached snapshot to preserve
        if (!hasCachedBids) {
          setBids([...collectedBids]);
        }

        // 2. Fetch remaining pages sequentially to avoid triggering GeM rate limits
        if (
          firstPage.docs.length >= RESULTS_PER_PAGE &&
          collectedBids.length < firstPage.numFound
        ) {
          for (let page = 2; page <= totalPages; page++) {
            if (controller.signal.aborted) return;

            const nextPage = await fetchPageWithRetry(
              {
                ...preset.params,
                page,
                rows: RESULTS_PER_PAGE,
              },
              controller.signal,
              forceRefresh,
            );

            if (controller.signal.aborted) return;

            detectedNumFound = nextPage.numFound;
            collectedBids.push(...nextPage.docs);
            setProgress({ completed: page, total: totalPages });

            if (!hasCachedBids) {
              setBids([...collectedBids]);
            }

            if (nextPage.docs.length < RESULTS_PER_PAGE) {
              break;
            }
          }
        }

        if (controller.signal.aborted) return;

        // 3. Only supersede localStorage cache & displayed bids once the entire fetch succeeds
        const freshSnapshot: StoredPlantSnapshot = {
          bids: collectedBids,
          numFound: detectedNumFound,
          updatedAt: Date.now(),
        };
        snapshotsRef.current = {
          ...snapshotsRef.current,
          [plant]: freshSnapshot,
        };
        writeStoredPlantSnapshot(plant, freshSnapshot);

        setPlantSnapshots(snapshotsRef.current);
        setFetchedPlants((prev) => ({ ...prev, [plant]: true }));
        setBids(collectedBids);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        console.error(err);

        // Restore cached bids if no cache was shown or partial uncached bids were cleared
        const cached = snapshotsRef.current[plant];
        if (cached) {
          setBids(cached.bids);
          setError(
            "Rate-limiting error from GeM: requests are temporarily throttled. Showing your saved cached bids — please wait a few minutes before refreshing.",
          );
        } else {
          setBids([]);
          setError(
            "Rate-limiting error from GeM: requests are temporarily throttled. Please wait a few minutes and click Refresh.",
          );
        }
      } finally {
        if (abortControllerRef.current === controller) {
          setLoading(false);
          setProgress(null);
        }
      }
    },
    [],
  );

  const handleSelectPlant = useCallback(
    (plant: PlantKey) => {
      if (plant === activePlant) return;

      setActivePlant(plant);
      writeStoredPlant(plant);

      const cached = snapshotsRef.current[plant];
      setBids(cached ? cached.bids : []);
      setError(null);

      void fetchAllBids(plant);
    },
    [activePlant, fetchAllBids],
  );

  useEffect(() => {
    const savedPlant = readStoredPlant();
    const cachedMap = readStoredCache();

    snapshotsRef.current = cachedMap;
    setPlantSnapshots(cachedMap);
    setActivePlant(savedPlant);

    const savedSnapshot = cachedMap[savedPlant];
    if (savedSnapshot) {
      setBids(savedSnapshot.bids);
    }

    void fetchAllBids(savedPlant);

    return () => {
      abortControllerRef.current?.abort();
    };
  }, [fetchAllBids]);

  const filteredBids = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();

    const filtered = bids.filter((bid) => {
      if (onlyAmendments && (bid.b_id_parent?.length ?? 0) === 0) {
        return false;
      }
      if (!query) return true;

      const haystack = [
        firstValue(bid.b_category_name),
        firstValue(bid.b_bid_number),
        firstValue(bid["b.b_created_by"]),
        firstValue(bid.b_id),
        firstValue(bid.b_id_parent),
      ]
        .join(" ")
        .toLowerCase();

      return haystack.includes(query);
    });

    if (sortBy === "default") return filtered;

    return [...filtered].sort((a, b) => {
      if (sortBy === "closing-soon") {
        const aTime = parseDateTimestamp(a.final_end_date_sort);
        const bTime = parseDateTimestamp(b.final_end_date_sort);
        if (Number.isNaN(aTime)) return 1;
        if (Number.isNaN(bTime)) return -1;
        return aTime - bTime;
      }

      const aTime = parseDateTimestamp(a.final_start_date_sort);
      const bTime = parseDateTimestamp(b.final_start_date_sort);
      if (Number.isNaN(aTime)) return 1;
      if (Number.isNaN(bTime)) return -1;
      return bTime - aTime;
    });
  }, [bids, onlyAmendments, searchQuery, sortBy]);

  const activeSnapshot = plantSnapshots[activePlant];
  const activeCount =
    activeSnapshot?.numFound ?? (bids.length > 0 ? bids.length : undefined);
  const isActiveFetched = Boolean(fetchedPlants[activePlant]);
  const isActiveLoading = loading && loadingPlant === activePlant;
  const lastUpdatedText = activeSnapshot?.updatedAt
    ? new Date(activeSnapshot.updatedAt).toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;
  const year = new Date().getFullYear();

  return (
    <div className="mx-auto min-h-screen w-full max-w-[1400px] bg-white p-4 font-sans sm:p-6 dark:bg-gray-950">
      <h1 className="text-center text-2xl font-bold text-indigo-700 sm:text-3xl dark:text-indigo-400">
        GeM Ongoing Bids Search Results
      </h1>

      <div className="my-6 rounded-4xl border border-gray-200 bg-gray-50 p-4 shadow-lg dark:border-gray-700 dark:bg-gray-900">
        <div className="flex flex-col items-stretch justify-between gap-4 xl:flex-row xl:items-center">
          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
            {/* Plant switcher (persisted in localStorage) */}
            <div
              role="tablist"
              aria-label="Select steel plant"
              className="inline-flex w-full overflow-hidden rounded-2xl border border-indigo-200 bg-white p-1 shadow-sm sm:w-auto dark:border-indigo-800 dark:bg-gray-950"
            >
              {(["RSP", "BSP"] as const).map((plant) => {
                const isSelected = activePlant === plant;
                const cachedCount = plantSnapshots[plant]?.numFound;
                return (
                  <button
                    key={plant}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => handleSelectPlant(plant)}
                    className={`flex flex-1 cursor-pointer items-center justify-center rounded-xl px-4 py-1.5 text-sm font-semibold whitespace-nowrap transition sm:flex-initial ${
                      isSelected
                        ? "bg-indigo-600 text-white shadow-sm dark:bg-indigo-400 dark:text-gray-900"
                        : "text-gray-700 hover:bg-indigo-50 dark:text-gray-300 dark:hover:bg-gray-900"
                    }`}
                  >
                    <span>{PLANT_PRESETS[plant].name}</span>
                    {cachedCount !== undefined && (
                      <span
                        className={`ml-2 rounded-full px-2 py-0.5 text-xs font-bold ${
                          isSelected
                            ? "bg-white/20 text-white dark:bg-gray-900/20 dark:text-gray-900"
                            : "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300"
                        }`}
                      >
                        {cachedCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Single unified status + refresh button for the active plant */}
            <div className="inline-flex w-full items-stretch overflow-hidden rounded-2xl bg-indigo-600 text-white shadow-md sm:w-auto dark:bg-indigo-400 dark:text-gray-900">
              <button
                type="button"
                disabled={isActiveFetched || isActiveLoading}
                onClick={() => void fetchAllBids(activePlant)}
                className={`flex flex-1 items-center justify-center px-4 py-2 font-semibold whitespace-nowrap transition duration-150 sm:flex-initial ${
                  isActiveFetched || isActiveLoading
                    ? "cursor-default bg-indigo-700/80 dark:bg-indigo-500/80"
                    : "cursor-pointer hover:bg-indigo-700 dark:hover:bg-indigo-500"
                }`}
              >
                {isActiveLoading && (
                  <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
                )}
                <span>
                  {isActiveLoading
                    ? `Fetching from ${activePlant}`
                    : isActiveFetched
                      ? `Fetched from ${activePlant}`
                      : activeSnapshot
                        ? `Cached from ${activePlant}`
                        : `Fetch all bids from ${activePlant}`}
                </span>
                {activeCount !== undefined && (
                  <span className="ml-2 rounded-full bg-white/20 px-2 py-0.5 text-xs font-bold dark:bg-gray-900/20">
                    {activeCount}
                  </span>
                )}
              </button>
              <span
                className="w-px shrink-0 bg-white/30 dark:bg-gray-900/25"
                aria-hidden="true"
              />
              <button
                type="button"
                disabled={isActiveLoading}
                onClick={() =>
                  void fetchAllBids(activePlant, { forceRefresh: true })
                }
                aria-label={`Refresh ${activePlant} bids`}
                title={`Refresh ${activePlant} bids`}
                className="flex shrink-0 cursor-pointer items-center justify-center gap-1.5 px-3.5 py-2 text-sm font-semibold whitespace-nowrap transition duration-150 hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60 dark:hover:bg-indigo-500"
              >
                <RefreshCw
                  className={`h-4 w-4 ${isActiveLoading ? "animate-spin" : ""}`}
                />
                <span>Refresh</span>
              </button>
            </div>
          </div>

          <div className="flex flex-col items-center gap-1 text-center text-sm text-gray-500 xl:items-end xl:text-right dark:text-gray-400">
            <div>
              Displaying {filteredBids.length}
              {filteredBids.length !== bids.length
                ? ` of ${bids.length}`
                : ""}{" "}
              {activePlant} bids
              {activeSnapshot ? ` (${activeSnapshot.numFound} total)` : ""}
              {lastUpdatedText ? ` • Updated ${lastUpdatedText}` : ""}
            </div>
            {loading && progress && (
              <div className="flex items-center text-xs font-medium text-indigo-600 dark:text-indigo-400">
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                {`Updating ${loadingPlant} (Page ${progress.completed}/${progress.total})`}
              </div>
            )}
          </div>
        </div>

        {/* Instant client-side filter & sort controls */}
        <div className="mt-4 flex flex-col gap-3 border-t border-gray-200 pt-4 sm:flex-row sm:items-center sm:justify-between dark:border-gray-700">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter loaded bids by category, bid number, creator, or ID..."
              aria-label="Filter loaded bids"
              className="w-full rounded-2xl border border-gray-300 bg-white py-2 pr-9 pl-9 text-sm text-gray-800 placeholder-gray-400 focus:border-indigo-500 focus:outline-none dark:border-gray-700 dark:bg-gray-950 dark:text-gray-100"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Clear search"
                className="absolute top-1/2 right-3 -translate-y-1/2 cursor-pointer text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setOnlyAmendments((prev) => !prev)}
              className={`cursor-pointer rounded-2xl border px-3 py-2 text-sm font-medium transition ${
                onlyAmendments
                  ? "border-red-500 bg-red-100 text-red-800 dark:border-red-400 dark:bg-red-900 dark:text-red-200"
                  : "border-gray-300 bg-white text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-950 dark:text-gray-300 dark:hover:bg-gray-800"
              }`}
            >
              Show RA Only
            </button>

            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortOption)}
              aria-label="Sort bids"
              className="cursor-pointer rounded-2xl border border-gray-300 bg-white px-3 py-2 text-sm text-gray-700 focus:border-indigo-500 focus:outline-none dark:border-gray-700 dark:bg-gray-950 dark:text-gray-200"
            >
              <option value="default">Sort: GeM Order</option>
              <option value="closing-soon">Sort: Closing Soonest</option>
              <option value="newest">Sort: Start Date (Newest)</option>
            </select>
          </div>
        </div>
      </div>

      {error && (
        <div className="relative mb-4 rounded-2xl border border-red-400 bg-red-100 px-4 py-3 text-red-700 dark:border-red-300 dark:bg-red-800 dark:text-red-200">
          <p className="font-bold">Rate-Limiting Error</p>
          <p className="text-sm">{error}</p>
        </div>
      )}

      {!loading && filteredBids.length === 0 && !error && (
        <div className="rounded-2xl border border-gray-300 bg-white py-10 text-center text-gray-500 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400">
          {bids.length > 0
            ? "No loaded bids match your current filter."
            : "No bids found for the current search parameters."}
        </div>
      )}

      {/* Responsive grid for results */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {loading && bids.length === 0 ? (
          <BidSkeleton />
        ) : (
          filteredBids.map((bid) => {
            const hasParent = (bid.b_id_parent?.length ?? 0) > 0;
            const documentId = hasParent
              ? firstValue(bid.b_id_parent)
              : firstValue(bid.b_id);

            return (
              <Link
                key={bid.id}
                href={`https://bidplus.gem.gov.in/showbidDocument/${documentId}`}
                target="_blank"
                rel="noopener noreferrer"
                className={
                  hasParent
                    ? "group flex cursor-pointer flex-col justify-between rounded-4xl border border-red-400 bg-red-100 p-4 shadow-lg transition-all duration-300 hover:border-red-500 hover:shadow-xl hover:shadow-red-100 dark:border-red-300 dark:bg-red-800 dark:hover:border-red-400 dark:hover:shadow-red-900"
                    : "group flex cursor-pointer flex-col justify-between rounded-4xl border border-gray-200 bg-gray-50 p-4 shadow-lg transition-all duration-300 hover:border-indigo-500 hover:shadow-xl hover:shadow-indigo-100 dark:border-gray-700 dark:bg-gray-900 dark:hover:border-indigo-400 dark:hover:shadow-indigo-900"
                }
              >
                <MainHeader>{firstValue(bid.b_category_name)}</MainHeader>
                <div className="grid grid-cols-1 gap-2 text-sm text-gray-600 md:grid-cols-2 dark:text-gray-400">
                  <BidChip
                    position="topLeft"
                    isRed={hasParent}
                    label="Ministry: "
                    value={firstValue(bid.ba_official_details_minName)}
                  />
                  <BidChip
                    position="topRight"
                    isRed={hasParent}
                    label="Department: "
                    value={firstValue(
                      bid.ba_official_details_deptName,
                    ).replaceAll("Steel Authority of India Limited", "SAIL")}
                  />
                  <BidChip
                    isRed={hasParent}
                    label="Starting Date: "
                    value={formatBidDate(bid.final_start_date_sort)}
                  />
                  <BidChip
                    isRed={hasParent}
                    label="Closing Date: "
                    value={formatBidDate(bid.final_end_date_sort)}
                  />
                  <BidChip
                    isRed={hasParent}
                    label="Created By: "
                    value={firstValue(bid["b.b_created_by"])}
                  />
                  <BidChip
                    isRed={hasParent}
                    label="Total Quantity: "
                    value={firstValue(bid.b_total_quantity)}
                  />
                  <BidChip
                    isRed={hasParent}
                    label="ID: "
                    value={firstValue(bid.b_id)}
                  />
                  <BidChip
                    isRed={hasParent}
                    label="Parent ID: "
                    value={hasParent ? firstValue(bid.b_id_parent) : "N/A"}
                  />
                  <BidChip
                    position="bottom"
                    isRed={hasParent}
                    label="Bid Number: "
                    value={firstValue(bid.b_bid_number)}
                  />
                </div>
              </Link>
            );
          })
        )}
      </div>

      {/* Footer */}
      <div className="my-6 flex flex-col items-center justify-center gap-4 rounded-4xl border border-gray-200 bg-gray-50 p-4 text-center text-gray-600 shadow-lg md:flex-row dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400">
        {`© `}
        {year}
        <Link
          href="https://unityblaster.xyz"
          className="font-semibold text-indigo-600 hover:text-indigo-700 hover:underline dark:text-indigo-400 dark:hover:text-indigo-500"
          target="_blank"
          rel="noopener noreferrer"
        >
          Unity Blaster
        </Link>
        {`(Vedant Srivastava). All rights reserved.`}
        <Link
          href="https://github.com/Unity-Blaster/mainsitev2-bids"
          target="_blank"
          rel="noopener noreferrer"
          className="flex w-fit items-center justify-center rounded-md border border-black px-2 py-1 font-bold dark:border-gray-700"
        >
          <Github className="mr-1 h-4 w-4" /> GitHub
        </Link>
      </div>
    </div>
  );
}
