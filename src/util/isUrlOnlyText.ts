import urlRegex from 'url-regex-safe';

/** Same URLs as scrapUrls and archiveUrlsFromText pick up. Built once: it is large. */
const URL_REGEX = urlRegex({ strict: true });

/**
 * Whether the text is nothing but URLs: no letters or digits are left once
 * they are removed. Any words besides the links, even "轉傳", make it text.
 *
 * The embedding of such a text is the embedding of the URL string: links of the
 * same shape (YouTube, FB reels) score 0.98+ against each other whatever they
 * link to, so kNN on it finds unrelated links. Searches skip kNN for these and
 * rely on BM25, which also matches the hyperlinks' titles and summaries.
 * Ref: observation 2 of the 2026-10-08 staging embedding report, summarised in
 * https://github.com/cofacts/kb/blob/main/src/meetings/2026/20261013.md#vector-search
 */
export default function isUrlOnlyText(
  text: string | null | undefined
): boolean {
  if (!text) return false;

  let hasUrl = false;
  // Each match is replaced where it is, so a URL that is a prefix of another
  // does not leave part of the other behind. A whole match counts as URL, as in
  // scrapUrls, which sends it to url-resolver as is: a CJK title in the path
  // (zh.wikipedia.org/wiki/臺灣) and text glued right after a link alike.
  const remaining = text.replace(URL_REGEX, () => {
    hasUrl = true;
    return ' ';
  });
  if (!hasUrl) return false;

  return !/[\p{L}\p{N}]/u.test(remaining);
}
