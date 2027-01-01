/* MediaManager related integration tests */
import path from 'path';
import http from 'http';
import handler from 'serve-handler';
import fetch from 'node-fetch';

import gql from 'util/GraphQL';
import client from 'util/client';
import delayForMs from 'util/delayForMs';
import { getReplyRequestId } from 'graphql/mutations/CreateOrUpdateReplyRequest';
import replaceMedia from 'scripts/replaceMedia';

// Media URLs are only fetched from public addresses, but the file server below is on
// loopback. Here, make the agents that check each connection allow loopback, and only
// loopback. Refusing non-public addresses is tested in util/safeMediaUrl and
// ListArticles-mediaUrl; fetching from a public URL is tested in createTranscript.
jest.mock('util/safeMediaUrl', () => {
  const actual = jest.requireActual('util/safeMediaUrl');
  return {
    ...actual,
    createSafeMediaRequest: async (mediaUrl) =>
      actual.createSafeMediaRequest(
        mediaUrl,
        await actual.createSafeAgents({
          filter: (address, { range }) => range === 'loopback',
        })
      ),
  };
});

/**
 * Deletes the article CreateMediaArticle made for `user`, with its ydoc and
 * reply request. Missing docs are ignored (e.g. no ydoc when the transcript
 * failed). Refreshes, because the tests upload the same small.jpg and
 * CreateMediaArticle looks the article up by attachmentHash: a deleted but
 * still searchable article would be reused, and the mutation then fails with
 * document_missing_exception.
 */
function deleteArticleDocs(articleId, user) {
  const opts = { ignore: [404] };
  return Promise.all([
    client.delete({ index: 'articles', id: articleId, refresh: 'true' }, opts),
    client.delete({ index: 'ydocs', id: articleId, refresh: 'true' }, opts),
    client.delete(
      {
        index: 'replyrequests',
        id: getReplyRequestId({
          articleId,
          userId: user.id,
          appId: user.appId,
        }),
        refresh: 'true',
      },
      opts
    ),
  ]);
}

