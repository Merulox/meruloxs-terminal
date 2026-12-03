const MAX_ARCHIVE_ID = 80;

/** Stable archive key for a project or money-scheme name; shared by page, editor, and API. */
export function archiveId(name) {
	return name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_ARCHIVE_ID)
		.replace(/-+$/g, "");
}
