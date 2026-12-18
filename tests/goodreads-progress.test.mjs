import assert from "node:assert/strict";
import test from "node:test";
import { parseProgress } from "../scripts/lib/goodreads-progress.mjs";

test("page updates give page, total, percent and date", () => {
	assert.deepEqual(
		parseProgress("Merulox is on page 60 of 239 of The Forbidden Laws of Reality", " Merulox is on page 60 of 239 … — Jun 28, 2026 12:05PM Add a comment"),
		{ page: 60, of: 239, percent: 25, at: "2026-06-28" },
	);
});

test("percent updates carry no page numbers", () => {
	assert.deepEqual(parseProgress("Merulox is 44% done with It Ends with Us (It Ends with Us, #1)", "— Feb 5, 2024 10:07AM"), {
		page: null,
		of: null,
		percent: 44,
		at: "2024-02-05",
	});
});

test("non-progress statuses and impossible numbers are ignored", () => {
	assert.equal(parseProgress("Merulox wants to read Zero to One"), null);
	assert.equal(parseProgress("Merulox is on page 300 of 239 of Something"), null);
	assert.equal(parseProgress("Merulox is 140% done with Something"), null);
});
