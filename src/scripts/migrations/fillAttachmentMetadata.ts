/*
  Fills in attachmentMetadata (width, height, duration) of IMAGE, VIDEO and
  AUDIO articles stored before it was probed on article creation. This is the
  first step of the backfill; ensureVideoVariants.ts, the second step, reads
  the saved metadata to size each video's preview.

  New media articles get their attachmentMetadata when they are created. This
  script fills in the articles stored before that, and those whose probe hit a
  temporary failure.

  It needs, besides the DB in .env, GCS_BUCKET_NAME, GCS_MEDIA_FOLDER and
  GCS_CREDENTIALS of the target environment, with read access to the bucket.

  Usage:
    node build/scripts/migrations/fillAttachmentMetadata.js \
      [--limit N] [--concurrency 5] [--from 2026-01-01T00:00:00Z] \
      [--max-consecutive-errors 10] [--dry-run]

  For each article without attachmentMetadata, the attachment is probed with
  mediainfo.js (range reads on GCS), and the result is saved to every article
  with that attachment that lacks it.

  A probe that fails for good (an unrecognized format, a missing track, width
  or duration, or parsing that exceeds its time limit) is saved as
  `attachmentMetadata.error`; the codes are counted at the end.

  Notes:
  - Articles with attachmentMetadata are not walked, including those whose
    probe failed for good (`attachmentMetadata.error`): probing them again
    gives the same result.
  - A temporary failure (reading GCS, loading mediainfo.js, or a probe that
    exceeds its total time limit) saves nothing, and is counted as `error`;
    run the script again to retry those. The exit code is 1 when there are
    any.
  - At most 2 attachments are parsed at a time, so a --concurrency above 2
    does not help much.
  - After --max-consecutive-errors articles in a row end in `error`, the run
    stops: errors in a row point to the setup (credentials, bucket) rather
    than to the files.
  - An article whose attachment has no file on GCS saves nothing, so it is
    walked again on every run (one GCS lookup, no probe). Each is logged
    with its hash, as such a file will not appear by itself.
  - Articles that share an attachment are probed once per run; the others
    are counted as `shared`.
  - --from filters by `createdAt`.
  - --dry-run probes, but saves nothing.
*/

import 'dotenv/config';
import 'util/catchUnhandledRejection';

import yargs from 'yargs';
import { SingleBar } from 'cli-progress';

import client from 'util/client';
import getAllDocs from 'util/getAllDocs';
import booleanValueCheck from 'util/booleanValueCheck';
import nonEmptyCheck from 'util/nonEmptyCheck';
import positiveIntegerCheck from 'util/positiveIntegerCheck';
import mediaManager from 'util/mediaManager';
import { probeAttachmentMetadata } from 'util/mediaMetadata';
import type { AttachmentMetadata } from 'util/mediaMetadata';

const SCROLL_PAGE_SIZE = 20;
const SCROLL_KEEP_ALIVE = '10m';

export type FillOptions = {
  limit?: number;
  concurrency: number;
  from?: string;
  maxConsecutiveErrors: number;
  dryRun: boolean;
};

export type Result =
  /** No attachmentHash, or no media entry on GCS for it */
  | 'no-media'
  /** Probed, and saved with width, height or duration */
  | 'saved'
  /** Probed, and saved with an error, as the probe failed for good */
  | 'saved-error'
  /** --dry-run: would have been saved */
  | 'would-save'
  /** Another article with the same attachment was handled earlier in this run */
  | 'shared'
  /** A temporary failure; run the script again to retry it */
  | 'error';

export type Outcome = {
  articleId: string;
  attachmentHash?: string;
  result: Result;
  attachmentMetadata?: AttachmentMetadata;
  error?: string;
};

type ArticleSource = { attachmentHash?: string };

/** Articles with an attachment and without attachmentMetadata */
export function buildQuery(from?: string) {
  const filter: Array<Record<string, unknown>> = [
    { terms: { articleType: ['IMAGE', 'VIDEO', 'AUDIO'] } },
    { exists: { field: 'attachmentHash' } },
  ];
  if (from) filter.push({ range: { createdAt: { gte: from } } });
  return {
    bool: {
      filter,
      must_not: [{ exists: { field: 'attachmentMetadata' } }],
    },
  };
}

/**
 * Saves the metadata to every article with this attachment that lacks it, so articles that
 * share the attachment get it too.
 */
async function saveAttachmentMetadata(
  attachmentHash: string,
  attachmentMetadata: AttachmentMetadata
) {
  await client.updateByQuery({
    index: 'articles',
    conflicts: 'proceed',
    query: {
      bool: {
        filter: [{ term: { attachmentHash } }],
        must_not: [{ exists: { field: 'attachmentMetadata' } }],
      },
    },
    script: {
      source: 'ctx._source.attachmentMetadata = params.attachmentMetadata',
      lang: 'painless',
      params: { attachmentMetadata },
    },
  });
}

/** Probes one article's attachment and saves the result. Throws on a temporary failure. */
export async function fillArticle(
  articleId: string,
  { attachmentHash }: ArticleSource,
  opts: Pick<FillOptions, 'dryRun'>
): Promise<Outcome> {
  if (!attachmentHash) return { articleId, result: 'no-media' };
  const base = { articleId, attachmentHash };

  const entry = await mediaManager.get(attachmentHash);
  if (!entry) return { ...base, result: 'no-media' };

  const attachmentMetadata: AttachmentMetadata = await probeAttachmentMetadata(
    entry
  );
  if (opts.dryRun) return { ...base, result: 'would-save', attachmentMetadata };

  await saveAttachmentMetadata(attachmentHash, attachmentMetadata);
  return {
    ...base,
    result: attachmentMetadata.error ? 'saved-error' : 'saved',
    attachmentMetadata,
  };
}

