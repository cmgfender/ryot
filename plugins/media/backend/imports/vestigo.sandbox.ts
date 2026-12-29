import { defineOperation } from "@ryot-io/plugin-backend-sdk/operation";
import { Effect } from "@ryot-io/plugin-kit/effect";

import { recoverMediaApiTask } from "./api-collection";
import { MediaSourceInput, MediaSourceOutput } from "./collection-schemas";
import { collectVestigo } from "./vestigo-collection";

export default defineOperation({
	slug: "import.vestigo",
	input: MediaSourceInput,
	output: MediaSourceOutput,
	name: "Collect Vestigo history",
	run: (input, host) =>
		collectVestigo(input, host).pipe(
			Effect.catch((error) => recoverMediaApiTask(input, error, "Vestigo")),
			Effect.map((output) => ({ output })),
		),
});
