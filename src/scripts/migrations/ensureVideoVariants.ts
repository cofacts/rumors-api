/*
  Ensures every VIDEO article has its thumbnail and preview variants. Walks
  NORMAL VIDEO articles, and for each one whose variants are not all on GCS,
  creates a Transcoder job in batch mode. What exists on GCS decides what is
  left to do, so the script keeps no record: it is safe to stop and rerun at
  any time, and a rerun is also how failed videos are retried.

  Usage:
    node build/scripts/migrations/ensureVideoVariants.js \
      [--limit N] [--concurrency 5] [--from 2026-01-01T00:00:00Z] \
      [--jobs-per-minute 90] [--max-consecutive-errors 10] [--dry-run]

  For each article:
  1. A video with both variants is complete. Its `discard.mp4` (the video
     stream every Transcoder job must output) is deleted.
  2. Otherwise a batch-mode job is created.

  Notes:
  - A job takes about half a minute. A video whose job is still running when
    the script reaches it gets a second job that writes the same files, so
    wait a few minutes before rerunning. A video whose job FAILED (a broken
    file, an unsupported codec, a video shorter than Transcoder accepts) has
    no variants and gets a new job on every run; such videos are listed in
    the log as `created` again and again.
  - Run it once more after a full run: that second pass deletes the
    `discard.mp4` that each job left next to the variants.
  - Articles that share an attachment are handled once per run; the others
    are reported as `shared`.
  - After --max-consecutive-errors articles in a row end in `error`, the run
    stops: errors in a row point to the setup (credentials, location,
    permissions, a full queue) rather than to the videos.
  - --from filters by `createdAt`.
  - Transcoder accepts about 100 job creations a minute per project, so job
    creation is paced by --jobs-per-minute, and retried with exponential
    backoff on RESOURCE_EXHAUSTED.
  - --dry-run reads everything and writes nothing: no job, no delete.
*/

import 'dotenv/config';
import 'util/catchUnhandledRejection';

import yargs from 'yargs';
import { SingleBar } from 'cli-progress';

import client from 'util/client';
import getAllDocs from 'util/getAllDocs';
import mediaManager from 'util/mediaManager';
import { VIDEO_VARIANTS, createVideoVariantJob } from 'util/videoVariants';

/** The video stream that every Transcoder job writes next to the variants. */
export const DISCARD_FILE = 'discard.mp4';

const QUOTA_REGEX = /429|RESOURCE_EXHAUSTED/i;

const SCROLL_PAGE_SIZE = 20;
const SCROLL_KEEP_ALIVE = '10m';

export type EnsureOptions = {
  limit?: number;
  concurrency: number;
  from?: string;
  jobsPerMinute: number;
  maxConsecutiveErrors: number;
  dryRun: boolean;
};

export type Result =
  /** No attachmentHash, or no media entry on GCS for it */
  | 'no-media'
  /** Both variants exist */
  | 'complete'
  /** A job was created in this run */
  | 'created'
  /** --dry-run: a job would have been created */
  | 'would-create'
  /** Another article with the same attachment was handled earlier in this run */
  | 'shared'
  /** Something threw; run the script again to retry it */
  | 'error';

export type Outcome = {
  articleId: string;
  attachmentHash?: string;
  result: Result;
  missing?: string[];
  jobName?: string;
  discardDeleted?: boolean;
  error?: string;
};

type ArticleSource = { attachmentHash?: string };

/** Spaces calls out to at most `perMinute` a minute. */
export function createPacer(perMinute: number): () => Promise<void> {
  const interval = 60000 / perMinute;
  let next = 0;
  return async () => {
    const now = Date.now();
    const wait = Math.max(0, next - now);
    next = Math.max(now, next) + interval;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  };
}