export default async function main(
  opts: FillOptions
): Promise<Record<Result, number>> {
  const query = buildQuery(opts.from);

  const { count: total } = await client.count({ index: 'articles', query });
  const target = opts.limit ? Math.min(total, opts.limit) : total;
  console.info(
    `[fillAttachmentMetadata] ${target} of ${total} article(s) without attachmentMetadata${
      opts.dryRun ? ' (dry run)' : ''
    }`
  );

  const counts = {
    'no-media': 0,
    saved: 0,
    'saved-error': 0,
    'would-save': 0,
    shared: 0,
    error: 0,
  } as Record<Result, number>;
  const errorCodes: Record<string, number> = {};

  const bar = new SingleBar({ stopOnComplete: true });
  bar.start(target, 0);

  const pending = new Set<Promise<unknown>>();
  const seenHashes = new Set<string>();
  let started = 0;
  let processed = 0;
  let consecutiveErrors = 0;
  let lastError = '';
  let stopped = false;

  for await (const doc of getAllDocs<ArticleSource>('articles', query, {
    size: SCROLL_PAGE_SIZE,
    scroll: SCROLL_KEEP_ALIVE,
  })) {
    if (opts.limit && started >= opts.limit) break;
    if (pending.size >= opts.concurrency) await Promise.race(pending);
    if (consecutiveErrors >= opts.maxConsecutiveErrors) {
      stopped = true;
      break;
    }
    started++;

    const { attachmentHash } = doc._source;
    const isShared = !!attachmentHash && seenHashes.has(attachmentHash);
    if (attachmentHash) seenHashes.add(attachmentHash);

    const task = (async () => {
      let outcome: Outcome;
      try {
        outcome = isShared
          ? { articleId: doc._id, attachmentHash, result: 'shared' }
          : await fillArticle(doc._id, doc._source, opts);
      } catch (e) {
        console.error(`[fillAttachmentMetadata] article ${doc._id} failed:`, e);
        outcome = {
          articleId: doc._id,
          attachmentHash,
          result: 'error',
          error: e instanceof Error ? e.message : String(e),
        };
      }
      if (outcome.result === 'error') {
        consecutiveErrors++;
        lastError = outcome.error ?? '';
      } else {
        consecutiveErrors = 0;
      }
      counts[outcome.result]++;
      if (outcome.result === 'no-media' && outcome.attachmentHash) {
        console.warn(
          `[fillAttachmentMetadata] ${outcome.articleId} (${outcome.attachmentHash}): no file on GCS`
        );
      }
      const code = outcome.attachmentMetadata?.error?.code;
      if (code) {
        errorCodes[code] = (errorCodes[code] ?? 0) + 1;
        console.info(
          `[fillAttachmentMetadata] ${outcome.articleId} (${outcome.attachmentHash}): ${code}`
        );
      }
      processed++;
      bar.update(processed);
    })();
    pending.add(task);
    task.finally(() => pending.delete(task));
  }

  await Promise.all(pending);
  bar.stop();
  console.info(
    `[fillAttachmentMetadata] done. ${Object.entries(counts)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ')}. Error codes: ${
      Object.entries(errorCodes)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ') || 'none'
    }.`
  );
  if (stopped) {
    throw new Error(
      `[fillAttachmentMetadata] stopped after ${consecutiveErrors} errors in a row; fix the cause and run it again. Last error: ${lastError}`
    );
  }
  return counts;
}

/**
 * Reads the command line. Exits with an error on an unknown or incomplete option: `--dryrun`
 * would otherwise be ignored, and the run would save its results.
 */
export function parseArgs(args: string[]) {
  return yargs(args)
    .options({
      limit: {
        type: 'number',
        requiresArg: true,
        description: 'Max articles to process.',
      },
      concurrency: { type: 'number', requiresArg: true, default: 5 },
      from: {
        type: 'string',
        requiresArg: true,
        description: 'Only articles with createdAt >= this ISO timestamp.',
      },
      'max-consecutive-errors': {
        type: 'number',
        requiresArg: true,
        default: 10,
        description:
          'Stop the run after this many articles in a row end in `error`.',
      },
      'dry-run': {
        type: 'boolean',
        default: false,
        description: 'Probe, but save nothing.',
      },
    })
    .check(
      positiveIntegerCheck(['limit', 'concurrency', 'max-consecutive-errors'])
    )
    .check(booleanValueCheck(args, ['dry-run']))
    .check(nonEmptyCheck(['from']))
    .demandCommand(0, 0)
    .strict()
    .help('help')
    .parseSync();
}

/* istanbul ignore if */
if (require.main === module) {
  const argv = parseArgs(process.argv.slice(2));

  main({
    limit: argv.limit,
    concurrency: argv.concurrency,
    from: argv.from,
    maxConsecutiveErrors: argv['max-consecutive-errors'],
    dryRun: argv['dry-run'],
  })
    .then((counts) => {
      if (counts.error > 0) process.exitCode = 1;
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
