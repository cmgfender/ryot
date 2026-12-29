import { afterEach, describe, expect, it } from "bun:test";

import { Effect } from "@ryot-io/plugin-kit/effect";
import { it as effectIt } from "@ryot-io/testing/effect-test";

import { catalogMessage } from "../../shared/messages.generated";
import { stubHttpHost } from "../../tests/backend/imports/source-test-utils";
import { mediaFilesystem, mediaStageInput, resetMediaFilesystem } from "./ingestion.test-support";
import { adaptVestigoGame, type Details, type Game, isTracked } from "./vestigo";
import { collectVestigo } from "./vestigo-collection";

const importedAt = "2026-01-01T00:00:00.000Z";
const settings = { apiKey: "secret", apiUrl: "https://vestigo.test/" };

const game = (fields: Partial<typeof Game.Type> = {}): typeof Game.Type => ({
	id: 1,
	minutes: 0,
	notes: null,
	rating: null,
	played: null,
	title: "Hades",
	favorite: false,
	status: "unset",
	recent_minutes: 0,
	...fields,
});
const entry = (fields: Partial<(typeof Details.Type)["entries"][number]> = {}) => ({
	kind: "synced",
	excluded: false,
	playtime_min: 60,
	platform_label: null,
	...fields,
});
const details = (
	fields: Partial<Omit<typeof Details.Type, "dates">> & {
		dates?: Partial<(typeof Details.Type)["dates"]>;
	} = {},
): typeof Details.Type => ({
	entries: [],
	meta: { igdb_id: 113112 },
	...fields,
	dates: {
		beaten: { on: null },
		started: { on: null },
		dropped: { on: null },
		completed: { on: null },
		...fields.dates,
	},
});

afterEach(resetMediaFilesystem);

describe("adaptVestigoGame", () => {
	it("keeps the dates, playtime, platform, rating, notes and favorite of a finished game", () => {
		expect(
			adaptVestigoGame(
				game({ rating: 9, favorite: true, notes: "Great", status: "completed" }),
				details({
					entries: [entry({ playtime_min: 90, platform_label: "Nintendo Switch" })],
					dates: { started: { on: "2025-03-01" }, completed: { on: "2025-04-02" } },
				}),
				importedAt,
			),
		).toEqual({
			itemIndex: 0,
			collectionMemberships: [{ collectionName: "Favorites" }],
			entityRef: {
				kind: "resolved",
				sourceLabel: "Hades",
				externalId: "113112",
				entitySchemaSlug: "video-game",
				providerSlug: "video-game.igdb",
			},
			events: [
				{
					eventSchemaSlug: "complete",
					occurredAt: "2025-04-02T00:00:00.000Z",
					properties: {
						timeSpent: 90,
						calendarDate: "2025-04-02",
						platform: "Nintendo Switch",
						completionExtent: "completionist",
						startedOn: "2025-03-01T00:00:00.000Z",
					},
				},
				{
					eventSchemaSlug: "review",
					occurredAt: "2025-04-02T00:00:00.000Z",
					properties: { rating: 90, text: "Great" },
				},
			],
		});
	});

	it.each([
		[{ minutes: 5, status: "backlog" }, "backlog", {}],
		[{ status: "playing" }, "progress", { dateUnknown: true }],
		[{ status: "paused" }, "on_hold", { dateUnknown: true }],
		[{ status: "dropped" }, "dropped", { dateUnknown: true }],
		[{ status: "beaten" }, "complete", { dateUnknown: true, completionExtent: "mainStory" }],
		[{ minutes: 5, recent_minutes: 5 }, "progress", { dateUnknown: true }],
		[{ minutes: 5 }, "on_hold", { dateUnknown: true }],
		[{ played: true }, "on_hold", { dateUnknown: true }],
	])("maps %j to %s", (fields, eventSchemaSlug, properties) => {
		expect(adaptVestigoGame(game(fields), details(), importedAt)?.events).toEqual([
			{ properties, eventSchemaSlug, occurredAt: importedAt },
		]);
	});

	it("leaves a date without a day, and the date of another status, unknown", () => {
		const dates = {
			started: { on: "2025" },
			dropped: { on: "2025-04" },
			beaten: { on: "2025-01-01" },
		};
		expect(
			adaptVestigoGame(game({ status: "dropped" }), details({ dates }), importedAt)?.events,
		).toEqual([
			{ occurredAt: importedAt, eventSchemaSlug: "dropped", properties: { dateUnknown: true } },
		]);
	});

	it("adds up copies without assumed or excluded playtime, and names no platform for several", () => {
		const entries = [
			entry({ playtime_min: 10, platform_label: "Nintendo Switch" }),
			entry({ playtime_min: 20 }),
			entry({ kind: "assumed", playtime_min: 400 }),
			entry({ excluded: true, playtime_min: 800 }),
		];
		expect(
			adaptVestigoGame(game({ status: "playing" }), details({ entries }), importedAt)?.events[0]
				?.properties,
		).toEqual({ timeSpent: 30, dateUnknown: true });
	});

	it("ignores the platform of a copy that was never played", () => {
		const entries = [
			entry({ playtime_min: 0, platform_label: "GOG" }),
			entry({ platform_label: "Nintendo Switch" }),
		];
		expect(
			adaptVestigoGame(game({ status: "playing" }), details({ entries }), importedAt)?.events[0]
				?.properties,
		).toMatchObject({ platform: "Nintendo Switch" });
	});

	it("has no title for a game without an IGDB match", () => {
		expect(adaptVestigoGame(game(), details({ meta: null }), importedAt)).toBeNull();
		expect(adaptVestigoGame(game(), details({ meta: { igdb_id: null } }), importedAt)).toBeNull();
	});

	it("does not track a game that is only owned", () => {
		expect(isTracked(game())).toBe(false);
		expect(isTracked(game({ minutes: 1 }))).toBe(true);
		expect(isTracked(game({ played: true }))).toBe(true);
	});
});