if (process.env.GCS_CREDENTIALS && process.env.GCS_BUCKET_NAME) {
  // File server serving test input file in __fixtures__/media-integration
  //
  const server = http.createServer((req, res) =>
    handler(req, res, {
      public: path.join(__dirname, '../__fixtures__/media-integration'),
    })
  );
  server.on('error', console.error);
  let serverUrl = '';

  beforeAll(async () => {
    // Start up file server
    serverUrl = await new Promise((resolve, reject) => {
      server.listen(() => {
        const addr = server.address();
        if (typeof addr === 'string' || addr === null) {
          return reject(`server.listen return wrong address: ${addr}`);
        }
        resolve(`http://localhost:${addr.port}`);
      });
    });

    console.info(`[Media Integration] file server listening at ${serverUrl}`);
  });

  // Articles created by the tests below. Each test cleans up after itself,
  // but a failed assertion skips that; afterAll removes whatever is left so it
  // cannot leak into suites that run later (e.g. ListReplyRequests).
  const createdArticleIds = new Set();
  const USER = { id: 'foo', appId: 'WEBSITE' };

  afterAll(async () => {
    await Promise.all(
      [...createdArticleIds].map((articleId) =>
        deleteArticleDocs(articleId, USER)
      )
    );

    // CreateMediaArticle writes TRANSCRIPT / EMBEDDING airesponses (via
    // createTranscript and createMediaEmbedding) that the tests never delete.
    await client.indices.refresh({ index: 'airesponses' });
    await client.deleteByQuery({
      index: 'airesponses',
      refresh: true,
      conflicts: 'proceed',
      query: {
        bool: {
          filter: [
            { term: { userId: USER.id } },
            { term: { appId: USER.appId } },
            { terms: { type: ['TRANSCRIPT', 'EMBEDDING'] } },
          ],
        },
      },
    });

    // File server teardown
    await new Promise((resolve) => server.close(resolve));
    console.info(`[Media Integration] file server closed.`);
  });

  it('blocks mismatched articleType', async () => {
    // Simulates user login
    const context = {
      user: { id: 'foo', appId: 'WEBSITE' },
    };

    const createMediaArticleResult = await gql`
      mutation ($mediaUrl: String!) {
        CreateMediaArticle(
          mediaUrl: $mediaUrl
          articleType: VIDEO
          reference: { type: LINE }
        ) {
          id
        }
      }
    `(
      {
        mediaUrl: `${serverUrl}/small.jpg`, // An image, does not match VIDEO articleType
      },
      context
    );

    expect(createMediaArticleResult.errors).toMatchInlineSnapshot(`
      Array [
        [GraphQLError: Specified article type is "VIDEO", but the media file is a image.],
      ]
    `);
  });

  it('creates image article and can get signed URL', async () => {
    // Simulates user login
    const context = {
      user: { id: 'foo', appId: 'WEBSITE' },
    };

    const createMediaArticleResult = await gql`
      mutation ($mediaUrl: String!) {
        CreateMediaArticle(
          mediaUrl: $mediaUrl
          articleType: IMAGE
          reference: { type: LINE }
        ) {
          id
        }
      }
    `(
      {
        mediaUrl: `${serverUrl}/small.jpg`,
      },
      context
    );

    expect(createMediaArticleResult.errors).toBeUndefined();
    const articleId = createMediaArticleResult.data.CreateMediaArticle.id;
    createdArticleIds.add(articleId);

    const getArticleResult = await gql`
      query ($articleId: String!) {
        GetArticle(id: $articleId) {
          attachmentHash
          originalUrl: attachmentUrl(variant: ORIGINAL)
          previewUrl: attachmentUrl(variant: PREVIEW)
          thumbnailUrl: attachmentUrl(variant: THUMBNAIL)
        }
      }
    `({ articleId }, context);

    expect(getArticleResult.errors).toBeUndefined();
    expect(
      getArticleResult.data.GetArticle.attachmentHash
    ).toMatchInlineSnapshot(
      `"image.vDph4g.__-AD6SDgAebG8cbwifBB-Dj0yPjo8ETgAOAA4P_8_8"`
    );
    expect(typeof getArticleResult.data.GetArticle.originalUrl).toBe('string');

    // Test can fetch thumbnail meta data
    let resp;
    while (
      !resp ||
      resp.headers.get('Content-Type').startsWith('application/xml') // GCS returns XML for error
    ) {
      resp = await fetch(getArticleResult.data.GetArticle.thumbnailUrl);
      await delayForMs(1000); // Wait for upload to finish
    }

    expect(resp.headers.get('Content-Type')).toMatchInlineSnapshot(
      `"image/jpeg"`
    );
    expect(resp.headers.get('Content-Length')).toMatchInlineSnapshot(`"8196"`);

    await delayForMs(1000); // Wait for setMetadata operation to finish

    // Expect metadata being set
    resp = await fetch(getArticleResult.data.GetArticle.thumbnailUrl); // Fetch again for latest header
    expect(resp.headers.get('Cache-Control')).toMatchInlineSnapshot(
      `"public, max-age=31536000, immutable"`
    );

    // Cleanup
    await deleteArticleDocs(articleId, context.user);
    createdArticleIds.delete(articleId);
  }, 60000);

  it('can replace media for article', async () => {
    // Simulates user login
    const context = {
      user: { id: 'foo', appId: 'WEBSITE' },
    };

    const createMediaArticleResult = await gql`
      mutation ($mediaUrl: String!) {
        CreateMediaArticle(
          mediaUrl: $mediaUrl
          articleType: IMAGE
          reference: { type: LINE }
        ) {
          id
        }
      }
    `(
      {
        mediaUrl: `${serverUrl}/small.jpg`,
      },
      context
    );

    expect(createMediaArticleResult.errors).toBeUndefined();
    const articleId = createMediaArticleResult.data.CreateMediaArticle.id;
    createdArticleIds.add(articleId);

    const articleBeforeReplace = await gql`
      query ($articleId: String!) {
        GetArticle(id: $articleId) {
          thumbnailUrl: attachmentUrl(variant: THUMBNAIL)
        }
      }
    `({ articleId }, context);

    // Wait until thumbnail is fully uploaded
    {
      let resp;
      while (
        !resp ||
        resp.headers.get('Content-Type').startsWith('application/xml') // GCS returns XML for error
      ) {
        resp = await fetch(articleBeforeReplace.data.GetArticle.thumbnailUrl);
        await delayForMs(1000); // Wait for upload to finish
      }
    }

    await replaceMedia({ articleId, url: `${serverUrl}/replaced.jpg` });

    // Old signed URLs remain readable for any other article that shares the media.
    const resp = await fetch(articleBeforeReplace.data.GetArticle.thumbnailUrl);
    expect(resp.status).toBe(200);

    const articleAfterReplace = await gql`
      query ($articleId: String!) {
        GetArticle(id: $articleId) {
          attachmentHash
          thumbnailUrl: attachmentUrl(variant: THUMBNAIL)
        }
      }
    `({ articleId }, context);

    expect(
      (await fetch(articleAfterReplace.data.GetArticle.thumbnailUrl)).status
    ).toBe(200);

    expect(
      articleAfterReplace.data.GetArticle.attachmentHash
    ).toMatchInlineSnapshot(
      `"image.vDjh4g.__-AD6SDgAeTEcED___AA_Ej8y_Dg8EDgAOAA4P_8_8"`
    );

    // Cleanup
    await deleteArticleDocs(articleId, context.user);
    createdArticleIds.delete(articleId);
  }, 60000);
} else {
  // Skipped in the default (no-credential) CI run to avoid real GCS calls
  // (cost + flakiness). Exercised by the integration workflow, which sets
  // GCS_CREDENTIALS and GCS_BUCKET_NAME.
  describe.skip('MediaManager integration (requires GCS credentials)', () => {
    it('runs only when GCS credentials are configured', () => {});
  });
}
