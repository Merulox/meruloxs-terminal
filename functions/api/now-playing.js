// What merulox is playing on Spotify right now.
// Secrets (Pages): SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN, minted once by
// ~/scripts/spotify-auth (scope user-read-currently-playing). Spotify may rotate the refresh token;
// the newest one is kept in SITE_CONTROL and wins over the secret. The access token is cached in KV
// until shortly before it expires, and each answer is edge-cached briefly so visitors share calls.
export const REFRESH_KEY = "spotify:refresh_token";
export const ACCESS_KEY = "spotify:access_token";
const CACHE_SECONDS = 15;
const NOT_PLAYING = { playing: false };

function respond(body, status = 200) {
	return Response.json(body, {
		status,
		headers: { "Cache-Control": status === 200 ? `public, max-age=${CACHE_SECONDS}` : "no-store" },
	});
}

export function parseCurrentlyPlaying(data) {
	const item = data?.item;
	if (!data?.is_playing || data.currently_playing_type !== "track" || !item) return NOT_PLAYING;
	const images = item.album?.images ?? [];
	return {
		playing: true,
		track: {
			name: item.name ?? "",
			artists: (item.artists ?? []).map((artist) => artist.name).filter(Boolean),
			album: item.album?.name ?? "",
			url: item.external_urls?.spotify ?? null,
			image: (images.find((image) => image.width && image.width <= 300) ?? images[0])?.url ?? null,
			progressMs: data.progress_ms ?? null,
			durationMs: item.duration_ms ?? null,
		},
	};
}

async function refreshAccessToken(env) {
	const refreshToken = (await env.SITE_CONTROL?.get(REFRESH_KEY)) ?? env.SPOTIFY_REFRESH_TOKEN;
	const res = await fetch("https://accounts.spotify.com/api/token", {
		method: "POST",
		headers: {
			Authorization: `Basic ${btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)}`,
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
	});
	if (!res.ok) throw new Error(`spotify token ${res.status}`);
	const token = await res.json();
	if (token.refresh_token && token.refresh_token !== refreshToken) {
		await env.SITE_CONTROL?.put(REFRESH_KEY, token.refresh_token);
	}
	// Keep a margin so a cached token never expires mid-request; KV needs a TTL of at least 60 s.
	await env.SITE_CONTROL?.put(ACCESS_KEY, token.access_token, {
		expirationTtl: Math.max(60, (token.expires_in ?? 3600) - 120),
	});
	return token.access_token;
}

function currentlyPlaying(accessToken) {
	return fetch("https://api.spotify.com/v1/me/player/currently-playing", {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
}

export async function nowPlaying(env) {
	let accessToken = (await env.SITE_CONTROL?.get(ACCESS_KEY)) ?? (await refreshAccessToken(env));
	let res = await currentlyPlaying(accessToken);
	if (res.status === 401) {
		accessToken = await refreshAccessToken(env);
		res = await currentlyPlaying(accessToken);
	}
	if (res.status === 204) return NOT_PLAYING; // nothing playing, or a private session
	if (!res.ok) throw new Error(`spotify currently-playing ${res.status}`);
	return parseCurrentlyPlaying(await res.json());
}

export async function onRequestGet(context) {
	const { env, request } = context;
	if (!env?.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET || !env.SPOTIFY_REFRESH_TOKEN) {
		return respond({ error: "Now playing unavailable" }, 503);
	}
	const cache = typeof caches === "undefined" ? null : caches.default;
	const cacheKey = new Request(new URL("/api/now-playing", request.url));
	const cached = await cache?.match(cacheKey);
	if (cached) return cached;
	try {
		const response = respond(await nowPlaying(env));
		context.waitUntil?.(cache?.put(cacheKey, response.clone()));
		return response;
	} catch {
		return respond({ error: "Now playing unavailable" }, 503);
	}
}
