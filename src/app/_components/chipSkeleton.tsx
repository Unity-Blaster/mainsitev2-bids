type SkeletonPosition = "topLeft" | "topRight" | "mid" | "bottom";

const SKELETON_POSITION_CLASSES: Record<SkeletonPosition, string> = {
  topLeft: "rounded-t-2xl md:rounded-tl-2xl md:rounded-tr-md rounded-b-md",
  topRight: "rounded-t-md md:rounded-tl-md md:rounded-tr-2xl rounded-b-md",
  mid: "rounded-md",
  bottom: "rounded-b-2xl rounded-t-md col-span-1 md:col-span-2",
};

function ChipSkeleton({ position = "mid" }: { position?: SkeletonPosition }) {
  return (
    <div
      className={`h-[30px] w-full border border-indigo-200 bg-indigo-50 py-1 dark:border-indigo-600 dark:bg-indigo-950 ${SKELETON_POSITION_CLASSES[position]}`}
    />
  );
}

/**
 * Skeleton component to show loading state for bid cards.
 */
export function BidSkeleton({ count = 9 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div
          key={i}
          className="flex animate-pulse flex-col justify-between rounded-4xl border border-gray-200 bg-gray-50 p-4 shadow-md dark:border-gray-700 dark:bg-gray-900"
        >
          <div className="mb-2 h-14 w-full rounded-2xl bg-gray-300 dark:bg-gray-700" />
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            <ChipSkeleton position="topLeft" />
            <ChipSkeleton position="topRight" />
            <ChipSkeleton />
            <ChipSkeleton />
            <ChipSkeleton />
            <ChipSkeleton />
            <ChipSkeleton />
            <ChipSkeleton />
            <ChipSkeleton position="bottom" />
          </div>
        </div>
      ))}
    </>
  );
}
