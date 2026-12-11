import type React from "react";

type ChipPosition = "topLeft" | "topRight" | "mid" | "bottom";

interface MainHeaderProps {
  children: React.ReactNode;
}

interface BidChipProps {
  position?: ChipPosition;
  isRed?: boolean;
  label: React.ReactNode;
  value: React.ReactNode;
}

const POSITION_CLASSES: Record<ChipPosition, string> = {
  topLeft: "rounded-t-2xl md:rounded-tl-2xl md:rounded-tr-md rounded-b-md",
  topRight: "rounded-t-md md:rounded-tl-md md:rounded-tr-2xl rounded-b-md",
  mid: "rounded-md",
  bottom:
    "rounded-b-2xl rounded-t-md col-span-1 md:col-span-2 flex items-center justify-center",
};

export function MainHeader({ children }: MainHeaderProps) {
  return (
    <h2 className="pb-2 text-lg font-semibold break-words text-gray-800 transition-colors duration-300 group-hover:text-indigo-600 dark:text-gray-200 dark:group-hover:text-indigo-400">
      {children}
    </h2>
  );
}

export function BidChip({
  position = "mid",
  isRed = false,
  label,
  value,
}: BidChipProps) {
  const isBottom = position === "bottom";
  const colorClasses = isRed
    ? "text-red-800 dark:text-red-400 bg-red-50 dark:bg-red-950 border-red-500 dark:border-red-700"
    : isBottom
      ? "text-indigo-600 dark:text-indigo-400 bg-indigo-100 dark:bg-indigo-900 border-indigo-300 dark:border-indigo-600"
      : "text-indigo-800 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950 border-indigo-200 dark:border-indigo-700";

  return (
    <p
      className={`min-w-0 border px-2 py-1 font-medium break-words ${POSITION_CLASSES[position]} ${colorClasses}`}
    >
      {label}
      {isBottom ? (
        value
      ) : (
        <span className="text-gray-600 dark:text-gray-400">{value}</span>
      )}
    </p>
  );
}
