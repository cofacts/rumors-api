/**
 * Drops whitespace and punctuation, which differ between transcripts of the same media.
 *
 * @param {string} text
 * @returns {string[]} characters
 */
function toCharacters(text) {
  return [...text.replace(/[^\p{L}\p{N}]/gu, '')];
}

/**
 * How much of the reference is in the transcript, in the same order. That is, the
 * length of their longest common subsequence over the length of the reference.
 *
 * Generative models word the same media slightly differently each time (homophones,
 * dropped filler words, "妳" or "你"), so exact phrases fail at random. This measures
 * the whole text instead: a few different characters or a short missing clause cost
 * little, while a cut-off transcript or one of something else scores low. It does not
 * tell if a number or a name is wrong, so check key facts separately.
 *
 * @param {string} transcript
 * @param {string[]} references - Acceptable full texts, such as the Traditional and the
 *   Simplified Chinese version. The best match counts.
 * @returns {number} between 0 and 1
 */
export function getTranscriptCoverage(transcript, references) {
  const actual = toCharacters(transcript);

  return Math.max(
    ...references.map((reference) => {
      const expected = toCharacters(reference);

      // lcs[j]: LCS length of the expected characters so far and actual.slice(0, j)
      let lcs = new Array(actual.length + 1).fill(0);
      for (const char of expected) {
        const next = [0];
        actual.forEach((actualChar, j) => {
          next.push(
            char === actualChar ? lcs[j] + 1 : Math.max(lcs[j + 1], next[j])
          );
        });
        lcs = next;
      }

      return lcs[actual.length] / expected.length;
    })
  );
}