const runVestigo = Effect.fn(function* (
	respond: (path: string, query: URLSearchParams) => unknown,
) {
	const fs = mediaFilesystem({});
	const input = mediaStageInput({ settings });
	const records = [];
	const calls: string[] = [];
	const host = stubHttpHost(({ url, path }) => {
		calls.push(`${path}${url.search}`);
		return { body: respond(path, url.searchParams) };
	});
	for (let step = 0; step < 10; step++) {
		const result = yield* collectVestigo(input, host);
		records.push(...(yield* fs.records()));
		if (result.done) {
			break;
		}
		fs.files.set("carry", fs.scratch.get("state.json") ?? new Uint8Array());
		Object.assign(input, {
			itemIndex: result.itemIndex,
			ingestionArtifacts: { runId: "run", captures: { carry: "carry" } },
		});
	}
	return { calls, records };
});

describe("collectVestigo", () => {
	effectIt.live("reads every page and the details of tracked games only", () =>
		Effect.gen(function* () {
			const games = Array.from({ length: 41 }, (_, index) =>
				game({ id: index, title: `Game ${index}`, minutes: index === 3 ? 0 : 10 }),
			);
			const { calls, records } = yield* runVestigo((path, query) => {
				const offset = Number(query.get("offset"));
				return path === "/api/v1/games"
					? { total: games.length, items: games.slice(offset, offset + 20) }
					: details({ meta: { igdb_id: 1000 + Number(path.split("/").at(-1)) } });
			});
			expect(calls.filter((call) => call.includes("?"))).toEqual([
				"/api/v1/games?offset=0&sort=playtime&limit=20",
				"/api/v1/games?offset=20&sort=playtime&limit=20",
				"/api/v1/games?offset=40&sort=playtime&limit=20",
			]);
			expect(calls).not.toContain("/api/v1/games/3");
			expect(records.filter((record) => record.group)).toHaveLength(40);
			expect(new Set(records.map((record) => record.itemIndex)).size).toBe(40);
		}),
	);

	effectIt.live("reports games that cannot be matched or read and keeps the rest", () =>
		Effect.gen(function* () {
			const items = [1, 2, 3].map((id) => game({ id, minutes: 10, title: `Game ${id}` }));
			const { records } = yield* runVestigo((path) => {
				if (path === "/api/v1/games") {
					return { items, total: items.length };
				}
				if (path.endsWith("/1")) {
					return details({ meta: null });
				}
				return path.endsWith("/2") ? { error: "unreadable" } : details();
			});
			expect(records.flatMap(({ group }) => (group ? [group.entityRef.sourceLabel] : []))).toEqual([
				"Game 3",
			]);
			expect(
				records.flatMap(({ failure }) =>
					failure ? [[failure.sourceLabel, failure.stage, failure.detail]] : [],
				),
			).toEqual([
				["Game 1", "input_transformation", catalogMessage("import-failure.no-identifier")],
				["Game 2", "source_fetch", catalogMessage("import-failure.fetch-failed")],
			]);
		}),
	);

	effectIt.live("keeps only the most played of games that are one title on IGDB", () =>
		Effect.gen(function* () {
			const games = Array.from({ length: 22 }, (_, index) =>
				game({ id: index, minutes: 100 - index, title: `Game ${index}` }),
			);
			const { records } = yield* runVestigo((path, query) => {
				const offset = Number(query.get("offset"));
				return path === "/api/v1/games"
					? { total: games.length, items: games.slice(offset, offset + 20) }
					: details({ meta: { igdb_id: Number(path.split("/").at(-1)) % 20 || 113112 } });
			});
			const labels = records.flatMap(({ group }) => (group ? [group.entityRef.sourceLabel] : []));
			expect(labels).toHaveLength(20);
			expect(labels).toContain("Game 1");
			expect(labels).not.toContain("Game 20");
			expect(labels).not.toContain("Game 21");
		}),
	);

	effectIt.live("sends the token and the certificate choice to the server", () =>
		Effect.gen(function* () {
			mediaFilesystem({});
			const calls: unknown[] = [];
			const host = stubHttpHost(({ url, options }) => {
				calls.push({ options, url: url.href });
				return { body: { total: 0, items: [] } };
			});
			const input = mediaStageInput({ settings: { ...settings, allowInsecureConnections: true } });
			expect((yield* collectVestigo(input, host)).done).toBe(true);
			expect(calls).toEqual([
				{
					url: "https://vestigo.test/api/v1/games?offset=0&sort=playtime&limit=20",
					options: {
						allowInsecureConnections: true,
						headers: { Accept: "application/json", Authorization: "Bearer secret" },
					},
				},
			]);
		}),
	);
});
