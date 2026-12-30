import { useSubscriber } from "./subscriber";

import * as lib from "@clusterio/lib";

export function useNote(resourceType: string, resourceId?: string | number) {
	const [notes, synced] = useNotes();
	const note = resourceId !== undefined ? notes.get(lib.Note.idFor(resourceType, resourceId)) : undefined;
	return [note, synced] as const;
}

export function useNotes() {
	return useSubscriber(control => control.notes);
}
