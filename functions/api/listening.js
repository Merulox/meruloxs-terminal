// Rolling-window listening rankings (top artists/tracks/albums per period, totals).
// Published to SITE_CONTROL["listening:v1"] by ~/scripts/listenbrainz-sync on navi,
// which mirrors ListenBrainz locally: ListenBrainz's own stats are calendar ranges
// computed in batches, and Last.fm reads need a paid key since 2026-12-01.
export const LISTENING_KEY = "listening:v1";

export async function onRequestGet({ env }) {
	try {
		const raw = env?.SITE_CONTROL ? await env.SITE_CONTROL.get(LISTENING_KEY) : null;
		if (raw !== null) {
			return new Response(raw, {
				headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
			});
		}
	} catch {
		/* fall through to 503 */
	}
	return Response.json({ error: "Listening data unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
}
