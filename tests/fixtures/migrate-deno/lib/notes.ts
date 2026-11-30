export interface Note {
	id: number;
	text: string;
}

// Each note gets the next id. A concurrent add that read the same last id fails its check and tries again.
export async function addNote(kv: Deno.Kv, text: string): Promise<Note & { versionstamp: string }> {
	while (true) {
		const last = await kv.get<number>(["notes-last-id"]);
		const id = (last.value ?? 0) + 1;
		const result = await kv
			.atomic()
			.check(last)
			.set(["notes-last-id"], id)
			.set(["notes", id], { id, text })
			.commit();
		if (result.ok) return { id, text, versionstamp: result.versionstamp };
	}
}

export async function listNotes(kv: Deno.Kv, limit: number): Promise<Note[]> {
	const notes: Note[] = [];
	for await (const entry of kv.list<Note>({ prefix: ["notes"] }, { limit, reverse: true })) notes.push(entry.value);
	return notes;
}
