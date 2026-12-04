"use agent";
import { useModel } from "@flue/runtime";

export function Translator() {
	// A Workers AI model: no API key, and Orange sends it to the provider you choose.
	useModel("cloudflare/@cf/moonshotai/kimi-k2.6");
	return "Translate the user message into the requested language. Reply with the translation only.";
}