async function withQuotaRetry<T>(
  fn: () => Promise<T>,
  label: string,
  max = 5
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (attempt >= max - 1 || !QUOTA_REGEX.test(msg)) throw e;
      const delay = 2000 * Math.pow(2, attempt);
      console.warn(
        `[ensureVideoVariants] quota on ${label}, retry ${attempt + 1}/${
          max - 1
        } in ${delay}ms`
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/**
 * Brings one VIDEO article's variants up to date. See the steps at the top of this file.
 */
export async function ensureArticle(
  articleId: string,
  attachmentHash: string | undefined,
  opts: Pick<EnsureOptions, 'dryRun'>,
  pace: () => Promise<void>
): Promise<Outcome> {
  if (!attachmentHash) return { articleId, result: 'no-media' };
  const base = { articleId, attachmentHash };

  const entry = await mediaManager.get(attachmentHash);
  if (!entry) return { ...base, result: 'no-media' };

  const missing = VIDEO_VARIANTS.filter((v) => !entry.variants.includes(v));
  if (missing.length === 0) {
    let discardDeleted = false;
    if (entry.variants.includes(DISCARD_FILE) && !opts.dryRun) {
      await entry.getFile(DISCARD_FILE).delete({ ignoreNotFound: true });
      discardDeleted = true;
    }
    return { ...base, result: 'complete', discardDeleted };
  }

  if (opts.dryRun) return { ...base, result: 'would-create', missing };

  await pace();
  const job = await withQuotaRetry(
    () => createVideoVariantJob(entry, { batch: true }),
    attachmentHash
  );
  // createVideoVariantJob only returns null when nothing is missing, which was checked above.
  if (!job?.name) return { ...base, result: 'complete' };

  return { ...base, result: 'created', missing, jobName: job.name };
}

export default async function main(
  opts: EnsureOptions
): Promise<Record<Result, number>> {
  const filter: Array<Record<string, unknown>> = [
    { term: { articleType: 'VIDEO' } },
    { term: { status: 'NORMAL' } },
  ];
  if (opts.from) filter.push({ range: { createdAt: { gte: opts.from } } });
  const query = { bool: { filter } };

  const { count: total } = await client.count({ index: 'articles', query });
  const target = opts.limit ? Math.min(total, opts.limit) : total;
  console.info(
    `[ensureVideoVariants] ${target} of ${total} VIDEO article(s)${
      opts.dryRun ? ' (dry run)' : ''
    }`
  );

  const counts = {
    'no-media': 0,
    complete: 0,
    created: 0,
    'would-create': 0,
    shared: 0,
    error: 0,
  } as Record<Result, number>;
  const pace = createPacer(opts.jobsPerMinute);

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
          : await ensureArticle(doc._id, attachmentHash, opts, pace);
      } catch (e) {
        console.error(`[ensureVideoVariants] article ${doc._id} failed:`, e);
        outcome = {
          articleId: doc._id,
          attachmentHash: doc._source.attachmentHash,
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
      if (outcome.result === 'created' || outcome.result === 'would-create') {
        console.info(
          `[ensureVideoVariants] ${outcome.result} ${
            outcome.articleId
          } (${outcome.missing?.join(', ')})`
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
    `[ensureVideoVariants] done. ${Object.entries(counts)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ')}.`
  );
  if (stopped) {
    throw new Error(
      `[ensureVideoVariants] stopped after ${consecutiveErrors} errors in a row; fix the cause and run it again. Last error: ${lastError}`
    );
  }
  return counts;
}

/* istanbul ignore if */
if (require.main === module) {
  const argv = yargs
    .options({
      limit: { type: 'number', description: 'Max articles to process.' },
      concurrency: { type: 'number', default: 5 },
      from: {
        type: 'string',
        description: 'Only articles with createdAt >= this ISO timestamp.',
      },
      'jobs-per-minute': {
        type: 'number',
        default: 90,
        description: 'Max Transcoder jobs created a minute.',
      },
      'max-consecutive-errors': {
        type: 'number',
        default: 10,
        description:
          'Stop the run after this many articles in a row end in `error`.',
      },
      'dry-run': {
        type: 'boolean',
        default: false,
        description:
          'Report what would be done; create, save and delete nothing.',
      },
    })
    .help('help')
    .parseSync();

  main({
    limit: argv.limit,
    concurrency: argv.concurrency,
    from: argv.from,
    jobsPerMinute: argv['jobs-per-minute'],
    maxConsecutiveErrors: argv['max-consecutive-errors'],
    dryRun: argv['dry-run'],
  }).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
