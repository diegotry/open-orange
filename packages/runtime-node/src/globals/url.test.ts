import assert from "node:assert/strict";
import test from "node:test";
import nodeUrl from "node:url";
import { inspect } from "node:util";

import { URL, URLSearchParams } from "./url.js";
import { URLPattern } from "./url-pattern.js";

test("parses and mutates URLs with live search parameters", () => {
	const url = new URL("/items?tag=one", "https://example.com/base");
	url.searchParams.append("tag", "two");
	url.pathname = "/other";

	assert.equal(url.origin, "https://example.com");
	assert.equal(url.href, "https://example.com/other?tag=one&tag=two");
	assert.deepEqual(url.searchParams.getAll("tag"), ["one", "two"]);
	assert.equal(URL.canParse("/relative", "https://example.com"), true);
	assert.equal(URL.parse(":invalid"), null);
});

test("a URL keeps one searchParams object that follows its href and search setters", () => {
	const url = new URL("https://example.com/?a=1#h");
	const params = url.searchParams;
	const keys = params.keys();

	url.search = "b=2&c=3";
	assert.equal(url.searchParams, params);
	assert.deepEqual([...keys], ["b", "c"]);

	url.href = "https://example.com/?z=9";
	assert.equal(params.toString(), "z=9");

	params.delete("z");
	assert.equal(url.href, "https://example.com/");
	assert.throws(() => {
		url.href = "not a url";
	}, { name: "TypeError" });
	assert.equal(url.href, "https://example.com/");
});

test("URLSearchParams rejects a pair that is not two items, and calls without new", () => {
	assert.throws(() => new URLSearchParams([["a", "b", "c"]]), {
		name: "TypeError",
		message: "Invalid URL search params sequence.",
	});
	assert.throws(() => Reflect.apply(URL, undefined, ["https://example.com/"]), { name: "TypeError" });
	const params = new URLSearchParams([
		["b", "2"],
		["a", "1"],
		["a", "3"],
	]);
	params.delete("a", "1");
	params.sort();
	assert.deepEqual([...params], [
		["a", "3"],
		["b", "2"],
	]);
});

test("URLSearchParams keeps working when Worker code patches Array.prototype", () => {
	const push = Array.prototype.push;
	Array.prototype.push = () => {
		throw new Error("patched push");
	};
	try {
		const params = new URLSearchParams("a=1&a=2");
		params.append("a", "3");
		assert.equal(params.getAll("a").length, 3);
		assert.equal(params.toString(), "a=1&a=2&a=3");
	} finally {
		Array.prototype.push = push;
	}
});

test("node:url formats a Worker's URL with its credentials, and structured clone refuses it", () => {
	const url = new URL("postgres://admin:secret@db.example.com:5432/app");
	assert.equal(url instanceof nodeUrl.URL, true);
	assert.equal(nodeUrl.format(url), "postgres://admin:secret@db.example.com:5432/app");
	assert.throws(() => structuredClone({ nested: [url] }), { name: "DataCloneError" });
	assert.match(inspect(URL.prototype), /^Object \[URL\] \{\n {2}origin: \[Getter\]/);
});

test("URLPattern converts its arguments, copies init inputs, and refuses structured clone", () => {
	const pattern = new URLPattern({ pathname: "/books/:id" });
	// A Worker may pass a URL where the declarations say string.
	const result: URLPatternResult | null = Reflect.apply(pattern.exec, pattern, [
		"/books/1",
		new URL("https://example.com/"),
	]);
	assert.deepEqual(result?.inputs, ["/books/1", "https://example.com/"]);
	assert.equal(result?.pathname.groups.id, "1");
	assert.equal(pattern.test("not a url", "nope"), false);
	assert.throws(() => new URLPattern({}, "https://example.com/"), {
		name: "TypeError",
		message: "Failed to construct URLPattern",
	});
	assert.throws(() => structuredClone(pattern), { name: "DataCloneError" });
});
