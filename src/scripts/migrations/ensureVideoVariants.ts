/*
  Ensures every VIDEO article has its thumbnail and preview variants. Walks
  NORMAL VIDEO articles, and for each one whose variants are not all on GCS,
  creates a Transcoder job in batch mode. What exists on GCS, and the jobs that
  Transcoder still keeps, decide what is left to do, so the script keeps no
  record of its own: it is safe to stop and rerun at any time.

  New VIDEO articles get their variants from a Transcoder job started when the
  article is created (VIDEO_VARIANT_JOBS_ENABLED). This script fills in the
  rest: videos stored before that, and articles whose job could not be created
  (reported to Rollbar). Uploads that never became articles (e.g. a video only
  searched for) are not walked, so they get no variants.

  It needs, besides the DB in .env:
  - GCS_BUCKET_NAME, GCS_MEDIA_FOLDER and GCS_CREDENTIALS of the target
    environment. The credentials must be able to read and delete objects in
    the bucket.
  - Credentials that can create and list Transcoder jobs
    (roles/transcoder.editor), through GOOGLE_APPLICATION_CREDENTIALS, plus
    TRANSCODER_LOCATION if not asia-east1.

  Usage:
    node build/scripts/migrations/ensureVideoVariants.js \
      [--limit N] [--concurrency 5] [--from 2026-01-01T00:00:00Z] \
      [--jobs-per-minute 90] [--max-jobs N] [--max-consecutive-errors 10] \
      [--retry-failed] [--dry-run]

  This is the second step of the backfill: run fillAttachmentMetadata.ts
  first, as the PREVIEW height of each job follows the orientation in the
  article's attachmentMetadata (180px landscape, 290px portrait or square).
  Videos are not probed here.

  At the start of a run, the script lists the jobs Transcoder keeps (by
  default for 30 days after a job ends) and takes the latest job of each video.
  Then, for each article:
  1. A video with both variants is complete. Its `discard.mp4` (the video
     stream every Transcoder job must output) is deleted.
  2. A video whose latest job is still PENDING or RUNNING is skipped as
     `in-progress`. A batch-mode job can wait in the queue for hours, so this
     is what keeps a rerun from paying for a second job.
  3. A video whose latest job SUCCEEDED but a variant is missing is skipped
     as `missing-after-success` and logged: that points to a wrong output
     path or config, which a new job would hide.
  4. A video whose latest job FAILED (a broken file, an unsupported codec, a
     video under 5 seconds) is skipped as `failed`, with the job's error in
     the log, unless --retry-failed. A failure older than the job's 30 days is
     forgotten, and the video gets a new job.
  5. A video without attachmentMetadata is skipped as `no-metadata`: run
     fillAttachmentMetadata.ts, then this script again. A video whose
     metadata has an error but no width or height gets the landscape height.
  6. Otherwise a batch-mode job is created.

  Notes:
  - Never run two at once: each reads the job list only when it starts, so both
    would create, and pay for, a job for the same video. Wait for one run to
    end before starting the next.
  - --max-jobs caps the jobs a run may create, and so what it may cost. The run
    ends once the cap is reached. A creation that failed counts too, as
    Transcoder may have accepted it. --limit caps the articles walked instead:
    repeating a run with the same --limit walks the same articles again.
  - The exit code is 1 when any article ended in `error`.
  - Run it once more after the jobs end: that pass deletes the `discard.mp4`
    that each job left next to the variants.
  - Articles that share an attachment are handled once per run; the others
    are reported as `shared`.
  - After --max-consecutive-errors articles in a row end in `error`, the run
    stops: errors in a row point to the setup (credentials, location,
    permissions, a full queue) rather than to the videos.
  - --from filters by `createdAt`.
  - Transcoder allows 100 list requests a minute. After a big backfill,
    reading the job list goes over that, so the script waits and retries, and
    can take a few minutes to start.
  - The counts are printed at the end, and each job created is logged with its
    article ID.
  - A job made with an earlier job config ends up as `missing-after-success`
    too, as its output files have other names (the first trial jobs wrote
    `sprite180h0000000000.jpeg`). Once you have confirmed that is the cause,
    delete the job named in the log, then run the script again to create a new
    one:
      gcloud transcoder jobs delete <job name> --location=asia-east1
    --dry-run logs these jobs too. A job is only listed for 30 days after it
    ends, so older ones need nothing.
  - Each job that --retry-failed creates is billed like any other job.
  - An unknown option, a number that is missing or not a positive integer, an
    empty --from, or a value such as --dry-run=yes (only `true` and `false` are
    read) stops the script before it does anything. A version without
    --max-jobs ignores it and creates every job, so check that --help lists it
    first.
  - Transcoder accepts about 100 job creations a minute per project, so job
    creation is paced by --jobs-per-minute, and retried with exponential
    backoff on RESOURCE_EXHAUSTED.
  - --dry-run reads everything and writes nothing: no job, no delete.

  When a video has no thumbnail:
  1. Check that VIDEO_VARIANTS_ENABLED is set and the article is a VIDEO.
  2. Check whether both JPEG files are in the video's folder on GCS.
  3. Check the job. Transcoder keeps a job for 30 days after it ends:
       gcloud transcoder jobs list --location=asia-east1 --limit=20
       gcloud transcoder jobs describe <job name> --location=asia-east1
  4. A job that could not be created is reported to Rollbar as
     "Video variant job creation failed", and the API logs it under
     [startVideoVariantJob].
  Then rerun this script, with --from to narrow the range.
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
import {
  VIDEO_VARIANTS,
  createVideoVariantJob,
  getVideoVariantOutputUri,
  listLatestVideoVariantJobs,
} from 'util/videoVariants';
import type { TranscoderJob } from 'util/videoVariants';
import type { AttachmentMetadata } from 'util/mediaMetadata';

/** The video stream that every Transcoder job writes next to the variants. */
export const DISCARD_FILE = 'discard.mp4';

