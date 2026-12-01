import type { Movie } from "@/lib/amc";
import { toLocalDate } from "@/lib/dates";

const PILL = "rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap";

function formatOnSale(utcIso: string): string {
  return new Date(utcIso).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * A-List eligibility, plus the ticket on-sale date for movies that haven't opened yet.
 * Renders nothing for fields AMC didn't send.
 */
export function MovieBadges({ movie, now = new Date() }: { movie: Pick<Movie, "aListEligible" | "ticketsOnSaleAt" | "releaseDate">; now?: Date }) {
  const upcoming = !movie.releaseDate || movie.releaseDate > toLocalDate(now);
  const onSale = movie.ticketsOnSaleAt ? new Date(movie.ticketsOnSaleAt) : null;
  const validOnSale = onSale && !Number.isNaN(onSale.getTime()) ? onSale : null;

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {movie.aListEligible === true && (
        <span className={`${PILL} bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300`}>A-List</span>
      )}
      {movie.aListEligible === false && (
        <span className={`${PILL} bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400`}>No A-List</span>
      )}
      {validOnSale && validOnSale > now && (
        <span className={`${PILL} bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300`}>
          Tickets on sale {formatOnSale(movie.ticketsOnSaleAt!)}
        </span>
      )}
      {validOnSale && validOnSale <= now && upcoming && (
        <span className={`${PILL} bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300`}>Tickets on sale now</span>
      )}
    </span>
  );
}
