import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { splitSqlQuery } from "./d1-sql.js";

// Each statement must end where SQLite's sqlite3_complete() ends it, as Wrangler's splitter does.
// Cases adapted from Wrangler's splitter tests:
// https://github.com/cloudflare/workers-sdk/blob/b5929df1feb943d438f7ac75c9b91f9c1c98ea67/packages/workers-utils/tests/d1-splitter.test.ts#L257-L715
const trigger = (body: string): string => `CREATE TRIGGER t AFTER INSERT ON items BEGIN ${body} END`;

const cases: [name: string, sql: string, statements: string[]][] = [
	[
		"a CASE ... END followed by a comma ends at the next ;",
		"SELECT CASE 1 WHEN 1 THEN 'a' END, 2 AS b; SELECT 99 AS second_stmt;",
		["SELECT CASE 1 WHEN 1 THEN 'a' END, 2 AS b", "SELECT 99 AS second_stmt"],
	],
	[
		"an UPDATE that sets a CASE ... END and another column",
		"UPDATE t SET a = CASE WHEN b THEN 1 ELSE 0 END, c = 2;\nCREATE INDEX i ON t(a);",
		["UPDATE t SET a = CASE WHEN b THEN 1 ELSE 0 END, c = 2", "CREATE INDEX i ON t(a)"],
	],
	[
		"a parenthesized CASE inside a trigger body",
		`${trigger("INSERT INTO audit (val) VALUES ((CASE WHEN NEW.status = 'ok' THEN 'good' ELSE 'bad' END ));")}; SELECT 1;`,
		[trigger("INSERT INTO audit (val) VALUES ((CASE WHEN NEW.status = 'ok' THEN 'good' ELSE 'bad' END ));"), "SELECT 1"],
	],
	[
		"CASE(...) and a compact )END inside a trigger body",
		`${trigger("UPDATE x SET a = CASE(NEW.v) WHEN 1 THEN 1 ELSE(0)END, b = 2; UPDATE y SET c = 1;")}; SELECT 1;`,
		[trigger("UPDATE x SET a = CASE(NEW.v) WHEN 1 THEN 1 ELSE(0)END, b = 2; UPDATE y SET c = 1;"), "SELECT 1"],
	],
	[
		"identifiers shaped like END or BEGIN inside a trigger body",
		`${trigger(`INSERT INTO a VALUES (new.end, :end, [end], "END", weekend, ENDα, new.begin);`)}; SELECT 1;`,
		[trigger(`INSERT INTO a VALUES (new.end, :end, [end], "END", weekend, ENDα, new.begin);`), "SELECT 1"],
	],
	[
		"a lowercase trigger closed by end; right after the last ;",
		"create temp trigger t after insert on x begin insert into y values (1);end; select 2;",
		["create temp trigger t after insert on x begin insert into y values (1);end", "select 2"],
	],
	[
		"comments between CREATE, TRIGGER, END and ;",
		"CREATE/* a */TRIGGER t AFTER INSERT ON x BEGIN INSERT INTO y VALUES (1); /* b */END/* c */; SELECT 2;",
		["CREATE/* a */TRIGGER t AFTER INSERT ON x BEGIN INSERT INTO y VALUES (1); /* b */END/* c */", "SELECT 2"],
	],
	[
		"; inside quotes, brackets and comments",
		"SELECT 'a;b', 'it''s; END;', \"c;\", `d;`, [e;] -- f;\n/* g; */; SELECT 2;",
		["SELECT 'a;b', 'it''s; END;', \"c;\", `d;`, [e;] -- f;\n/* g; */", "SELECT 2"],
	],
	[
		"$ belongs to identifiers, as in SQLite, not to PostgreSQL dollar quotes",
		"SELECT $tag$one; two$tag$; SELECT 2;",
		["SELECT $tag$one", "two$tag$", "SELECT 2"],
	],
	[
		"a comment before a statement stays with it, and an unterminated quote is kept",
		"SELECT 1; -- done\nSELECT 2; 'unterminated",
		["SELECT 1", "-- done\nSELECT 2", "'unterminated"],
	],
	[
		"a comment after the last statement is dropped",
		"SELECT 1; -- done",
		["SELECT 1"],
	],
];

describe("splitSqlQuery", () => {
	for (const [name, sql, statements] of cases) {
		it(name, () => {
			assert.deepEqual(splitSqlQuery(sql), statements);
		});
	}
});
