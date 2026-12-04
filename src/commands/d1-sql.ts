// Splits SQL into statements like Wrangler's `d1 execute`, which runs the
// statements as one D1 batch. Ported from Wrangler's splitter and trimmer.
// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/workers-utils/src/d1-splitter.ts#L11-L31
// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/workers-utils/src/d1-splitter.ts#L125-L342
// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/workers-utils/src/d1-trimmer.ts#L11-L37
export function splitSqlQuery(sql: string): string[] {
	const trimmedSql = trimSqlQuery(sql);
	if (!mayContainMultipleStatements(trimmedSql)) return [trimmedSql];
	const split = splitSqlIntoStatements(trimmedSql);
	return split.length === 0 ? [trimmedSql] : split;
}

function mayContainMultipleStatements(sql: string): boolean {
	const trimmed = sql.trimEnd();
	const semicolonIndex = trimmed.indexOf(";");
	return semicolonIndex !== -1 && semicolonIndex !== trimmed.length - 1;
}

// D1 runs the batch in a transaction, so the wrapping transaction of a
// `sqlite3 .dump` file is removed.
function trimSqlQuery(sql: string): string {
	if (!sql.includes("BEGIN TRANSACTION")) return sql;
	const trimmedSql = sql.replace("BEGIN TRANSACTION;", "").replace("COMMIT;", "");
	if (trimmedSql.includes("BEGIN TRANSACTION")) {
		throw new Error(
			"Orange could not process the provided SQL file, as it contains several transactions.\nD1 runs your SQL in a transaction for you.\nPlease export an SQL file from your SQLite database and try again.",
		);
	}
	return trimmedSql;
}

// Each statement ends where SQLite's sqlite3_complete() first reports the text as complete. A `;`
// ends a statement everywhere except inside a CREATE [TEMP] TRIGGER, which ends at a `;` that
// follows `; END`, with only whitespace and comments between them. CASE and BEGIN open nothing.
// Text after the last complete statement is kept as a statement of its own.
// https://github.com/sqlite/sqlite/blob/c8f9803dc32bfee78a9ca2b1abbe39499729219b/src/complete.c#L104-L261
function splitSqlIntoStatements(sql: string): string[] {
	const statements: string[] = [];
	let start = 0;
	while (start < sql.length) {
		const { end, hasUsefulToken } = findCompleteStatementEnd(sql, start);
		if (end === undefined) {
			if (hasUsefulToken) statements.push(sql.slice(start).trim());
			break;
		}
		// `end` is just past the `;`, which the statement drops.
		const statement = sql.slice(start, end - 1).trim();
		if (hasUsefulToken && statement.length > 0) statements.push(statement);
		start = end;
	}
	return statements;
}

const tokenSemi = 0;
const tokenWhitespace = 1;
const tokenOther = 2;
const tokenExplain = 3;
const tokenCreate = 4;
const tokenTemp = 5;
const tokenTrigger = 6;
const tokenEnd = 7;

const stateStart = 1;

// SQLite's trans[8][8]: the next state, by current state (row) and token (column). The states are
// 0 INVALID, 1 START, 2 NORMAL, 3 EXPLAIN, 4 CREATE, 5 TRIGGER, 6 SEMI, 7 END.
const statementTransitions: readonly (readonly number[])[] = [
	/* INVALID */ [1, 0, 2, 3, 4, 2, 2, 2],
	/* START   */ [1, 1, 2, 3, 4, 2, 2, 2],
	/* NORMAL  */ [1, 2, 2, 2, 2, 2, 2, 2],
	/* EXPLAIN */ [1, 3, 3, 2, 4, 2, 2, 2],
	/* CREATE  */ [1, 4, 2, 2, 2, 4, 5, 2],
	/* TRIGGER */ [6, 5, 5, 5, 5, 5, 5, 5],
	/* SEMI    */ [6, 6, 5, 5, 5, 5, 5, 7],
	/* END     */ [1, 7, 5, 5, 5, 5, 5, 5],
];

// The index just past the `;` that completes the statement starting at `start`, or undefined when
// the text ends first. `hasUsefulToken` is false when the statement holds only `;`, whitespace, and
// comments.
function findCompleteStatementEnd(
	sql: string,
	start: number,
): { end: number | undefined; hasUsefulToken: boolean } {
	let state = 0;
	let hasUsefulToken = false;
	for (let index = start; index < sql.length; index++) {
		const char = sql[index];
		let token: number;
		if (char === ";") {
			token = tokenSemi;
		} else if (char === " " || char === "\r" || char === "\t" || char === "\n" || char === "\f") {
			token = tokenWhitespace;
		} else if (char === "/" && sql[index + 1] === "*") {
			const end = sql.indexOf("*/", index + 2);
			if (end === -1) return { end: undefined, hasUsefulToken };
			index = end + 1;
			token = tokenWhitespace;
		} else if (char === "-" && sql[index + 1] === "-") {
			const end = sql.indexOf("\n", index + 2);
			if (end === -1) return { end: undefined, hasUsefulToken };
			index = end;
			token = tokenWhitespace;
		} else if (char === "[") {
			const end = sql.indexOf("]", index + 1);
			if (end === -1) return { end: undefined, hasUsefulToken: true };
			index = end;
			token = tokenOther;
		} else if (char === "'" || char === '"' || char === "`") {
			// A doubled quote ends this token and starts the next one, so it needs no special case.
			const end = sql.indexOf(char, index + 1);
			if (end === -1) return { end: undefined, hasUsefulToken: true };
			index = end;
			token = tokenOther;
		} else if (isIdentifierCharacter(char)) {
			const identifierStart = index;
			while (index + 1 < sql.length && isIdentifierCharacter(sql[index + 1])) index++;
			token = keywordToken(sql.slice(identifierStart, index + 1));
		} else {
			token = tokenOther;
		}
		if (token !== tokenSemi && token !== tokenWhitespace) hasUsefulToken = true;
		state = statementTransitions[state]?.[token] ?? 0;
		if (state === stateStart) return { end: index + 1, hasUsefulToken };
	}
	return { end: undefined, hasUsefulToken };
}

// SQLite's IdChar(): letters, digits, `_`, `$`, and every non-ASCII character.
function isIdentifierCharacter(char: string | undefined): boolean {
	return char !== undefined && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(char);
}

// Lowercases as Wrangler does. Upper-casing would also read `TRıGGER` as TRIGGER.
function keywordToken(word: string): number {
	switch (word.toLowerCase()) {
		case "explain":
			return tokenExplain;
		case "create":
			return tokenCreate;
		case "temp":
		case "temporary":
			return tokenTemp;
		case "trigger":
			return tokenTrigger;
		case "end":
			return tokenEnd;
		default:
			return tokenOther;
	}
}
