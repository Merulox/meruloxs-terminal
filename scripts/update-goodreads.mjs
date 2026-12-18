#!/usr/bin/env node
// Goodreads retired shelf RSS in October 2026 and shelf pages now need a login.
// The public shelf widget still lists each shelf (title, author, cover, review id,
// the owner's star rating), and public book pages carry pages, average rating and
// publication year. Goodreads exposes no shelving dates without a login, so a book's
// date on a shelf is the day this sync first saw it there; books already on a shelf
// at the first widget sync keep their earlier RSS date or stay undated.
//
// Fails closed: any shelf fetch error exits non-zero without touching the output.
// The file is rewritten only when its content changes, so `generatedAt` is the time
// of the last real change and an unchanged run leaves nothing to commit or deploy.
import fs from "node:fs";
import path from "node:path";
import { fetchProgress } from "./lib/goodreads-progress.mjs";

const USER_ID = "158374147";
const USER_SLUG = "158374147-merulox";
const PROFILE_URL = `https://www.goodreads.com/user/show/${USER_SLUG}`;
const USER_AGENT = "merulox-reading-sync/2.0 (+https://merulox.com/reading/)";
const LIMIT = Number(arg("--limit", "20"));
const MAX_DETAIL_FETCHES = Number(arg("--max-details", "40"));
// A shelf that had books and now comes back empty is far likelier to be a changed or
// degraded widget than a real emptying; writing it would drop the stored dates and
// details for good. --allow-empty accepts it on purpose.
const ALLOW_EMPTY = process.argv.includes("--allow-empty");
const outPath = arg("--out", "src/data/goodreads.json");
const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Toronto" });

// Display group → Goodreads shelves, widget sort order, and the date field the page shows.
const groups = {
  reading: { shelves: ["currently-reading"], sort: "date_updated", dateField: "updatedAt" },
  completed: { shelves: ["read"], sort: "date_read", dateField: "readAt" },
  dropped: { shelves: ["dropped", "did-not-finish", "didnotfinish", "dnf"], sort: "date_added", dateField: "updatedAt" },
  planToRead: { shelves: ["to-read"], sort: "date_added", dateField: "addedAt" },
  favorites: { shelves: ["favorites"], sort: "date_added", dateField: "addedAt" },
};