/** Not any error that contains "429": its job may exist already, and a retry would pay twice */
const QUOTA_REGEX = /RESOURCE_EXHAUSTED/;

const SCROLL_PAGE_SIZE = 20;
const SCROLL_KEEP_ALIVE = '10m';

export type EnsureOptions = {
  limit?: number;
  concurrency: number;
  from?: string;
  jobsPerMinute: number;
  maxJobs?: number;
  maxConsecutiveErrors: number;
  retryFailed?: boolean;
  dryRun: boolean;
};

export type Result =
  /** No attachmentHash, or no media entry on GCS for it */
  | 'no-media'
  /** Both variants exist */
  | 'complete'
  /** The latest job of the video is still PENDING or RUNNING */
  | 'in-progress'
  /** The latest job of the video FAILED; skipped unless --retry-failed */
  | 'failed'
  /** The latest job SUCCEEDED, yet a variant is missing: a bug to look into */
  | 'missing-after-success'
  /** No attachmentMetadata to size the preview with; run fillAttachmentMetadata.ts first */
  | 'no-metadata'
  /** A job was created in this run */
  | 'created'
  /** --dry-run: a job would have been created */
  | 'would-create'
  /** Needs a job, but the run has reached --max-jobs */
  | 'over-max-jobs'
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
  jobError?: string;
  discardDeleted?: boolean;
  error?: string;
};

type ArticleSource = {
  attachmentHash?: string;
  attachmentMetadata?: AttachmentMetadata;
};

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
 *
 * `reserveJob` is called right before a job is created, and returns false when the run may not
 * create any more.
 */
