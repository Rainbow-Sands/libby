import { sql, type SQL } from "drizzle-orm";

// The database's clock at this moment, for a `timestamp` column. Libby's
// timestamp columns have no time zone and hold UTC: Drizzle writes and reads
// them as UTC. clock_timestamp() alone would be stored as the wall time in the
// connection's TimeZone setting, so it is converted to UTC explicitly.
// Unlike now(), it moves within a transaction, so a stamp taken after a lock
// follows everything written before the lock was granted.
export function utcClockTimestamp(): SQL<Date> {
  return sql<Date>`(clock_timestamp() at time zone 'UTC')`;
}
