/**
 * The lab's own address, `/?run=<id>&say=<sentence>`, so a reload reopens the lab on that run instead of the
 * read-only share page. The run carries no sentence, so the sentence rides in the URL. /r/<id> stays the share link.
 */
export function labUrl(runId: string, sentence: string): string {
  return `/?${new URLSearchParams({ run: runId, say: sentence }).toString()}`;
}

export function readLabUrl(search: string): { readonly runId: string; readonly sentence: string } | null {
  const params = new URLSearchParams(search);
  const runId = params.get("run");
  const sentence = params.get("say");
  return runId && sentence ? { runId, sentence } : null;
}