export async function ensureArticle(
  articleId: string,
  { attachmentHash, attachmentMetadata }: ArticleSource,
  opts: Pick<EnsureOptions, 'dryRun' | 'retryFailed'>,
  pace: () => Promise<void>,
  latestJobs: Map<string, TranscoderJob> = new Map(),
  reserveJob: () => boolean = () => true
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

  const latestJob = latestJobs.get(getVideoVariantOutputUri(entry));
  const jobName = latestJob?.name ?? undefined;
  if (latestJob?.state === 'PENDING' || latestJob?.state === 'RUNNING') {
    return { ...base, result: 'in-progress', missing, jobName };
  }
  if (latestJob?.state === 'SUCCEEDED') {
    return { ...base, result: 'missing-after-success', missing, jobName };
  }
  if (latestJob?.state === 'FAILED' && !opts.retryFailed) {
    const jobError = latestJob.error?.message ?? undefined;
    return { ...base, result: 'failed', missing, jobName, jobError };
  }

  if (!attachmentMetadata) return { ...base, result: 'no-metadata', missing };

  if (!reserveJob()) return { ...base, result: 'over-max-jobs', missing };

  if (opts.dryRun) return { ...base, result: 'would-create', missing };

  await pace();
  const job = await withQuotaRetry(
    () =>
      createVideoVariantJob(entry, {
        batch: true,
        metadata: attachmentMetadata,
      }),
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

  const latestJobs = await listLatestVideoVariantJobs();
  console.info(
    `[ensureVideoVariants] ${latestJobs.size} video(s) with a job that Transcoder keeps`
  );

  const counts = {
    'no-media': 0,
    complete: 0,
    'in-progress': 0,
    failed: 0,
    'missing-after-success': 0,
    created: 0,
    'no-metadata': 0,
    'would-create': 0,
    'over-max-jobs': 0,
    shared: 0,
    error: 0,
  } as Record<Result, number>;
  const pace = createPacer(opts.jobsPerMinute);

  const { maxJobs = Infinity } = opts;
  let reservedJobs = 0;
  const reserveJob = () => {
    if (!(reservedJobs < maxJobs)) return false;
    reservedJobs++;
    return true;
  };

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
    if (!(reservedJobs < maxJobs)) {
      console.info(`[ensureVideoVariants] reached --max-jobs ${maxJobs}`);
      break;
    }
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
          : await ensureArticle(
              doc._id,
              doc._source,
              opts,
              pace,
              latestJobs,
              reserveJob
            );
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
      } else if (outcome.result === 'failed') {
        console.warn(
          `[ensureVideoVariants] failed ${outcome.articleId}: ${outcome.jobName} ${outcome.jobError}`
        );
      } else if (outcome.result === 'missing-after-success') {
        console.error(
          `[ensureVideoVariants] ${outcome.articleId}: ${
            outcome.jobName
          } succeeded, but ${outcome.missing?.join(', ')} is missing`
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

/**
 * Reads the command line. Exits with an error on an unknown or incomplete option: `--max-job 50`
 * or `--dryrun` would otherwise be ignored, and the run would go on without it.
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
      'jobs-per-minute': {
        type: 'number',
        requiresArg: true,
        default: 90,
        description: 'Max Transcoder jobs created a minute.',
      },
      'max-jobs': {
        type: 'number',
        requiresArg: true,
        description: 'Max Transcoder jobs to create, each of which is billed.',
      },
      'max-consecutive-errors': {
        type: 'number',
        requiresArg: true,
        default: 10,
        description:
          'Stop the run after this many articles in a row end in `error`.',
      },
      'retry-failed': {
        type: 'boolean',
        default: false,
        description: 'Create a new job for a video whose latest job FAILED.',
      },
      'dry-run': {
        type: 'boolean',
        default: false,
        description:
          'Report what would be done; create, save and delete nothing.',
      },
    })
    .check(
      positiveIntegerCheck([
        'limit',
        'concurrency',
        'jobs-per-minute',
        'max-jobs',
        'max-consecutive-errors',
      ])
    )
    .check(booleanValueCheck(args, ['dry-run', 'retry-failed']))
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
    jobsPerMinute: argv['jobs-per-minute'],
    maxJobs: argv['max-jobs'],
    maxConsecutiveErrors: argv['max-consecutive-errors'],
    retryFailed: argv['retry-failed'],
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
