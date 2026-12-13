import { and, asc, desc, eq, gte, inArray, like } from "drizzle-orm";
import { getDb, schema } from "../db";
import { toLocalIso } from "./dates";

const { theatres, movies, watchlist, showtimesSeen, showtimeStatusChanges, deadlines, alerts } = schema;

export function favoriteTheatres() {
  return getDb().select().from(theatres).where(eq(theatres.isFavorite, true)).orderBy(asc(theatres.name)).all();
}

export function watchedMovies() {
  return getDb()
    .select({ movie: movies, notes: watchlist.notes, addedAt: watchlist.addedAt, alert70mm: watchlist.alert70mm, formatFilter: watchlist.formatFilter })
    .from(watchlist)
    .innerJoin(movies, eq(movies.id, watchlist.movieId))
    .orderBy(asc(movies.releaseDate), asc(movies.name))
    .all();
}

export function upcomingShowtimes(movieIds: number[], theatreIds: number[]) {
  if (!movieIds.length || !theatreIds.length) return [];
  return getDb()
    .select()
    .from(showtimesSeen)
    .where(
      and(
        inArray(showtimesSeen.movieId, movieIds),
        inArray(showtimesSeen.theatreId, theatreIds),
        gte(showtimesSeen.startsAt, toLocalIso(new Date())),
      ),
    )
    .orderBy(asc(showtimesSeen.startsAt))
    .all();
}

export function allDeadlines() {
  return getDb()
    .select({ deadline: deadlines, theatreName: theatres.name })
    .from(deadlines)
    .leftJoin(theatres, eq(theatres.id, deadlines.theatreId))
    .orderBy(asc(deadlines.deadlineDate))
    .all();
}

export function recentAlerts(limit = 25) {
  return getDb().select().from(alerts).orderBy(desc(alerts.id)).limit(limit).all();
}

/** Upcoming 70mm shows of watched movies at favorite theatres, for the availability board. */
export function upcoming70mmShowtimes() {
  return getDb()
    .select({ show: showtimesSeen, movieName: movies.name, theatreName: theatres.name })
    .from(showtimesSeen)
    .innerJoin(watchlist, eq(watchlist.movieId, showtimesSeen.movieId))
    .innerJoin(movies, eq(movies.id, showtimesSeen.movieId))
    .innerJoin(theatres, and(eq(theatres.id, showtimesSeen.theatreId), eq(theatres.isFavorite, true)))
    .where(and(like(showtimesSeen.format, "%70MM%"), gte(showtimesSeen.startsAt, toLocalIso(new Date()))))
    .orderBy(asc(movies.name), asc(theatres.name), asc(showtimesSeen.startsAt))
    .all();
}

/** Seat-flag changes of 70mm shows, newest first. */
export function statusChanges(movieIds: number[], limit = 200) {
  if (!movieIds.length) return [];
  return getDb()
    .select({ change: showtimeStatusChanges, theatreName: theatres.name })
    .from(showtimeStatusChanges)
    .leftJoin(theatres, eq(theatres.id, showtimeStatusChanges.theatreId))
    .where(inArray(showtimeStatusChanges.movieId, movieIds))
    .orderBy(desc(showtimeStatusChanges.id))
    .limit(limit)
    .all();
}
