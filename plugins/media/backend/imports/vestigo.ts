import { Schema } from "@ryot-io/plugin-kit/effect";

import type { GameCompletionExtent } from "../../shared/video-game";
import { consumptionDatePrecision, parseDateWithFormat } from "./dates";
import { createReviewEvent, normalizeRating } from "./helpers";
import type { ImportMediaEvent } from "./schemas";

export const Game = Schema.Struct({
	id: Schema.Int,
	title: Schema.String,
	status: Schema.String,
	minutes: Schema.Finite,
	favorite: Schema.Boolean,
	recent_minutes: Schema.Finite,
	notes: Schema.NullOr(Schema.String),
	rating: Schema.NullOr(Schema.Finite),
	played: Schema.NullOr(Schema.Boolean),
});
export const Games = Schema.Struct({ total: Schema.Int, items: Schema.Array(Game) });

const PlayDate = Schema.Struct({ on: Schema.NullOr(Schema.String) });
export const Details = Schema.Struct({
	meta: Schema.NullOr(Schema.Struct({ igdb_id: Schema.optional(Schema.NullOr(Schema.Int)) })),
	dates: Schema.Struct({
		beaten: PlayDate,
		started: PlayDate,
		dropped: PlayDate,
		completed: PlayDate,
	}),
	entries: Schema.Array(
		Schema.Struct({
			kind: Schema.String,
			excluded: Schema.Boolean,
			playtime_min: Schema.Finite,
			platform_label: Schema.NullOr(Schema.String),
		}),
	),
});

type Game = typeof Game.Type;
type Details = typeof Details.Type;

const lifecycle = (
	game: Game,
): null | {
	completionExtent?: GameCompletionExtent;
	date?: "beaten" | "dropped" | "completed";
	slug: "backlog" | "dropped" | "on_hold" | "complete" | "progress";
} => {
	switch (game.status) {
		case "paused":
			return { slug: "on_hold" };
		case "beaten":
			return { date: "beaten", slug: "complete", completionExtent: "mainStory" };
		case "backlog":
			return { slug: "backlog" };
		case "playing":
			return { slug: "progress" };
		case "dropped":
			return { slug: "dropped", date: "dropped" };
		case "completed":
			return { slug: "complete", date: "completed", completionExtent: "completionist" };
		default:
			if (!game.played && !game.minutes) {
				return null;
			}
			return { slug: game.recent_minutes ? "progress" : "on_hold" };
	}
};

/** Whether the game has a status or playtime, rather than only being owned. */
export const isTracked = (game: Game) => lifecycle(game) !== null;

const lifecycleEvent = (
	game: Game,
	details: Details,
	importedAt: string,
): null | ImportMediaEvent => {
	const state = lifecycle(game);
	if (!state) {
		return null;
	}
	// Assumed playtime is Vestigo's guess for platforms that report none.
	const copies = details.entries.filter((entry) => !entry.excluded && entry.kind !== "assumed");
	const timeSpent = copies.reduce((total, entry) => total + entry.playtime_min, 0);
	if (state.slug === "backlog") {
		return { properties: {}, occurredAt: importedAt, eventSchemaSlug: "backlog" };
	}
	const platforms = new Set(
		copies.filter((entry) => entry.playtime_min > 0).map((entry) => entry.platform_label),
	);
	const [platform] = platforms;
	const startedOn = parseDateWithFormat(details.dates.started.on ?? "", "YYYY-MM-DD");
	const endedOn = state.date ? details.dates[state.date].on : null;
	return {
		eventSchemaSlug: state.slug,
		occurredAt: parseDateWithFormat(endedOn ?? "", "YYYY-MM-DD") ?? importedAt,
		properties: {
			...consumptionDatePrecision(endedOn),
			...(timeSpent ? { timeSpent } : {}),
			...(startedOn ? { startedOn } : {}),
			...(platforms.size === 1 && platform ? { platform } : {}),
			...(state.completionExtent ? { completionExtent: state.completionExtent } : {}),
		},
	};
};

/** The game's Ryot title, or null when Vestigo has not matched the game to IGDB. */
export const adaptVestigoGame = (game: Game, details: Details, importedAt: string) => {
	const igdbId = details.meta?.igdb_id;
	if (!igdbId) {
		return null;
	}
	const event = lifecycleEvent(game, details, importedAt);
	const review = createReviewEvent({
		text: game.notes,
		occurredAt: event?.occurredAt ?? importedAt,
		rating: normalizeRating(String(game.rating ?? ""), 10),
	});
	return {
		itemIndex: 0,
		events: [event, review].filter((value) => value !== null),
		collectionMemberships: game.favorite ? [{ collectionName: "Favorites" }] : [],
		entityRef: {
			sourceLabel: game.title,
			kind: "resolved" as const,
			externalId: String(igdbId),
			entitySchemaSlug: "video-game",
			providerSlug: "video-game.igdb",
		},
	};
};
