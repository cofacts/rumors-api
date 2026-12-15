/*
  Ensures every VIDEO article has its thumbnail and preview variants. Walks
  NORMAL VIDEO articles, and for each one whose variants are not all on GCS,
  creates a Transcoder job. Safe to stop and rerun at any time: what exists on
  GCS decides what is left to do.

  Usage:
    node build/scripts/migrations/ensureVideoVariants.js \
      [--limit N] [--concurrency 5] [--batch-size 20] \
      [--from 2026-01-01T00:00:00Z] [--rerun results.jsonl] \
      [--retry-failed] [--jobs-per-minute 90] [--max-consecutive-errors 10] \
      [--dry-run] [--output file.jsonl]

  For each article, in this order:
  1. Job record. A job created by this script leaves a record at
     `variant-jobs/video/<hash>.json`, next to the media folders so that
     media-manager does not list it as a variant. While the record says the
     job is PENDING or RUNNING, the job's current state is fetched and saved,
     with its start and end time once it has finished; a job still in
     progress is skipped.
  2. Variants. A video with both variants is complete. Its `discard.mp4` (the
     video stream every Transcoder job must output) is deleted.
  3. A job that SUCCEEDED but left a variant missing is a bug in the output
     path or the job config. It is logged as an error and not rebuilt.
  4. A job that FAILED (a broken file, an unsupported codec, a video shorter
     than Transcoder accepts) is skipped unless --retry-failed is given.
  5. Otherwise a batch-mode job is created and its record saved.

  Jobs created on upload write no record. Their variants are on GCS within
  about half a minute, so they count as complete. If this script reaches such
  a video before its job finishes, or after it failed, it creates a second
  job, which writes the same files.

  Notes:
  - Each article's result is written as one JSON line to --output. A job that
    finished since the last run adds its `processingSeconds`. --rerun takes
    such a file and only walks the articles whose result was `error`, plus
    those whose result was `failed` when --retry-failed is given.
  - Articles that share an attachment are handled once per run; the others
    are reported as `shared`.
  - After --max-consecutive-errors articles in a row end in `error`, the run
    stops: errors in a row point to the setup (credentials, location,
    permissions, a full queue) rather than to the videos.
  - --from filters by `createdAt`.
  - Transcoder accepts about 100 job creations a minute per project, so job
    creation is paced by --jobs-per-minute, and retried with exponential
    backoff on RESOURCE_EXHAUSTED.
  - --dry-run reads everything and writes nothing: no job, record or delete.
*/

import 'dotenv/config';
import 'util/catchUnhandledRejection';

import fs from 'fs';
import readline from 'readline';
import yargs from 'yargs';
import { SingleBar } from 'cli-progress';
import type { File } from '@google-cloud/storage';

import client from 'util/client';
import getAllDocs from 'util/getAllDocs';
import mediaManager from 'util/mediaManager';
import {
  VIDEO_VARIANTS,
  createVideoVariantJob,
  getVideoVariantJob,
} from 'util/videoVariants';

/** The video stream that every Transcoder job writes next to the variants. */
export const DISCARD_FILE = 'discard.mp4';

const IN_PROGRESS_STATES = ['PENDING', 'RUNNING'];

/** gRPC status code for NOT_FOUND */
const GRPC_NOT_FOUND = 5;

const QUOTA_REGEX = /429|RESOURCE_EXHAUSTED/i;

const SCROLL_KEEP_ALIVE = '10m';

export type EnsureOptions = {
  limit?: number;
  concurrency: number;
  batchSize: number;
  from?: string;
  rerun?: string;
  retryFailed: boolean;
  jobsPerMinute: number;
  maxConsecutiveErrors: number;
  dryRun: boolean;
  output: string;
};

export type Result =
  /** No attachmentHash, or no media entry on GCS for it */
  | 'no-media'
  /** Both variants exist */
  | 'complete'
  /** A job from an earlier run is still PENDING or RUNNING */
  | 'running'
  /** The job from an earlier run FAILED; skipped without --retry-failed */
  | 'failed'
  /** The job from an earlier run SUCCEEDED, yet a variant is missing */
  | 'succeeded-missing'
  /** A job was created in this run */
  | 'created'
  /** --dry-run: a job would have been created */
  | 'would-create'
  /** Another article with the same attachment was handled earlier in this run */
  | 'shared'
  /** Something threw; rerun with --rerun */
  | 'error';