function arg(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx === -1 ? fallback : process.argv[idx + 1];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function decodeEntities(value = "") {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

async function get(url) {
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  // An AWS WAF challenge can arrive as a 2xx with this header and no content.
  if (!res.ok || res.status === 202 || res.headers.get("x-amzn-waf-action")) {
    throw new Error(`${res.status} ${res.statusText}${res.headers.get("x-amzn-waf-action") ? " (waf challenge)" : ""}: ${url}`);
  }
  return res.text();
}

async function fetchShelf(shelf, sort) {
  const params = new URLSearchParams({
    shelf,
    sort,
    order: "d",
    num_books: "100",
    show_title: "1",
    show_author: "1",
    show_cover: "1",
    show_rating: "1",
    // The widget output is cached per widget_id.
    widget_id: `mx${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
  });
  const js = await get(`https://www.goodreads.com/review/custom_widget/${USER_ID}?${params}`);
  const match = js.match(/var widget_code = '([\s\S]*?)'\n/);
  if (!match) throw new Error(`${shelf}: widget response has no widget_code`);
  const html = match[1].replace(/\\(["/'])/g, "$1").replace(/\\n/g, "\n");
  return html
    .split(/<div class="gr_custom_each_container_[^"]*">/)
    .slice(1)
    .map((block) => {
      const reviewId = block.match(/\/review\/show\/(\d+)/)?.[1];
      const title = block.match(/<div class="gr_custom_title_[^"]*">\s*<a[^>]*>([\s\S]*?)<\/a>/)?.[1];
      if (!reviewId || !title) throw new Error(`${shelf}: unrecognised widget entry`);
      const author = block.match(/<div class="gr_custom_author_[^"]*">\s*by\s*<a[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? "";
      const cover = block.match(/<img alt="[^"]*" border="0" src="([^"]+)"/)?.[1] ?? "";
      const bookId = cover.match(/\/books\/\d+[a-z]?\/(\d+)\./)?.[1] ?? "";
      return {
        reviewId,
        bookId,
        title: decodeEntities(title),
        author: decodeEntities(author),
        url: `https://www.goodreads.com/review/show/${reviewId}`,
        image: bookId ? cover.replace(/\._S[XY]\d+_\./, "._SX98_.") : "",
        rating: (block.match(/gr_flat_red_star_active/g) ?? []).length,
      };
    });
}

async function fetchDetails(bookId) {
  const html = await get(`https://www.goodreads.com/book/show/${bookId}`);
  const data = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)?.[1];
  const state = data ? JSON.parse(data).props?.pageProps?.apolloState : null;
  const book = state && Object.values(state).find((v) => v?.__typename === "Book" && String(v.legacyId) === bookId);
  // Merged editions can leave a stale id in the widget; record the lookup as done.
  if (!book) return { pages: null, averageRating: "", published: "", blurb: "" };
  const work = book.work?.__ref ? state[book.work.__ref] : null;
  const published = work?.details?.publicationTime ?? book.details?.publicationTime;
  return {
    pages: book.details?.numPages || null,
    averageRating: work?.stats?.averageRating ? work.stats.averageRating.toFixed(2) : "",
    published: published ? String(new Date(published).getUTCFullYear()) : "",
    blurb: blurbOpening(book.description ?? ""),
  };
}

// First sentence of the publisher blurb: the fallback description for a shelf book
// that has no curated line in src/data/book-descriptions.json.
function blurbOpening(html) {
  const text = html
    .replace(/<br\s*\/?>|<\/p>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const sentence = text.match(/^.{20,}?[.!?](?=\s|$)/)?.[0] ?? text;
  return sentence.length > 220 ? `${sentence.slice(0, 217).replace(/\s+\S*$/, "")}…` : sentence;
}

let previous = null;
try {
  previous = JSON.parse(fs.readFileSync(outPath, "utf8"));
} catch {
  previous = null;
}

// Per review id: first-seen date per group plus fetched book details.
const prevSeen = previous?.seen ?? {};
const firstWidgetSync = !previous?.seen;
const legacy = new Map();
if (firstWidgetSync) {
  for (const [key, books] of Object.entries(previous?.shelves ?? {})) {
    for (const book of books) {
      const reviewId = book.url?.match(/\/review\/show\/(\d+)/)?.[1];
      if (!reviewId) continue;
      const entry = legacy.get(reviewId) ?? { groups: {}, details: { pages: book.pages ?? null, averageRating: book.averageRating ?? "", published: book.published ?? "" } };
      entry.groups[key] = book[groups[key]?.dateField] || book.readAt || book.updatedAt || book.addedAt || "";
      legacy.set(reviewId, entry);
    }
  }
}

const seen = {};
const found = {};
const failures = [];
for (const [key, group] of Object.entries(groups)) {
  found[key] = [];
  for (const shelf of group.shelves) {
    try {
      found[key].push(...(await fetchShelf(shelf, group.sort)));
    } catch (error) {
      // A display group may list alternative shelf names; only the ones that exist answer.
      if (group.shelves.length > 1 && /^404 /.test(error.message)) continue;
      failures.push(error.message);
    }
    await sleep(1500);
  }
}

for (const key of Object.keys(groups)) {
  if (!ALLOW_EMPTY && found[key].length === 0 && (previous?.shelves?.[key]?.length ?? 0) > 0) {
    failures.push(`${key}: widget returned no books but ${previous.shelves[key].length} were shelved before (use --allow-empty if intended)`);
  }
}

// A book can sit on "read" and a did-not-finish shelf at once; it counts as dropped.
const droppedIds = new Set(found.dropped.map((book) => book.reviewId));
found.completed = found.completed.filter((book) => !droppedIds.has(book.reviewId));

const shelves = {};
for (const [key, group] of Object.entries(groups)) {
  const unique = [...new Map(found[key].map((book) => [book.reviewId, book])).values()];
  for (const book of unique) {
    const before = prevSeen[book.reviewId];
    const entry = (seen[book.reviewId] ??= {
      bookId: book.bookId,
      groups: {},
      ...(before?.details ? { details: before.details } : legacy.get(book.reviewId)?.details?.pages != null ? { details: legacy.get(book.reviewId).details } : {}),
    });
    entry.groups[key] = before?.groups?.[key] ?? legacy.get(book.reviewId)?.groups?.[key] ?? (firstWidgetSync ? "" : today);
  }
  const dated = unique.map((book, index) => ({ book, index, date: seen[book.reviewId].groups[key] }));
  if (group.shelves.length > 1) dated.sort((a, b) => b.date.localeCompare(a.date) || a.index - b.index);
  shelves[key] = dated.slice(0, LIMIT).map(({ book }) => book);
}

if (failures.length) {
  console.error(JSON.stringify({ out: outPath, written: false, failures }, null, 2));
  process.exit(1);
}

// Reading progress comes from public status updates. It is best-effort: a failed
// fetch keeps each book's last known progress instead of failing the shelf sync.
let progressById = null;
try {
  progressById = await fetchProgress(USER_SLUG);
} catch (error) {
  console.error(`progress: ${error.message} (keeping previous)`);
}
for (const book of shelves.reading) {
  const entry = seen[book.reviewId];
  const progress = progressById ? progressById.get(book.bookId) : prevSeen[book.reviewId]?.progress;
  if (progress) entry.progress = progress;
}

let detailFetches = 0;
for (const books of Object.values(shelves)) {
  for (const book of books) {
    const entry = seen[book.reviewId];
    // Details cached before blurbs existed are refetched once to pick one up.
    if ((entry.details && entry.details.blurb !== undefined) || !book.bookId || detailFetches >= MAX_DETAIL_FETCHES) continue;
    detailFetches += 1;
    try {
      entry.details = { ...entry.details, ...(await fetchDetails(book.bookId)) };
    } catch (error) {
      console.error(`details ${book.bookId}: ${error.message} (retrying next run)`);
    }
    await sleep(1500);
  }
}

const output = {};
for (const [key, books] of Object.entries(shelves)) {
  output[key] = books.map((book) => {
    const entry = seen[book.reviewId];
    const details = entry.details ?? {};
    return {
      id: book.bookId,
      title: book.title,
      author: book.author,
      url: book.url,
      image: book.image,
      rating: book.rating,
      averageRating: details.averageRating ?? "",
      [groups[key].dateField]: entry.groups[key],
      published: details.published ?? "",
      pages: details.pages ?? null,
      blurb: details.blurb ?? "",
      ...(key === "reading" && entry.progress ? { progress: entry.progress } : {}),
    };
  });
}

const content = { source: "goodreads", profileUrl: PROFILE_URL, shelves: output, seen };
const unchanged = previous && JSON.stringify({ source: previous.source, profileUrl: previous.profileUrl, shelves: previous.shelves, seen: previous.seen }) === JSON.stringify(content);
if (!unchanged) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), ...content }, null, 2)}\n`);
}

const counts = Object.fromEntries(Object.entries(output).map(([key, books]) => [key, books.length]));
console.log(JSON.stringify({ out: outPath, written: !unchanged, counts, detailFetches }, null, 2));
