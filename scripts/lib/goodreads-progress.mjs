// Reading progress from the public Goodreads status-update list. The list sits behind
// a JavaScript bot challenge, so it is read through headless Chromium.
import { evaluateRendered } from "./headless-chromium.mjs";

const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };

// Page-side: one record per status update, newest first. Null until the list renders.
const STATUS_EXPRESSION = `(() => {
  if (document.readyState === "loading" || !/Recent Status Updates/.test(document.title)) return null;
  const total = Number(document.title.match(/of (\\d+)\\s*$/)?.[1] ?? 0);
  const items = [...document.querySelectorAll(".user_status_header")].map((header) => {
    const item = header.closest(".elementList") ?? header.parentElement;
    return {
      bookId: header.querySelector('a[href*="/book/show/"]')?.getAttribute("href")?.match(/\\/book\\/show\\/(\\d+)/)?.[1] ?? null,
      text: header.textContent.replace(/\\s+/g, " ").trim(),
      itemText: (item?.textContent ?? "").replace(/\\s+/g, " "),
    };
  });
  return { total, items };
})()`;

/**
 * "is on page 60 of 239 of …" or "is 44% done with …" → progress, else null.
 * @param {string} text
 * @param {string} [itemText] text around the status; carries the "— Jun 28, 2026" date
 */
export function parseProgress(text, itemText = "") {
  const dateMatch = itemText.match(/—\s*([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/);
  const at = dateMatch && MONTHS[dateMatch[1]] ? `${dateMatch[3]}-${String(MONTHS[dateMatch[1]]).padStart(2, "0")}-${dateMatch[2].padStart(2, "0")}` : "";
  const page = text.match(/\bis on page (\d+) of (\d+)\b/);
  if (page) {
    const current = Number(page[1]);
    const total = Number(page[2]);
    if (!total || current > total) return null;
    return { page: current, of: total, percent: Math.round((current / total) * 100), at };
  }
  const percent = text.match(/\bis (\d{1,3})% done\b/);
  if (percent && Number(percent[1]) <= 100) return { page: null, of: null, percent: Number(percent[1]), at };
  return null;
}

/**
 * Latest progress per Goodreads book id.
 * @param {string} userSlug e.g. "158374147-merulox"
 * @returns {Promise<Map<string, {page: number|null, of: number|null, percent: number, at: string}>>}
 */
export async function fetchProgress(userSlug) {
  const { total, items } = await evaluateRendered(`https://www.goodreads.com/user_status/list/${userSlug}`, STATUS_EXPRESSION);
  // A list that reports updates but yields none means the markup changed.
  if (total > 0 && items.length === 0) throw new Error(`status list reports ${total} updates but none were parsed`);
  const latest = new Map();
  for (const status of items) {
    const progress = status.bookId && parseProgress(status.text, status.itemText);
    if (progress && !latest.has(status.bookId)) latest.set(status.bookId, progress);
  }
  return latest;
}