export type Outcome = {
  articleId: string;
  attachmentHash?: string;
  result: Result;
  missing?: string[];
  jobName?: string;
  discardDeleted?: boolean;
  /** Seconds from start to end of a job that finished since the last run */
  processingSeconds?: number;
  error?: string;
};

type JobRecord = {
  name: string;
  createdAt: string;
  state: string;
  startTime?: string;
  endTime?: string;
  error?: string;
};

/** google.protobuf.Timestamp as the Transcoder client returns it */
type Timestamp = {
  seconds?: number | string | { toString(): string } | null;
  nanos?: number | null;
} | null;

function toIsoString(ts: Timestamp | undefined): string | undefined {
  if (!ts?.seconds) return undefined;
  const ms =
    Number(String(ts.seconds)) * 1000 + Math.round((ts.nanos ?? 0) / 1e6);
  return new Date(ms).toISOString();
}

type ArticleSource = { attachmentHash?: string };

/**
 * The job record of a video: `variant-jobs/video/<hash>.json`, next to the media folders
 * and not inside `video/<hash>/`, so that media-manager does not list it as a variant.
 */
export function getJobRecordFile(attachmentHash: string): File {
  const original = mediaManager.getFile(attachmentHash);
  const recordName = original.name.replace(
    /video\/(.+)\/original$/,
    'variant-jobs/video/$1.json'
  );
  if (recordName === original.name) {
    throw new Error(`Media entry ${attachmentHash} is not a video`);
  }
  return original.bucket.file(recordName);
}

async function readJobRecord(file: File): Promise<JobRecord | null> {
  const [exists] = await file.exists();
  if (!exists) return null;
  const [content] = await file.download();
  return JSON.parse(content.toString('utf8'));
}

async function saveJobRecord(file: File, record: JobRecord): Promise<void> {
  await file.save(JSON.stringify(record), {
    contentType: 'application/json',
    resumable: false,
  });
}

/**
 * Fetches the current state of a recorded job that was still in progress. Transcoder
 * deletes a job some time after it completes; a job it no longer knows is treated as if
 * there were no record, so the variants on GCS decide.
 */
async function refreshJobRecord(
  record: JobRecord,
  file: File,
  dryRun: boolean
): Promise<JobRecord | null> {
  let job;
  try {
    job = await getVideoVariantJob(record.name);
  } catch (e) {
    if ((e as { code?: number }).code === GRPC_NOT_FOUND) return null;
    throw e;
  }
  const state = String(job.state);
  if (state === record.state) return record;

  const updated: JobRecord = { ...record, state };
  const startTime = toIsoString(job.startTime);
  const endTime = toIsoString(job.endTime);
  if (startTime) updated.startTime = startTime;
  if (endTime) updated.endTime = endTime;
  if (job.error?.message) updated.error = job.error.message;
  if (!dryRun) await saveJobRecord(file, updated);
  return updated;
}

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
  opts: Pick<EnsureOptions, 'retryFailed' | 'dryRun'>,
  pace: () => Promise<void>
): Promise<Outcome> {
  if (!attachmentHash) return { articleId, result: 'no-media' };
  const base: Pick<
    Outcome,
    'articleId' | 'attachmentHash' | 'processingSeconds'
  > = { articleId, attachmentHash };

  const recordFile = getJobRecordFile(attachmentHash);
  let record = await readJobRecord(recordFile);
  if (record && IN_PROGRESS_STATES.includes(record.state)) {
    record = await refreshJobRecord(record, recordFile, opts.dryRun);
    if (record && IN_PROGRESS_STATES.includes(record.state)) {
      return { ...base, result: 'running', jobName: record.name };
    }
    // The job finished since the last run: report how long it took, once.
    if (record?.startTime && record.endTime) {
      base.processingSeconds =
        (Date.parse(record.endTime) - Date.parse(record.startTime)) / 1000;
    }
  }

  // Listed after the job state is read, so a job that has just succeeded shows its files.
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

  if (record?.state === 'SUCCEEDED') {
    console.error(
      `[ensureVideoVariants] job ${
        record.name
      } succeeded but ${attachmentHash} is missing ${missing.join(', ')}`
    );
    return {
      ...base,
      result: 'succeeded-missing',
      missing,
      jobName: record.name,
    };
  }

  if (record?.state === 'FAILED' && !opts.retryFailed) {
    return {
      ...base,
      result: 'failed',
      missing,
      jobName: record.name,
      error: record.error,
    };
  }

  if (opts.dryRun) return { ...base, result: 'would-create', missing };

  await pace();
  const job = await withQuotaRetry(
    () => createVideoVariantJob(entry, { batch: true }),
    attachmentHash
  );
  // createVideoVariantJob only returns null when nothing is missing, which was checked above.
  if (!job?.name) return { ...base, result: 'complete' };

  await saveJobRecord(recordFile, {
    name: job.name,
    createdAt: new Date().toISOString(),
    state: String(job.state),
  });
  return { ...base, result: 'created', missing, jobName: job.name };
}

