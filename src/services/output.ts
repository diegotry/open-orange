import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { type Spinner, startSpinner } from "../cli/spinner.js";
import type { Theme } from "../cli/theme.js";
import type { DeployEvent } from "../deploy/events.js";

/** A command failed. The last event of a failed command. `hint` is set for invalid arguments. */
export interface FailureEvent {
	readonly type: "failure";
	readonly message: string;
	readonly hint?: string;
}

/** Every event a command emits. Each command that moves onto `Output` adds its events here. */
export type OutputEvent = DeployEvent | FailureEvent;

export interface OutputShape {
	readonly emit: (event: OutputEvent) => Effect.Effect<void>;
	// A status line that the next one replaces, such as upload progress. `undefined` clears it.
	// Synchronous, because the upload calls it from a file stream's callback, outside any fiber.
	readonly progress: (text: string | undefined) => void;
}

/** Where a command's events go: rendered for a person, printed as JSON Lines, or handed to a caller. */
export class Output extends Context.Service<Output, OutputShape>()("open-orange/Output") {}

export interface OutputIo {
	error(message: string): void;
	log(message: string): void;
}

/** One line of human output. Results go to stdout, and warnings and errors to stderr. */
export interface HumanLine {
	readonly stream: "stderr" | "stdout";
	readonly text: string;
}

/**
 * Renders events with `render`, and progress as a spinner on an interactive stderr. A line printed
 * while the spinner runs appears above it.
 */
export function humanOutputLayer(io: OutputIo, theme: Theme, render: (event: OutputEvent) => readonly HumanLine[]): Layer.Layer<Output> {
	return Layer.sync(Output, () => {
		let spinner: Spinner | undefined;
		const write = (lines: readonly HumanLine[]): void => {
			for (const line of lines) (line.stream === "stdout" ? io.log : io.error)(line.text);
		};
		return Output.of({
			emit: (event) =>
				Effect.sync(() => {
					const lines = render(event);
					if (spinner === undefined) write(lines);
					else spinner.interrupt(() => write(lines));
				}),
			progress: (text) => {
				if (text === undefined) {
					spinner?.stop();
					spinner = undefined;
				} else if (spinner === undefined) {
					spinner = startSpinner(process.stderr, theme, text);
				} else {
					spinner.update(text);
				}
			},
		});
	});
}

/** Prints each event as one JSON object per line on stdout, as `orange doctor --json` does. */
export function jsonOutputLayer(io: OutputIo): Layer.Layer<Output> {
	return Layer.succeed(
		Output,
		Output.of({
			emit: (event) => Effect.sync(() => io.log(JSON.stringify(event))),
			progress: () => {},
		}),
	);
}
