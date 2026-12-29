import { Effect, Schema } from "@ryot-io/plugin-kit/effect";

import { catalogMessage } from "../../shared/messages.generated";
import { loadMediaApiState, writeMediaApiState } from "./api-collection";
import { normalizeMediaFailure, normalizeMediaRecords } from "./collection";
import type { MediaSourceInput, MediaSourceRecord } from "./collection-schemas";
import { type HttpHost, requestSourceJson, withSourceRequestOptions } from "./source-api";
import { adaptVestigoGame, Details, Games, isTracked } from "./vestigo";

const PAGE_SIZE = 20;

export const collectVestigo = Effect.fn(function* (input: MediaSourceInput, host: HttpHost) {
	const state = yield* loadMediaApiState(input, [
		{ page: 0, name: "", kind: "games", path: "games", context: { imported: [] } },
	]);
	const [task, ...tasks] = state.tasks;
	if (!task) {
		return yield* writeMediaApiState(state, [], input.itemIndex);
	}
	const apiUrl = String(input.settings["apiUrl"]).replace(/\/+$/, "");
	const requestHost = withSourceRequestOptions(
		host,
		typeof input.settings["allowInsecureConnections"] === "boolean"
			? input.settings["allowInsecureConnections"]
			: undefined,
	);
	const fetch = (path: string, query?: Record<string, string | number>) =>
		requestSourceJson(requestHost, "Vestigo", {
			path,
			baseUrl: `${apiUrl}/api/v1`,
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${String(input.settings["apiKey"])}`,
			},
			...(query ? { query } : {}),
		});
	const offset = task.page * PAGE_SIZE;
	const { total, items } = yield* fetch(task.path, {
		offset,
		sort: "playtime",
		limit: PAGE_SIZE,
	}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Games)));
	const games = items.filter(isTracked);
	const read = yield* Effect.forEach(
		games,
		(game) =>
			fetch(`games/${game.id}`).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Details)),
				Effect.map((details) => ({
					game,
					isRead: true,
					group: adaptVestigoGame(game, details, input.importedAt),
				})),
				Effect.orElseSucceed(() => ({ game, group: null, isRead: false })),
			),
		{ concurrency: 4 },
	);
	// Two editions can share an IGDB title. Games come most played first, so the first one counts.
	const imported = new Set(
		yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(task.context["imported"]),
	);
	const records: MediaSourceRecord[] = [];
	for (const [position, { game, group, isRead }] of read.entries()) {
		const itemIndex = input.itemIndex + position;
		if (!group) {
			records.push(
				normalizeMediaFailure({
					itemIndex,
					sourceLabel: game.title,
					sourceIdentifier: String(game.id),
					stage: isRead ? "input_transformation" : "source_fetch",
					detail: catalogMessage(
						isRead ? "import-failure.no-identifier" : "import-failure.fetch-failed",
					),
				}),
			);
			continue;
		}
		const { externalId } = group.entityRef;
		if (!imported.has(externalId)) {
			imported.add(externalId);
			records.push(
				...normalizeMediaRecords({ failures: [], entityGroups: [group] }, itemIndex, "vestigo"),
			);
		}
	}
	if (items.length && offset + items.length < total) {
		tasks.unshift({ ...task, page: task.page + 1, context: { imported: [...imported] } });
	}
	return yield* writeMediaApiState({ ...state, tasks }, records, input.itemIndex + games.length);
});
