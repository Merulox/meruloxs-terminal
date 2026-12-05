import assert from "node:assert/strict";
import test from "node:test";
import { ACCESS_KEY, REFRESH_KEY, onRequestGet } from "../functions/api/now-playing.js";

const SECRETS = { SPOTIFY_CLIENT_ID: "id", SPOTIFY_CLIENT_SECRET: "secret", SPOTIFY_REFRESH_TOKEN: "refresh-0" };

function kv(initial = {}) {
	const store = new Map(Object.entries(initial));
	return { store, get: async (key) => store.get(key) ?? null, put: async (key, value) => void store.set(key, value) };
}

const TRACK = {
	is_playing: true,
	currently_playing_type: "track",
	progress_ms: 1000,
	item: {
		name: "Kills",
		duration_ms: 248192,
		artists: [{ name: "OsamaSon" }],
		album: { name: "Flex Musix", images: [{ url: "big", width: 640 }, { url: "mid", width: 300 }] },
		external_urls: { spotify: "https://open.spotify.com/track/x" },
	},
};

// Scripted Spotify: token endpoint answers `tokens` in order; player answers `player` in order.
function mockSpotify({ tokens = [], player = [] }) {
	const calls = [];
	globalThis.fetch = async (url, init = {}) => {
		calls.push({ url: String(url), auth: init.headers?.Authorization, body: init.body?.toString() });
		if (String(url).includes("accounts.spotify.com")) return Response.json(tokens.shift());
		const next = player.shift();
		return typeof next === "number" ? new Response(null, { status: next }) : Response.json(next);
	};
	return calls;
}

async function call(env) {
	const res = await onRequestGet({ env, request: new Request("https://merulox.com/api/now-playing") });
	return { status: res.status, body: await res.json() };
}

test("reports the playing track using a cached access token", async () => {
	const calls = mockSpotify({ player: [TRACK] });
	const { status, body } = await call({ ...SECRETS, SITE_CONTROL: kv({ [ACCESS_KEY]: "cached" }) });
	assert.equal(status, 200);
	assert.deepEqual(body, {
		playing: true,
		track: {
			name: "Kills",
			artists: ["OsamaSon"],
			album: "Flex Musix",
			url: "https://open.spotify.com/track/x",
			image: "mid",
			progressMs: 1000,
			durationMs: 248192,
		},
	});
	assert.equal(calls.length, 1);
	assert.equal(calls[0].auth, "Bearer cached");
});

test("nothing playing, paused, private session and non-track items all read as not playing", async () => {
	for (const answer of [204, { ...TRACK, is_playing: false }, { ...TRACK, currently_playing_type: "episode" }]) {
		mockSpotify({ player: [answer] });
		const { status, body } = await call({ ...SECRETS, SITE_CONTROL: kv({ [ACCESS_KEY]: "cached" }) });
		assert.equal(status, 200);
		assert.deepEqual(body, { playing: false });
	}
});

test("an expired access token is refreshed once and a rotated refresh token is kept", async () => {
	const site = kv({ [ACCESS_KEY]: "stale" });
	const calls = mockSpotify({
		tokens: [{ access_token: "fresh", expires_in: 3600, refresh_token: "refresh-1" }],
		player: [401, TRACK],
	});
	const { body } = await call({ ...SECRETS, SITE_CONTROL: site });
	assert.equal(body.playing, true);
	assert.match(calls[1].body, /refresh_token=refresh-0/);
	assert.equal(calls[2].auth, "Bearer fresh");
	assert.equal(site.store.get(ACCESS_KEY), "fresh");
	assert.equal(site.store.get(REFRESH_KEY), "refresh-1");

	// The rotated token wins over the original secret on the next refresh.
	site.store.delete(ACCESS_KEY);
	const next = mockSpotify({ tokens: [{ access_token: "fresher", expires_in: 3600 }], player: [204] });
	await call({ ...SECRETS, SITE_CONTROL: site });
	assert.match(next[0].body, /refresh_token=refresh-1/);
});

test("missing secrets or a Spotify failure answer 503 without caching", async () => {
	assert.equal((await call({ SITE_CONTROL: kv() })).status, 503);
	mockSpotify({ player: [500] });
	const res = await onRequestGet({
		env: { ...SECRETS, SITE_CONTROL: kv({ [ACCESS_KEY]: "cached" }) },
		request: new Request("https://merulox.com/api/now-playing"),
	});
	assert.equal(res.status, 503);
	assert.equal(res.headers.get("Cache-Control"), "no-store");
});