/**
 * Article IDs whose result in an earlier output was `error`, and also `failed` when
 * failed jobs are to be retried; without --retry-failed they would only be skipped again.
 */
async function readRerunIds(
  path: string,
  retryFailed: boolean
): Promise<string[]> {
  const ids: string[] = [];
  const lines = readline.createInterface({ input: fs.createReadStream(path) });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const { articleId, result } = JSON.parse(line) as Outcome;
    if (result === 'error' || (retryFailed && result === 'failed')) {
      ids.push(articleId);
    }
  }
  return ids;
}

export default async function main(
  opts: EnsureOptions
): Promise<Record<Result, number>> {
  const filter: Array<Record<string, unknown>> = [
    { term: { articleType: 'VIDEO' } },
    { term: { status: 'NORMAL' } },
  ];
  if (opts.from) filter.push({ range: { createdAt: { gte: opts.from } } });
  if (opts.rerun) {
    filter.push({
      ids: { values: await readRerunIds(opts.rerun, opts.retryFailed) },
    });
  }
  const query = { bool: { filter } };

  const { count: total } = await client.count({ index: 'articles', query });
  const target = opts.limit ? Math.min(total, opts.limit) : total;
  console.info(
    `[ensureVideoVariants] ${target} of ${total} VIDEO article(s)${
      opts.dryRun ? ' (dry run)' : ''
    }`
  );

  const out = fs.createWriteStream(opts.output, { flags: 'a' });
  const counts = {
    'no-media': 0,
    complete: 0,
    running: 0,
    failed: 0,
    'succeeded-missing': 0,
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
    size: opts.batchSize,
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
      out.write(JSON.stringify(outcome) + '\n');
      processed++;
      bar.update(processed);
    })();
    pending.add(task);
    task.finally(() => pending.delete(task));
  }

  await Promise.all(pending);
  bar.stop();
  await new Promise((r) => out.end(r));
  console.info(
    `[ensureVideoVariants] done. ${Object.entries(counts)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ')}. Results in ${opts.output}`
  );
  if (stopped) {
    throw new Error(
      `[ensureVideoVariants] stopped after ${consecutiveErrors} errors in a row; fix the cause and run again. Last error: ${lastError}`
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
      'batch-size': {
        type: 'number',
        default: 20,
        description: 'Articles per scroll page.',
      },
      from: {
        type: 'string',
        description: 'Only articles with createdAt >= this ISO timestamp.',
      },
      rerun: {
        type: 'string',
        description:
          'An earlier output file; only its `error` articles are processed, plus its `failed` ones with --retry-failed.',
      },
      'retry-failed': {
        type: 'boolean',
        default: false,
        description: 'Create a new job for videos whose job FAILED.',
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
      output: {
        type: 'string',
        default: `ensure-video-variants-${new Date()
          .toISOString()
          .replace(/[:.]/g, '-')}.jsonl`,
        description: 'JSON Lines file for the result of each article.',
      },
    })
    .help('help')
    .parseSync();

  main({
    limit: argv.limit,
    concurrency: argv.concurrency,
    batchSize: argv['batch-size'],
    from: argv.from,
    rerun: argv.rerun,
    retryFailed: argv['retry-failed'],
    jobsPerMinute: argv['jobs-per-minute'],
    maxConsecutiveErrors: argv['max-consecutive-errors'],
    dryRun: argv['dry-run'],
    output: argv.output,
  }).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
