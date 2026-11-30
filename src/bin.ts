#!/usr/bin/env node
import { resolve } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { commandRegistry } from "./command-registry.js";
import { dropOutputAfterReaderCloses } from "./cli/closed-output.js";
import { issueReportText, issueUrl, renderIssueLine, shouldOfferIssueReport } from "./cli/issue-report.js";
import { defaultIo, moveOrangeCommandFirst, orangeOnlyCommands, runOrange } from "./cli/run-orange.js";
import { hasWranglerUpdateCheckStarted, quietWranglerUpdateHint } from "./config/load-wrangler.js";

export { runOrange } from "./cli/run-orange.js";

// A write callback runs after every earlier write on the stream is flushed, so
// process.exit() cannot cut off piped output.
function flushStandardStreams(): Promise<void> {
	const flush = (stream: NodeJS.WriteStream): Promise<void> =>
		new Promise((resolveFlush) => stream.write("", () => resolveFlush()));
	return Promise.all([flush(process.stdout), flush(process.stderr)]).then(() => undefined);
}

const invokedPath = process.argv[1];
if (
	invokedPath !== undefined &&
	realpathSync(resolve(invokedPath)) === realpathSync(fileURLToPath(import.meta.url))
) {
	dropOutputAfterReaderCloses(process.stdout);
	dropOutputAfterReaderCloses(process.stderr);
	quietWranglerUpdateHint();
	const args = process.argv.slice(2);
	const context = { args, cwd: process.cwd(), env: process.env };
	// Only a name Orange knows goes in the report. Any other argument can hold anything.
	const firstArgument = moveOrangeCommandFirst(args)[0] ?? "";
	const command = commandRegistry.has(firstArgument) || orangeOnlyCommands.has(firstArgument) ? firstArgument : "command";
	const printIssueLine = (errorText: string): void => {
		console.error(renderIssueLine(issueUrl(command, errorText, context), process.stderr));
	};
	process.on("uncaughtExceptionMonitor", (error) => printIssueLine(error.stack ?? error.message));
	let lastError = "";
	const exitCode = await runOrange(args, {
		...defaultIo,
		error(message) {
			lastError = message;
			defaultIo.error(message);
		},
	});
	process.exitCode = exitCode;
	if (shouldOfferIssueReport(exitCode)) printIssueLine(issueReportText(lastError));
	if (hasWranglerUpdateCheckStarted()) {
		await flushStandardStreams();
		process.exit(exitCode);
	}
}
