/**
 * Runs the real Transcoder client against a gRPC server in this process, so that the job list is
 * encoded and decoded as in production. Nothing is sent to Google.
 */
import path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import {
  createVideoVariantJob,
  getVideoVariantOutputUri,
  listLatestVideoVariantJobs,
} from '../videoVariants';

let mockPort;
jest.mock('@google-cloud/video-transcoder', () => {
  const actual = jest.requireActual('@google-cloud/video-transcoder');
  const { credentials } = jest.requireActual('@grpc/grpc-js');
  return {
    TranscoderServiceClient: jest.fn(
      () =>
        new actual.TranscoderServiceClient({
          servicePath: '127.0.0.1',
          port: mockPort,
          sslCreds: credentials.createInsecure(),
        })
    ),
  };
});

const PROTO_DIRS = [
  '@google-cloud/video-transcoder/build/protos',
  'google-gax/build/protos',
].map((dir) => path.join(process.cwd(), 'node_modules', dir));

let server;
let jobs;
let listCalls;
let listErrors;
const savedProject = process.env.GOOGLE_CLOUD_PROJECT;

beforeAll(async () => {
  const { TranscoderService } = grpc.loadPackageDefinition(
    protoLoader.loadSync('google/cloud/video/transcoder/v1/services.proto', {
      includeDirs: PROTO_DIRS,
    })
  ).google.cloud.video.transcoder.v1;

  server = new grpc.Server();
  server.addService(TranscoderService.service, {
    // As Transcoder does, moves the input-only URIs into the config
    CreateJob({ request }, callback) {
      const { inputUri, outputUri, config, ...rest } = request.job;
      const job = {
        ...rest,
        name: `job-${jobs.length}`,
        state: 'PENDING',
        createTime: { seconds: 1000 + jobs.length },
        config: {
          ...config,
          inputs: [{ key: 'input0', uri: inputUri }],
          output: { uri: outputUri },
        },
      };
      jobs.push(job);
      callback(null, job);
    },
    // One job a page
    ListJobs({ request }, callback) {
      listCalls++;
      const error = listErrors.shift();
      if (error) return callback(error);
      const index = Number(request.pageToken || 0);
      callback(null, {
        jobs: jobs.slice(index, index + 1),
        nextPageToken: index + 1 < jobs.length ? String(index + 1) : '',
      });
    },
  });
  mockPort = await new Promise((resolve, reject) =>
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (error, port) => (error ? reject(error) : resolve(port))
    )
  );
});

beforeEach(() => {
  process.env.GOOGLE_CLOUD_PROJECT = 'test-project';
  jobs = [];
  listCalls = 0;
  listErrors = [];
});

afterAll(() => {
  if (savedProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
  else process.env.GOOGLE_CLOUD_PROJECT = savedProject;
  server.forceShutdown();
});

const videoEntry = (hash) => ({
  id: hash,
  variants: ['original'],
  getFile: () => ({ bucket: { name: 'b' }, name: `video/${hash}/original` }),
});

it('finds the latest job of each video in the list', async () => {
  await createVideoVariantJob(videoEntry('a'));
  await createVideoVariantJob(videoEntry('a'));
  await createVideoVariantJob(videoEntry('b'));
  jobs[2].state = 'SUCCEEDED';

  const latest = await listLatestVideoVariantJobs();

  expect(latest.size).toBe(2);
  expect(latest.get(getVideoVariantOutputUri(videoEntry('a')))).toMatchObject({
    name: 'job-1',
    outputUri: '',
    state: 'PENDING',
  });
  expect(latest.get(getVideoVariantOutputUri(videoEntry('b'))).state).toBe(
    'SUCCEEDED'
  );
}, 15000);

it('waits and retries a page when the list quota runs out', async () => {
  await createVideoVariantJob(videoEntry('a'));
  await createVideoVariantJob(videoEntry('b'));
  // The first page is read, then the second hits the quota once
  listErrors = [
    null,
    { code: grpc.status.RESOURCE_EXHAUSTED, message: 'quota' },
  ];

  expect((await listLatestVideoVariantJobs()).size).toBe(2);
  expect(listCalls).toBe(3);
}, 15000);
