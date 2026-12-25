# rumors-api

[![CI test](https://github.com/cofacts/rumors-api/actions/workflows/ci.yml/badge.svg)](https://github.com/cofacts/rumors-api/actions/workflows/ci.yml) [![Coverage Status](https://coveralls.io/repos/github/cofacts/rumors-api/badge.svg?branch=master)](https://coveralls.io/github/cofacts/rumors-api?branch=master)

GraphQL API server for clients like rumors-site and rumors-line-bot

## Configuration

For development, copy `.env.sample` to `.env` and make necessary changes.

For production via [rumors-deploy](http://github.com/cofacts/rumors-deploy), do setups in `docker-compose.yml`.

## Development

### Prerequisite

* Docker & [docker-compose](https://docs.docker.com/compose/install/)

### First-time setup

After cloning this repository & cd into project directory, then install the dependencies.

```
$ git clone --recursive git@github.com:cofacts/rumors-api.git # --recursive for the submodules
$ cd rumors-api

# This ensures gRPC binary package are installed under correct platform during development
$ docker-compose run --rm --entrypoint="npm i" api
```

#### OAuth2
If you want to test OAuth2 authentication, fill in the credentials for the provider you want to test in `.env`.

#### Media
Cofacts API uses Google cloud storage to store user reported media files (image, audio, video files).

Please populate the following fields in `.env` if you want to test this.
- `GCS_CREDENTIALS`: Service account's JSON file content.
- `GCS_BUCKET_NAME`: The Google cloud storage bucket to store files. It must grant the service account the following permission:
  - `storage.objects.list`: required by [cofacts/media-manager](https://cofacts.github.io/media-manager/types/MediaManagerOptions.html)
  - `storage.objects.create`: required by [cofacts/media-manager](https://cofacts.github.io/media-manager/types/MediaManagerOptions.html)
  - `storage.objects.get`: required by [cofacts/media-manager](https://cofacts.github.io/media-manager/types/MediaManagerOptions.html)
  - `storage.objects.delete`: required by [cofacts/media-manager](https://cofacts.github.io/media-manager/types/MediaManagerOptions.html)
  - `storage.objects.update`: required to update metadata
- `GCS_MEDIA_FOLDER`: The prefix for stored files. Trailing `/` is required if you want all root level folders are put under your specified folder.

### Start development servers

```
$ mkdir esdata # For elasticsearch DB
$ docker-compose up
```

This will:

* rumors-api server on `http://localhost:5000`. It will be re-started when you update anyfile.
* rumors-admin-api server on `http://localhost:5500`. It will be re-started when you update anyfile.
* rumors-site on `http://localhost:3000`. You can populate session cookie by "logging-in" using the site
  (when credentials are in-place in `.env`).
  However, it cannot do server-side rendering properly because rumors-site container cannot access
  localhost URLs.
* Kibana on `http://localhost:6222`.
* ElasticSearch DB on `http://localhost:62222`.
* [URL resolver](https://github.com/cofacts/url-resolver) on `http://localhost:4000`

To stop the servers, just `ctrl-c` and all docker containers will be stopped.

### Populate ElasticSearch with data

Ask a team member to send you `nodes` directory, then run:
```
$ docker-compose stop db
```
to stop db instance.

put the `nodes` directory right inside the `esdata` directory created in the previous step, then restart the database using:

```
$ docker-compose start db
```

### Detached mode & Logs

If you do not want a console occupied by docker-compose, you may use detached mode:

```
$ docker-compose up -d
```

Access the logs using:

```
$ docker-compose logs api     # `api' can also be `db', `kibana'.
$ docker-compose logs -f api  # Tail mode
```

### About `src/rumors-db`

This directory is managed by git submodule. Use the following command to update:

```
$ npm run rumors-db:pull
```

## Lint

```
# Please check lint before you pull request
$ npm run lint
# Automatically fixes format error
$ npm run lint:fix
```

## Test

To prepare test DB, first start an elastic search server on port 62223:

```
$ docker run -d \
  -p "62223:9200" \
  --name "rumors-test-db" \
  -e "discovery.type=single-node" \
  -e "xpack.security.enabled=false" \
  elasticsearch:9.3.2

# discovery.type=single-node: ES 7+ expects multi-node cluster by default.
#   Single-node mode skips bootstrap checks (e.g. minimum master nodes) and
#   speeds up startup for local dev/test.
# xpack.security.enabled=false: ES 8+ enables security (auth) by default.
#   Disable it for local test DB so the API can connect without credentials.

# If it says 'The name "rumors-test-db" is already in use',
# Just run:
$ docker start rumors-test-db
```

Then run this to start testing:

```
$ npm t
```

If you get "Elasticsearch ERROR : DELETE http://localhost:62223/replies => socket hang up", please check if test database is running. It takes some time for elasticsearch to boot.

If you want to run test on a specific file (ex: `src/xxx/__tests__/ooo.js`), run:

```
$ npm t -- src/xxx/__tests__/ooo.js
```


When you want to update jest snapshot, run:

```
$ npm t -- -u
```

### Tests requiring additional env vars

- media-integration
  - Requires `GCS_CREDENTIALS` and `GCS_BUCKET_NAME` to be set.
  - will write to the specified bucket.
- fetchStatsFromGA
  - Requires `TEST_DATASET` to be set, and the dataset already exists.
  - Will load data into new tables under the test dataset using [Application Default Credentials](https://cloud.google.com/docs/authentication/application-default-credentials).
  - Please make sure the service account has [enough permissions](https://cloud.google.com/bigquery/docs/batch-loading-data?hl=en#permissions-load-data-into-bigquery).

## Deploy

Build docker image. The following are basically the same, but with different docker tags.

```
$ docker build -t cofacts/rumors-api:latest .
```

Run the docker image on local machine, then visit `http://localhost:5000`.
(To test functions involving DB, ElasticSearch DB must work as `.env` specified.)

```
$ docker run --rm -it -p 5000:5000 -p 5500:5500 --env-file .env cofacts/rumors-api
```

## Admin API

The Admin API running on `http://localhost:5500` is used for managing the data in the database.

On production environments, the Admin APIs are protected by Cloudflare Zero Trust.
Only users and service tokens specified in Cloudflare Access can access the Admin API.

## Cronjob / management scripts

### Clean up old `urls` entries that are not referenced by any article & reply

The `urls` index serves as a cache of URL scrapper and will enlarge as `ListArticle` is invoked with
URLs. The following script cleans up those `urls` that no article & reply currently uses.

```
$ docker-compose exec api node_modules/.bin/babel-node src/scripts/cleanupUrls.js
```

### Fetching user activities from BigQuery
- The user activities of website & chatbot LIFF web views
  are collected and synced to BigQuery using built-in GA4 BigQuery Links.
  - LIFF and website should be different web streams on GA4.
  - Streams are differentiated using `stream_id` on BigQuery.
  - In GA4 BigQuery Link, both "Daily" (results in `events-YYYYMMDD` tables) and "Streaming" (results in `events_intraday_YYYYMMDD` tables) are used.
  - The separation of table respects "Reporting time zone" on Google Analytics.

-  Make sure the following params are set in `.env`:
  `LINE_BOT_EVENT_DATASET_ID`, `GA4_DATASET_ID`, `GA_WEB_STREAM_ID`, `GA_LIFF_STREAM_ID`, `TIMEZONE`.

- Sync script will authenticate to BigQuery using [Application Default Credentials](https://cloud.google.com/docs/authentication/application-default-credentials).
  - Please create a service account under the project, download its key and use `GOOGLE_APPLICATION_CREDENTIALS` env var to
provide the path to your downloaded service account key. See [documentation](https://cloud.google.com/docs/authentication/provide-credentials-adc#local-key) for detail.
  - Please make sure the service account has read-only access to both `LINE_BOT_EVENT_DATASET_ID` and `GA4_DATASET_ID`.

- Make sure the service account behind the key in previous step have the following [minimum roles](https://cloud.google.com/bigquery/docs/running-queries#required_permissions):
  - `BigQuery Job User` on the GCP project
  - `BigQuery Data Viewer` on the dataset specified by `LINE_BOT_EVENT_DATASET_ID`, and the  dataset specified by `GA4_DATASET_ID`.

-  To fetch stats for the current date, run:
```
$ node_modules/.bin/babel-node src/scripts/fetchStatsFromGA.js
```

-  For more options, run the above script with `--help` or see the file level comments.

### Removing article-reply from database
-  To set an article-reply to deleted state on production, run:
```
$ node build/scripts/removeArticleReply.js --userId=<userId> --articleId=<articleId> --replyId=<replyId>
```

-  For more options, run the above script with `--help` or see the file level comments.

### Replace the media of an article
- This command replaces all the variants of a media article's file on GCS with the variants of the new file.

```
$ node build/scripts/replaceMedia.js --articleId=<articleId> --url=<new-file-url>
```

### Generating a spreadsheet of new article-categories for human review
-  To retrieve a spreadsheet of article categories of interest after a specific timestamp, run:
```
$ node build/scripts/genCategoryReview.js -f <ISO Timestamp>
```

-  For more options, run the above script with `--help` or see the file level comments.

### Write article-categories result back to DB and generate ground truth files
First, fill in GOOGLE_SHEETS_API_KEY in `.env`. The API key can be created from [credentials](https://console.cloud.google.com/apis/credentials) page of Google Cloud Platform. We will only access Google Sheets API using this key.

Then, run:
```
$ node -- build/scripts/genBERTInputArticles.js -s <Google spreadsheet ID> -o <Output directory>
```

The ground truth files in JSON will be written to output directory

### Generate a new AI reply for the specified article

This command generates a new AI reply even if the article already has an AI reply before.
Suitable for the scenario when the existing AI reply is not appropriate.
```
$ node build/scripts/genAIReply.js -a <articleId> --temperature=1
```

### Fill in attachmentMetadata of media articles

New media articles get their `attachmentMetadata` (width, height, duration) when they are created. This script fills in the articles stored before that, and those whose probe hit a temporary failure. It probes each attachment with mediainfo.js (range reads on GCS, no full download), and saves the result to every article with that attachment. Run it before the next script, which reads the saved metadata.

It needs, besides the DB in `.env`, `GCS_BUCKET_NAME`, `GCS_MEDIA_FOLDER` and `GCS_CREDENTIALS` of the target environment, with read access to the bucket.

```
# See what it would save, without saving anything
$ node build/scripts/migrations/fillAttachmentMetadata.js --dry-run --limit 50

# Run it on everything
$ node build/scripts/migrations/fillAttachmentMetadata.js
```

- Only articles without `attachmentMetadata` are walked. A probe that fails for good (an unrecognized format, a missing track, width or duration) is saved as `attachmentMetadata.error` and not probed again; the codes are counted at the end.
- A temporary failure (reading GCS) saves nothing and counts as `error`; run the script again to retry those. The exit code is 1 when there are any. After 10 in a row (`--max-consecutive-errors`), the script stops.
- An article whose attachment has no file on GCS counts as `no-media`, saves nothing, and is walked again on every run (a GCS lookup, no probe). Each is logged with its hash, to look into by hand.

### Generate the thumbnail and preview of VIDEO articles

New VIDEO articles get their variants from a Transcoder job started when the article is created (`VIDEO_VARIANT_JOBS_ENABLED`). This script fills in the rest: videos stored before that, and articles whose job could not be created (reported to Rollbar). Uploads that never became articles (e.g. a video only searched for) are not walked, so they get no variants. It only creates jobs for videos missing a variant, and keeps no record of its own, so it can be stopped and rerun at any time. The PREVIEW height follows the orientation in `attachmentMetadata` (180px landscape, 290px portrait or square), so run the script above first: videos without `attachmentMetadata` are skipped and counted as `no-metadata`.

It needs, besides the DB in `.env`:
- `GCS_BUCKET_NAME`, `GCS_MEDIA_FOLDER` and `GCS_CREDENTIALS` of the target environment. The credentials must be able to read and delete objects in the bucket.
- Credentials that can create Transcoder jobs (`roles/transcoder.admin`), through `GOOGLE_APPLICATION_CREDENTIALS`, plus `TRANSCODER_LOCATION` if not `asia-east1`.

```
# See what it would do, without creating or deleting anything
$ node build/scripts/migrations/ensureVideoVariants.js --dry-run --limit 50

# Try a small batch, then check a few variants on GCS
$ node build/scripts/migrations/ensureVideoVariants.js --max-jobs 50

# Run it on everything
$ node build/scripts/migrations/ensureVideoVariants.js
```

- **Never run two at once.** Each run reads the job list only when it starts, so both would create, and pay for, a job for the same video. Wait for one run to end before starting the next.
- `--max-jobs` caps the jobs a run may create, and so what it may cost. Run it again to go on with the next videos. A creation that failed counts too, as Transcoder may have accepted it. `--limit` caps the articles walked instead, so repeating it walks the same articles again.
- The counts are printed at the end, and each job created is logged with its article ID. The exit code is 1 when any article ended in `error`.
- Transcoder allows 100 list requests a minute. After a big backfill, reading the job list goes over that, so the script waits and retries, and can take a few minutes to start.
- After 10 articles in a row end in `error` (`--max-consecutive-errors`), the script stops, since that points to the setup (credentials, `TRANSCODER_LOCATION`, permissions, a full Transcoder queue) rather than to the videos. Fix the cause and run it again.
- Articles that share an attachment are handled once; the others are counted as `shared`.
- Jobs are created in batch mode, at most `--jobs-per-minute` (default 90) a minute, under Transcoder's quota of about 100.
- At the start, the script lists the jobs Transcoder keeps (30 days after a job ends) and takes the latest job of each video. A video whose job is still queued or running is skipped as `in-progress`, so a rerun does not pay for a second job. In batch mode a job can wait in the queue for hours before it is processed (a few seconds per job in the tests), so expect `in-progress` on a rerun soon after a big run.
- A video whose latest job failed (a broken file, an unsupported codec, a video under 5 seconds) is skipped as `failed`, and logged with the job's error. `--retry-failed` creates a new job for those; each one is billed like any other job. A failure older than 30 days is no longer listed, so that video gets a new job.
- A video whose latest job succeeded but still misses a variant is skipped as `missing-after-success` and logged as an error. That points to a wrong output path or config, which a new job would hide.
- A job made with an earlier job config lands there too, as its output files have other names (the first trial jobs wrote `sprite180h0000000000.jpeg`). Once you have confirmed that is the cause, delete the job named in the log with `gcloud transcoder jobs delete <job name> --location=asia-east1` (or your `TRANSCODER_LOCATION`), then run the script again to create a new one. `--dry-run` logs these jobs too. A job is only listed for 30 days after it ends, so older ones need nothing.
- Run it once more after the jobs end: that pass deletes the `discard.mp4` each job leaves next to the variants.
- An unknown option, a number that is missing or not a positive integer, an empty `--from`, or a value such as `--dry-run=yes` (only `true` and `false` are read) stops the script before it does anything. A version without `--max-jobs` ignores it and creates every job, so check that `--help` lists it first.
- For more options, run it with `--help` or see the comments at the top of the file.

## One-off migration scripts

### Fill in `urls` index and `hyperlinks` field for all articles & replies

First, make sure `.env` is configured so that the correct DB is specified.
Then at project root, run:
```
$ node_modules/.bin/babel-node src/scripts/migrations/fillAllHyperlinks.js
```

This script would scan for all articles & replies to fill in their `hyperlinks` field, also populates
`urls` index. The `urls` index is used as cache. If an URL already exists in `urls`, it will not trigger
HTTP request.


### Generate User instances for backend users

First, make sure `.env` is configured so that the correct DB is specified, you might want to create a snapshot before running the script.
Then at project root, run:
```
$ node_modules/.bin/babel-node src/scripts/migrations/createBackendUsers.js
```

This script would scan for all the user references in `analytics`, `articlecategoryfeedbacks`, `articlereplyfeedbacks`,
`articles`, `replies`, `replyrequests`, create users for those that are not already in db and updates all the docs.
See the comments at the top of the script for how users are referenced in each doc.


## Troubleshooting

### Failed to load gRPC binary on Mac

If `rumors-api` server fails to start due to the following error:
```
Cannot find module '/srv/www/node_modules/grpc/src/node/extension_binary/node-v72-linux-x64-glibc/grpc_node.node'
```
try running:
```
npm rebuild --target_platform=linux --target_arch=x64 --target_libc=glibc --update-binary
```

## Legal

`LICENSE` defines the license agreement for the source code in this repository.

`LEGAL.md` is the user agreement for Cofacts data users that leverages Cofacts data provided by API or via cofacts/opendata.
