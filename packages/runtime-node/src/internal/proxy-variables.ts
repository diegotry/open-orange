// The proxy variables that undici's EnvHttpProxyAgent reads. A Worker's fetch() and the Wrangler
// that the CLI loads both build one from them.

import { ProxyAgent } from "undici";

interface ProxyVariable {
	name: string;
	value: string;
}

// The variable that EnvHttpProxyAgent uses for one scheme: the lowercase name wins when it is set
// at all, also to an empty value (undici 8.10.2, lib/dispatcher/env-http-proxy-agent.js,
// `process.env.http_proxy ?? process.env.HTTP_PROXY`).
function proxyVariable(env: NodeJS.ProcessEnv, lowercase: string, uppercase: string): ProxyVariable | undefined {
	const name = env[lowercase] === undefined ? uppercase : lowercase;
	const value = env[name];
	return value ? { name, value } : undefined;
}

// EnvHttpProxyAgent builds one ProxyAgent for each variable, in a Worker's fetch() and in the
// Wrangler that the CLI loads (undici 7.29.0 there, which accepts the same values). Building one
// here accepts exactly what they accept. Its errors (`Invalid URL` with the input, `URI
// malformed`, `invalid url`) can hold the value, and with it the proxy's password, so this error
// names only the variable.
function checkedProxyUrl(variable: ProxyVariable | undefined): string | undefined {
	if (variable === undefined) return undefined;
	try {
		void new ProxyAgent({ uri: variable.value }).close();
	} catch {
		throw new Error(
			`OpenOrange cannot use ${variable.name}: it is not a proxy URL. Set it to a URL such as ` +
				"http://host:port, https://host:port, or socks5://host:port, with no path, and an optional " +
				"percent-encoded user:password@. Or unset it.",
		);
	}
	return variable.value;
}

/**
 * The proxy URLs for http and https requests. Throws an `OpenOrange ...` error that names the
 * variable, never its value, when one is not a proxy URL.
 */
export function proxyUrlsFromEnvironment(env: NodeJS.ProcessEnv = process.env): {
	httpProxy?: string;
	httpsProxy?: string;
} {
	const httpProxy = checkedProxyUrl(proxyVariable(env, "http_proxy", "HTTP_PROXY"));
	const httpsProxy = checkedProxyUrl(proxyVariable(env, "https_proxy", "HTTPS_PROXY"));
	return {
		...(httpProxy === undefined ? {} : { httpProxy }),
		...(httpsProxy === undefined ? {} : { httpsProxy }),
	};
}
