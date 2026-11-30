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

/** @internal */
export interface OutputIo {
	error(message: string): void;
	log(message: string): void;
}

/** One line of human output. Results go to stdout, and warnings and errors to stderr. @internal */
export interface HumanLine {
	readonly stream: "stderr" | "stdout";
	readonly text: string;
}

/**
 * Renders events with `render`, and progress as a spinner on an interactive stderr. A line printed
 * while the spinner runs appears above it.
 * @internal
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

/** Prints each event as one JSON object per line on stdout, as `orange doctor --json` does. @internal */
export function jsonOutputLayer(io: OutputIo): Layer.Layer<Output> {
	return Layer.succeed(
		Output,
		Output.of({
			emit: (event) => Effect.sync(() => io.log(JSON.stringify(event))),
			progress: () => {},
		}),
	);
}

/** Receives each event of a deploy, build, or rollout. Orange does not wait for a returned promise. */
export type DeployEventListener = (event: DeployEvent) => void | PromiseLike<void>;

/**
 * Hands each event of a running command to `onEvent`, for a program that calls Orange as a library.
 * A listener that throws or rejects never changes the result: Orange reports it with
 * `process.emitWarning`, as an `OpenOrangeEventListenerWarning` whose `cause` is the error.
 */
export function eventOutputLayer(onEvent: DeployEventListener = () => {}): Layer.Layer<Output> {
	const report = (event: DeployEvent, error: unknown): void => {
		// A fixed message: a thrown value need not convert to a string. `cause` holds it as thrown.
		const warning = new Error(`onEvent failed on the ${event.type} event`, { cause: error });
		warning.name = "OpenOrangeEventListenerWarning";
		process.emitWarning(warning);
	};
	return Layer.succeed(
		Output,
		Output.of({
			// A failure reaches the caller as the rejected or failed result instead.
			emit: (event) =>
				Effect.sync(() => {
					if (event.type === "failure") return;
					try {
						const returned = onEvent(event);
						if (returned !== undefined) Promise.resolve(returned).catch((error: unknown) => report(event, error));
					} catch (error) {
						report(event, error);
					}
				}),
			progress: () => {},
		}),
	);
}
