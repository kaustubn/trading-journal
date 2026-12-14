import { types } from 'pg';
import { createDatabasePool } from './pool';

// --- Global type parsers (fixes systemic frontend crashes) ---
// node-pg returns NUMERIC/DECIMAL (oid 1700) as strings by default, so the
// frontend's `.toFixed()` calls throw "toFixed is not a function". Parse them
// as JS numbers so numeric columns arrive as numbers everywhere.
types.setTypeParser(1700, (val: string | null) => (val === null ? null : parseFloat(val)));
// DATE (oid 1082) defaults to a JS Date, which serializes to a full ISO string
// and never matches the calendar's 'YYYY-MM-DD' keys. Keep it as the raw date string.
types.setTypeParser(1082, (val: string | null) => val);
// TIMESTAMP without time zone (oid 1114): pg stores broker/platform wall-clock
// times (e.g. Tradovate "05:36"). node-pg would tag it "…Z" (UTC), so the browser
// then shifts it by its own offset and shows the wrong hour. Return it as a naive
// ISO string (no Z) so `new Date(...)` reads it as local → displays exactly as recorded.
types.setTypeParser(1114, (val: string | null) => (val ? val.replace(' ', 'T') : val));

const pool = createDatabasePool(process.env.DATABASE_URL);
export default pool;
