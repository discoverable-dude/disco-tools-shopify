import type { authenticate } from "./shopify.server";

type Admin = Awaited<ReturnType<typeof authenticate.admin>>["admin"];

export type VisitorTotals = {
  sessions: number;
  visitors: number;
  conversionRate: number;
  completedCheckouts: number;
  /** Optional extras, present when Shopify returns them. bounceRate is a fraction. */
  pageviews?: number;
  bounceRate?: number;
};

type Row = { sessions: number; visitors: number; conversionRate: number; completedCheckouts: number };

export type VisitorAnalytics = {
  period: { from: string; to: string };
  current: VisitorTotals;
  previous: VisitorTotals;
  daily: { date: string; sessions: number; visitors: number; conversionRate: number }[];
  /** Traffic by Shopify's referrer source (search, direct, social, email, ...). conversionRate is a fraction. */
  sources: (Row & { source: string })[];
  /** Landing pages by sessions (path only, e.g. "/products/blue-socks"). */
  landingPages: (Row & { path: string })[];
  /** What happened while building this, so an empty result can be explained. */
  diagnostics: { botFilterDropped: boolean; rowCounts: Record<string, number>; errors: string[] };
};

type Table = { columns: { name: string }[]; rows: unknown[] };

const num = (v: unknown) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Turns ShopifyQL tableData into plain objects keyed by column name (rows may be objects or arrays). */
export function tableRows(t: Table | null | undefined): Record<string, unknown>[] {
  if (!t) return [];
  return t.rows.map((row) => {
    if (Array.isArray(row)) return Object.fromEntries(t.columns.map((c, i) => [c.name, row[i]]));
    return row as Record<string, unknown>;
  });
}

const HUMAN = "WHERE human_or_bot_session = 'human'";
const METRICS = "sessions, online_store_visitors, conversion_rate, sessions_that_completed_checkout";

async function run(admin: Admin, query: string) {
  const res = await admin.graphql(
    `#graphql
    query Q($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData { columns { name } rows }
      }
    }`,
    { variables: { q: query } },
  );
  const json = (await res.json()) as {
    data?: { shopifyqlQuery?: { parseErrors?: string[]; tableData?: Table | null } } | null;
    errors?: { message: string; extensions?: { code?: string } }[];
  };
  if (json.errors?.length) {
    const e = json.errors[0];
    throw new Error(e.extensions?.code === "ACCESS_DENIED" ? "Shopify visitor data is not switched on for this store (read_reports permission not granted yet)" : e.message);
  }
  const q = json.data?.shopifyqlQuery;
  if (q?.parseErrors?.length) throw new Error(`ShopifyQL error: ${q.parseErrors.join("; ")}`);
  return tableRows(q?.tableData);
}

const totals = (r: Record<string, unknown> | undefined): VisitorTotals => ({
  sessions: num(r?.sessions),
  visitors: num(r?.online_store_visitors),
  conversionRate: num(r?.conversion_rate),
  completedCheckouts: num(r?.sessions_that_completed_checkout),
});

const asRow = (r: Record<string, unknown>): Row => ({
  sessions: num(r.sessions),
  visitors: num(r.online_store_visitors),
  conversionRate: num(r.conversion_rate),
  completedCheckouts: num(r.sessions_that_completed_checkout),
});

/** Visits, conversion rate, traffic sources and landing pages for a date range, with the previous period of the same length. */
export async function getVisitorAnalytics(admin: Admin, from: string, to: string): Promise<VisitorAnalytics> {
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  const prevTo = new Date(Date.parse(`${from}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const prevFrom = new Date(Date.parse(`${prevTo}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const range = (a: string, b: string) => `SINCE ${a} UNTIL ${b}`;
  const errors: string[] = [];
  const rowCounts: Record<string, number> = {};

  // A failing optional query must not take the whole report down, but an access error must surface.
  const attempt = async (label: string, query: string, required = false) => {
    try {
      const rows = await run(admin, query);
      rowCounts[label] = rows.length;
      return rows;
    } catch (e) {
      const message = (e as Error).message;
      if (required || /not switched on/.test(message)) throw e;
      errors.push(`${label}: ${message}`);
      rowCounts[label] = 0;
      return [];
    }
  };

  // Bot filtering is the normal default. If it leaves nothing (some stores have no bot flag data), retry without it.
  let where = HUMAN;
  let botFilterDropped = false;
  let cur = await attempt("totals", `FROM sessions SHOW ${METRICS} ${where} ${range(from, to)}`, true);
  if (!cur.length || !num(cur[0]?.sessions)) {
    const retry = await attempt("totals_unfiltered", `FROM sessions SHOW ${METRICS} ${range(from, to)}`);
    if (retry.length && num(retry[0]?.sessions)) {
      cur = retry;
      where = "";
      botFilterDropped = true;
    }
  }

  const [prev, extrasCur, extrasPrev, daily, sources, landing] = await Promise.all([
    attempt("previous", `FROM sessions SHOW ${METRICS} ${where} ${range(prevFrom, prevTo)}`),
    attempt("extras", `FROM sessions SHOW pageviews, bounce_rate ${where} ${range(from, to)}`),
    attempt("extras_previous", `FROM sessions SHOW pageviews, bounce_rate ${where} ${range(prevFrom, prevTo)}`),
    attempt("daily", `FROM sessions SHOW sessions, online_store_visitors, conversion_rate ${where} TIMESERIES day ${range(from, to)} ORDER BY day ASC`),
    attempt("sources", `FROM sessions SHOW ${METRICS} ${where} GROUP BY referrer_source ${range(from, to)} ORDER BY sessions DESC LIMIT 25`),
    attempt("landing_pages", `FROM sessions SHOW ${METRICS} ${where} GROUP BY landing_page_path ${range(from, to)} ORDER BY sessions DESC LIMIT 25`),
  ]);

  const withExtras = (t: VisitorTotals, x: Record<string, unknown> | undefined): VisitorTotals =>
    x ? { ...t, pageviews: num(x.pageviews), bounceRate: num(x.bounce_rate) } : t;

  return {
    period: { from, to },
    current: withExtras(totals(cur[0]), extrasCur[0]),
    previous: withExtras(totals(prev[0]), extrasPrev[0]),
    daily: daily.map((r) => ({
      date: String(r.day ?? "").slice(0, 10),
      sessions: num(r.sessions),
      visitors: num(r.online_store_visitors),
      conversionRate: num(r.conversion_rate),
    })),
    sources: sources.map((r) => ({ source: String(r.referrer_source ?? "") || "unknown", ...asRow(r) })),
    landingPages: landing.map((r) => ({ path: String(r.landing_page_path ?? "") || "/", ...asRow(r) })),
    diagnostics: { botFilterDropped, rowCounts, errors },
  };
}
