#!/usr/bin/env node
// Resolves each curriculum book (src/data/books.json) to its Goodreads book page via
// Goodreads' public search autocomplete, and records it in src/data/book-links.json.
// A candidate is accepted only when its author contains the book's first author's
// surname and its main title (before any subtitle) equals the book's main title, which
// rules out companion books, bundles, summaries and study guides credited to the same
// author. Among the accepted candidates the most-rated edition wins. Existing entries
// are kept, and OVERRIDES pins books Goodreads search cannot match (null: not on
// Goodreads, so the page shows no link); books that still cannot be matched are listed
// and the script exits 1 so the build guard is not silently satisfied.
import fs from "node:fs";

const outPath = "src/data/book-links.json";
const paths = JSON.parse(fs.readFileSync("src/data/books.json", "utf8"));
const links = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, "utf8")) : {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const OVERRIDES = {
  // Goodreads credits the book to Anton Bilton, one of its editors.
  "DMT Dialogues": "https://www.goodreads.com/book/show/36254370-dmt-dialogues",
  // Grinberg-Zylberbaum's four-volume series has no Goodreads entry.
  "Psicobiofísica (Vol. 1–4)": null,
  // Listed as "El espacio y la conciencia".
  "El espacio de la conciencia": "https://www.goodreads.com/book/show/243039850-el-espacio-y-la-conciencia-space-and-consciousness-psicofisiolog-a-de",
  // Goodreads splits the two volumes; the curriculum means volume 1.
  "An Introduction to Probability Theory": "https://www.goodreads.com/book/show/2378167.An_Introduction_to_Probability_Theory_and_Its_Applications_Volume_1",
};

const strip = (value) =>
  value.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const mainTitle = (title) => strip(title.split(/:| \(/)[0]).replace(/^(the|a|an) /, "");
const surname = (author) => strip(author.split(/\s*(?:&|,| and | et al)\s*/)[0]).split(" ").at(-1);
const DERIVATIVE = /\b(summary|study guide|workbook|analysis of|sparknotes|cliffsnotes)\b/;

function accept(book, candidate) {
  const author = strip(candidate.author?.name ?? "");
  const title = strip(candidate.title ?? "");
  if (DERIVATIVE.test(title)) return false;
  // Either listed author may be the one Goodreads credits first.
  const surnames = book.author.split(/\s*(?:&|,| and )\s*/).map((name) => surname(name)).filter(Boolean);
  if (!surnames.some((name) => author.includes(name))) return false;
  return mainTitle(candidate.bookTitleBare ?? candidate.title) === mainTitle(book.title);
}

async function search(query) {
  const response = await fetch(`https://www.goodreads.com/book/auto_complete?format=json&q=${encodeURIComponent(query)}`, {
    headers: { "User-Agent": "merulox-reading-sync/2.0 (+https://merulox.com/reading/)" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const books = [...new Map(paths.flatMap((path) => path.books).map((book) => [book.title, book])).values()];
const unmatched = [];
for (const book of books) {
  if (book.title in links) continue;
  if (book.title in OVERRIDES) {
    links[book.title] = OVERRIDES[book.title];
    continue;
  }
  let match = null;
  const firstAuthor = book.author.split(/\s*(?:&|,| and )\s*/)[0];
  for (const query of [`${book.title} ${firstAuthor}`, book.title.split(/:| \(/)[0]]) {
    const accepted = (await search(query)).filter((candidate) => accept(book, candidate));
    match = accepted.sort((a, b) => (b.ratingsCount ?? 0) - (a.ratingsCount ?? 0))[0];
    await sleep(800);
    if (match) break;
  }
  if (match) links[book.title] = `https://www.goodreads.com${match.bookUrl.split("?")[0]}`;
  else unmatched.push(`${book.title} — ${book.author}`);
}

const sorted = Object.fromEntries(Object.entries(links).sort(([a], [b]) => a.localeCompare(b)));
fs.writeFileSync(outPath, `${JSON.stringify(sorted, null, 2)}\n`);
console.log(JSON.stringify({ books: books.length, linked: Object.keys(sorted).length, unmatched }, null, 2));
process.exit(unmatched.length ? 1 : 0);
