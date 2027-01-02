import gql from 'util/GraphQL';
import { loadFixtures, unloadFixtures } from 'util/fixtures';
import { createTranscript } from 'graphql/util';
import { createEmbedding, createMediaEmbedding } from 'util/embedding';
import ListArticles from '../ListArticles';
import fixtures, {
  noAttachmentHashFixtures,
  knnRetrieverFixtures,
  knnHighlightFixtures,
  knnPageFixtures,
  knnRankingFixtures,
  knnMediaRankingFixtures,
  knnMediaTypeFixtures,
} from '../__fixtures__/ListArticles';
import { queryVector } from 'util/vectors';
import mediaManager from 'util/mediaManager';

jest.mock('util/mediaManager');

// Just mock createTranscript, keep others normal
// Ref: https://jestjs.io/docs/mock-functions#mocking-partials
jest.mock('graphql/util', () => {
  const originalGrapQLUtil = jest.requireActual('../../util');
  return {
    __esModule: true,
    ...originalGrapQLUtil,
    createTranscript: jest.fn(),
  };
});

/**
 * Makes mediaManager.insert() act like an upload that has completed.
 *
 * @returns {object} the media entry that insert() resolves to
 */
function mockUploadedMedia() {
  const mediaEntry = { variants: [], getFile: jest.fn() };
  mediaManager.insert.mockImplementationOnce(async ({ onUploadStop }) => {
    setImmediate(() => onUploadStop(null));
    return mediaEntry;
  });
  return mediaEntry;
}

jest.mock('util/embedding', () => ({
  createEmbedding: jest.fn(),
  createMediaEmbedding: jest.fn(),
  // Reads airesponses for real
  getCachedEmbedding: jest.requireActual('util/embedding').getCachedEmbedding,
  getQueryEmbeddingCacheId: (text) => `query-text:${text}`,
  getReplyEmbeddingCacheId: (text, ref) => `reply:${text}:${ref || ''}`,
  isEmbeddedMediaType: jest.requireActual('util/embedding').isEmbeddedMediaType,
}));

/** Context of a logged-in user; query embeddings are only created for one */
const loggedIn = { user: { id: 'u', appId: 'a' }, userId: 'u', appId: 'a' };

/** kNN thresholds for every doc type, as the embedding filter */
const emb = (similarity) => ({
  textDocSimilarity: similarity,
  imageDocSimilarity: similarity,
  videoDocSimilarity: similarity,
});

describe('ListArticles', () => {
  beforeAll(() => loadFixtures(fixtures));
  beforeEach(() => {
    mediaManager.insert.mockClear();
    createTranscript.mockClear();
  });

  const getCursor = async (id) => {
    const {
      data: {
        ListArticles: { edges },
      },
    } = await gql`
      {
        ListArticles {
          edges {
            node {
              id
            }
            cursor
          }
        }
      }
    `();
    return edges.find(({ node }) => node.id === id).cursor;
  };

  it('lists all articles', async () => {
    expect(
      await gql`
        {
          ListArticles {
            totalCount
            edges {
              node {
                id
              }
            }
          }
        }
      `()
    ).toMatchSnapshot();
  });

  it('sorts', async () => {
    expect(
      await gql`
        {
          ListArticles(orderBy: [{ updatedAt: DESC }]) {
            edges {
              node {
                id
                updatedAt
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('by updatedAt DESC');

    expect(
      await gql`
        {
          ListArticles(orderBy: [{ replyRequestCount: DESC }]) {
            edges {
              node {
                id
                replyRequestCount
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('by replyRequestCount DESC');

    expect(
      await gql`
        {
          ListArticles(orderBy: [{ lastRepliedAt: DESC }]) {
            edges {
              node {
                id
                articleReplies(status: NORMAL) {
                  createdAt
                }
              }
            }
          }
        }
      `()
    ).toMatchSnapshot('by lastRepliedAt DESC');

    // Should be identical to 'by lastRepliedAt DESC' snapshot,
    // but excludes articles without any article replies
    expect(
      (
        await gql`
          {
            ListArticles(
              filter: { articleReply: { statuses: [NORMAL] } }
              orderBy: [{ lastMatchingArticleReplyCreatedAt: DESC }]
            ) {
              edges {
                node {
                  id
                  articleReplies {
                    createdAt
                  }
                }
              }
            }
          }
        `()
      ).data.ListArticles
    ).toMatchInlineSnapshot(`
      Object {
        "edges": Array [
          Object {
            "node": Object {
              "articleReplies": Array [
                Object {
                  "createdAt": "2020-02-11T15:11:04.472Z",
                },
                Object {
                  "createdAt": "2020-02-09T15:11:04.472Z",
                },
                Object {
                  "createdAt": "2020-02-10T15:11:04.472Z",
                },
              ],
              "id": "listArticleTest4",
            },
          },
          Object {
            "node": Object {
              "articleReplies": Array [
                Object {
                  "createdAt": "2020-02-09T15:11:04.472Z",
                },
              ],
              "id": "listArticleTest2",
            },
          },
          Object {
            "node": Object {
              "articleReplies": Array [
                Object {
                  "createdAt": "2020-02-08T15:11:04.472Z",
                },
                Object {
                  "createdAt": "2020-02-05T14:41:19.044Z",
                },
              ],
              "id": "listArticleTest1",
            },
          },
        ],
      }
    `);
  });

  const testReplyCount = async (expression) => {
    // Lists only articles with more than one reply.
    const pair = expression ? `${expression}: 1` : expression;
    expect(
      await gql`
        {
          ListArticles(filter: { replyCount: {${pair}} }) {
            edges {
              node {
                id
                replyCount
              }
            }
          }
        }
      `()
    ).toMatchSnapshot();
  };

  it('filters by replyCount EQ', () => testReplyCount('EQ'));
  it('filters by replyCount LT', () => testReplyCount('LT'));
  it('filters by replyCount GT', () => testReplyCount('GT'));
  it('filters by invalid operator', () => testReplyCount('INVALID'));
  it('filters by null operator', () => testReplyCount(''));

  it('filters by moreLikeThis', async () => {
    expect(
      await gql`
        {
          ListArticles(
            filter: {
              moreLikeThis: {
                like: "人間相見是何年？牽攣乖隔，各欲白首。"
                minimumShouldMatch: "5%"
              }
            }
          ) {
            edges {
              node {
                id
              }
              highlight {
                text
                hyperlinks {
                  url
                  title
                  summary
                }
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot();
  });

  it('filters by moreLikeThis and given text, find articles containing hyperlinks with the said text', async () => {
    expect(
      await gql`
        query ($like: String) {
          ListArticles(
            filter: { moreLikeThis: { like: $like, minimumShouldMatch: "5%" } }
          ) {
            edges {
              node {
                id
                hyperlinks {
                  summary
                  topImageUrl
                }
              }
              highlight {
                text
                hyperlinks {
                  url
                  title
                  summary
                }
              }
            }
          }
        }
      `({
        like: `
          1. text -> ariticles linked to the content
          居有頃，倚柱彈其劍，歌曰：「長鋏歸來乎！食無魚！」左右以告。孟嘗君曰：「食之
          ，比門下之客。」居有頃，復彈其鋏，歌曰：「長鋏歸來乎！出無車！」
        `,
      })
    ).toMatchSnapshot();
  });

  it("filters by moreLikeThis and given URL, find articles with the said URL's content", async () => {
    expect(
      await gql`
        query ($like: String) {
          ListArticles(
            filter: { moreLikeThis: { like: $like, minimumShouldMatch: "5%" } }
          ) {
            edges {
              node {
                id
                hyperlinks {
                  summary
                  topImageUrl
                }
              }
              highlight {
                text
                hyperlinks {
                  url
                  title
                  summary
                }
              }
            }
          }
        }
      `({
        like: `
          2. URL -> article with given URL's content
          http://出師表.com
        `,
      })
    ).toMatchSnapshot();
  });

  it('filters by replyRequestCount', async () => {
    // Lists only articles with more than 1 reply requests
    expect(
      await gql`
        {
          ListArticles(filter: { replyRequestCount: { GT: 1 } }) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot();
  });

  it('filters by userId, appId and fromUserOfArticleId', async () => {
    // Lists only articles by userId & appId
    expect(
      await gql`
        {
          ListArticles(filter: { userId: "user1", appId: "app1" }) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('userId = user1, appId = app1');

    // Lists only articles by fromUserOfArticleId
    expect(
      await gql`
        {
          ListArticles(filter: { fromUserOfArticleId: "listArticleTest1" }) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('author of listArticleTest1');
  });

  it('filters by time range', async () => {
    expect(
      await gql`
        {
          ListArticles(
            filter: { createdAt: { GT: "2020-02-06T00:00:00.000Z" } }
          ) {
            edges {
              node {
                id
                createdAt
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('later than 2020-02-06');
    expect(
      await gql`
        {
          ListArticles(
            filter: { createdAt: { LTE: "2020-02-06T00:00:00.000Z" } }
          ) {
            edges {
              node {
                id
                createdAt
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('earlier or equal to 2020-02-06');
    expect(
      await gql`
        {
          ListArticles(
            filter: {
              createdAt: {
                GTE: "2020-02-04T00:00:00.000Z"
                LTE: "2020-02-06T00:00:00.000Z"
              }
            }
          ) {
            edges {
              node {
                id
                createdAt
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('between 2020-02-04 and 2020-02-06');
  });

  it('filters by replies time range', async () => {
    expect(
      await gql`
        {
          ListArticles(
            filter: { repliedAt: { GT: "2020-02-06T00:00:00.000Z" } }
          ) {
            edges {
              node {
                id
                articleReplies(status: NORMAL) {
                  createdAt
                }
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('later than 2020-02-06');
    expect(
      await gql`
        {
          ListArticles(
            filter: { repliedAt: { LTE: "2020-02-06T00:00:00.000Z" } }
          ) {
            edges {
              node {
                id
                articleReplies(status: NORMAL) {
                  createdAt
                }
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('earlier or equal to 2020-02-06');
    expect(
      await gql`
        {
          ListArticles(
            filter: {
              repliedAt: {
                GTE: "2020-02-04T00:00:00.000Z"
                LTE: "2020-02-06T00:00:00.000Z"
              }
            }
          ) {
            edges {
              node {
                id
                articleReplies(status: NORMAL) {
                  createdAt
                }
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('between 2020-02-04 and 2020-02-06');
  });

  it('filters by articleReplies filter', async () => {
    // This should be identical to "earlier or equal to 2020-02-06" snapshot
    expect(
      (
        await gql`
          {
            ListArticles(
              filter: {
                articleReply: { createdAt: { GT: "2020-02-06T00:00:00.000Z" } }
              }
            ) {
              edges {
                node {
                  id
                  articleReplies {
                    createdAt
                  }
                }
              }
            }
          }
        `()
      ).data.ListArticles
    ).toMatchInlineSnapshot(`
      Object {
        "edges": Array [
          Object {
            "node": Object {
              "articleReplies": Array [
                Object {
                  "createdAt": "2020-02-11T15:11:04.472Z",
                },
                Object {
                  "createdAt": "2020-02-09T15:11:04.472Z",
                },
                Object {
                  "createdAt": "2020-02-10T15:11:04.472Z",
                },
              ],
              "id": "listArticleTest4",
            },
          },
          Object {
            "node": Object {
              "articleReplies": Array [
                Object {
                  "createdAt": "2020-02-09T15:11:04.472Z",
                },
              ],
              "id": "listArticleTest2",
            },
          },
          Object {
            "node": Object {
              "articleReplies": Array [
                Object {
                  "createdAt": "2020-02-08T15:11:04.472Z",
                },
                Object {
                  "createdAt": "2020-02-05T14:41:19.044Z",
                },
              ],
              "id": "listArticleTest1",
            },
          },
        ],
      }
    `);

    // Should be identical to replied with NOT_RUMOR and OPINIONATED snapshot
    expect(
      (
        await gql`
          {
            ListArticles(
              filter: { articleReply: { replyTypes: [NOT_RUMOR, OPINIONATED] } }
            ) {
              edges {
                node {
                  id
                  articleReplies {
                    replyType
                  }
                }
              }
            }
          }
        `()
      ).data.ListArticles
    ).toMatchInlineSnapshot(`
      Object {
        "edges": Array [
          Object {
            "node": Object {
              "articleReplies": Array [
                Object {
                  "replyType": "OPINIONATED",
                },
                Object {
                  "replyType": "NOT_ARTICLE",
                },
                Object {
                  "replyType": "NOT_ARTICLE",
                },
              ],
              "id": "listArticleTest4",
            },
          },
          Object {
            "node": Object {
              "articleReplies": Array [
                Object {
                  "replyType": "NOT_RUMOR",
                },
                Object {
                  "replyType": "NOT_ARTICLE",
                },
              ],
              "id": "listArticleTest1",
            },
          },
        ],
      }
    `);
  });

  it('filters by status', async () => {
    expect(
      await gql`
        {
          ListArticles(filter: { statuses: [BLOCKED] }) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchInlineSnapshot(`
      Object {
        "data": Object {
          "ListArticles": Object {
            "edges": Array [
              Object {
                "node": Object {
                  "id": "blockedArticle",
                },
              },
            ],
            "totalCount": 1,
          },
        },
      }
    `);
  });

  it('filters by mixed query', async () => {
    // Mixes 'should' and 'filter' query. At least 1 'should' must match.
    // Therefore, this query should only match 1 result instead of all that satisfies replyRequestCount: { GT: 0 }
    expect(
      await gql`
        {
          ListArticles(
            filter: {
              moreLikeThis: {
                like: "憶昔封書與君夜，金鑾殿後欲明天。今夜封書在何處？廬山庵裏曉燈前。籠鳥檻猿俱未死，人間相見是何年？"
              }
              replyRequestCount: { GT: 0 }
            }
          ) {
            edges {
              node {
                id
              }
              highlight {
                text
                hyperlinks {
                  url
                  title
                  summary
                }
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot();
  });

  it('throws error when author filter is not set correctly', async () => {
    const { errors: notExistError } = await gql`
      {
        ListArticles(filter: { fromUserOfArticleId: "not-exist" }) {
          edges {
            node {
              id
            }
          }
          totalCount
        }
      }
    `();
    expect(notExistError).toMatchSnapshot();
  });

  it('supports after', async () => {
    expect(
      await gql`
        query ($cursor: String) {
          ListArticles(after: $cursor) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `({ cursor: await getCursor('listArticleTest2') })
    ).toMatchSnapshot();
  });

  it('supports before', async () => {
    expect(
      await gql`
        query ($cursor: String) {
          ListArticles(before: $cursor) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `({ cursor: await getCursor('listArticleTest2') })
    ).toMatchSnapshot();
  });

  it('should fail if before and after both exist', async () => {
    expect(
      await gql`
        query ($cursor: String) {
          ListArticles(before: $cursor, after: $cursor) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `({ cursor: await getCursor('listArticleTest2') })
    ).toMatchSnapshot();
  });

  it('correctly handles empty lists without errors', async () => {
    expect(
      await gql`
        {
          ListArticles(
            filter: { moreLikeThis: { like: "ThisShouldNotExist" } }
          ) {
            edges {
              node {
                id
              }
              highlight {
                text
                hyperlinks {
                  url
                  title
                  summary
                }
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot();
  });

  it('use filter categoryIds to list articles', async () => {
    expect(
      await gql`
        {
          ListArticles(
            orderBy: [{ _score: DESC }]
            filter: { categoryIds: ["category1", "category-author-1"] }
          ) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot();
  });

  it('filters via article reply feedback count', async () => {
    expect(
      await gql`
        {
          ListArticles(
            filter: { hasArticleReplyWithMorePositiveFeedback: true }
          ) {
            edges {
              node {
                id
                articleReplies(status: NORMAL) {
                  positiveFeedbackCount
                  negativeFeedbackCount
                }
              }
            }
          }
        }
      `()
    ).toMatchSnapshot('hasArticleReplyWithMorePositiveFeedback = true');

    expect(
      await gql`
        {
          ListArticles(
            filter: { hasArticleReplyWithMorePositiveFeedback: false }
          ) {
            edges {
              node {
                id
                articleReplies(status: NORMAL) {
                  positiveFeedbackCount
                  negativeFeedbackCount
                }
              }
            }
          }
        }
      `()
    ).toMatchSnapshot('hasArticleReplyWithMorePositiveFeedback = false');
  });

  it('filters via articleRepliesFrom', async () => {
    expect(
      await gql`
        {
          ListArticles(filter: { articleRepliesFrom: { userId: "user1" } }) {
            edges {
              node {
                id
                articleReplies(status: NORMAL) {
                  user {
                    id
                  }
                }
              }
            }
          }
        }
      `({}, { appId: 'WEBSITE' })
    ).toMatchSnapshot('has articleReply from user1');

    expect(
      await gql`
        {
          ListArticles(
            filter: { articleRepliesFrom: { userId: "user1", exists: false } }
          ) {
            edges {
              node {
                id
                articleReplies(status: NORMAL) {
                  user {
                    id
                  }
                }
              }
            }
          }
        }
      `({}, { appId: 'WEBSITE' })
    ).toMatchSnapshot('do not have articleReply from user1');
  });

  it('filters via transcribedBy', async () => {
    expect(
      await gql`
        {
          ListArticles(filter: { transcribedBy: { userId: "user1" } }) {
            edges {
              node {
                id
                contributors {
                  user {
                    id
                  }
                }
                transcribedAt
              }
            }
          }
        }
      `({}, { appId: 'WEBSITE' })
    ).toMatchSnapshot('transcribedBy user1');

    expect(
      await gql`
        {
          ListArticles(
            filter: { transcribedBy: { userId: "user1", exists: false } }
          ) {
            edges {
              node {
                id
                contributors {
                  user {
                    id
                  }
                }
                transcribedAt
              }
            }
          }
        }
      `({}, { appId: 'WEBSITE' })
    ).toMatchSnapshot('is not transcribedBy user1');
  });

  it('filters by reply types', async () => {
    expect(
      await gql`
        {
          ListArticles(filter: { replyTypes: [NOT_RUMOR, OPINIONATED] }) {
            edges {
              node {
                id
                articleReplies(status: NORMAL) {
                  replyType
                }
              }
            }
          }
        }
      `({}, { appId: 'WEBSITE' })
    ).toMatchSnapshot('replied with NOT_RUMOR and OPINIONATED');
  });

  it('returns activities stats', async () => {
    expect(
      await gql`
        {
          ListArticles {
            edges {
              node {
                id
                stats(dateRange: { GTE: "2020-01-03", LTE: "2020-01-05" }) {
                  date
                  webUser
                  webVisit
                  lineUser
                  lineVisit
                }
              }
            }
          }
        }
      `()
    ).toMatchSnapshot('articles with stats');
  });

  it('filters by article types', async () => {
    expect(
      await gql`
        {
          ListArticles(filter: { articleTypes: [IMAGE, AUDIO] }) {
            edges {
              node {
                id
                articleType
              }
            }
          }
        }
      `({}, { appId: 'WEBSITE' })
    ).toMatchSnapshot('IMAGE and AUDIO articles');
  });

  it('filters by mediaUrl with mediaManager hits and matching hashes', async () => {
    const MOCK_HITS = [
      // Deliberately swap similarity to see if Elasticsearch sorts by similairty
      {
        similarity: 0.5,
        entry: {
          id: fixtures['/articles/doc/listArticleTest6'].attachmentHash,
          type: 'image',
          url: 'http://foo/image2.jpeg',
        },
      },
      {
        similarity: 1,
        entry: {
          id: fixtures['/articles/doc/listArticleTest5'].attachmentHash,
          type: 'image',
          url: 'http://foo/image.jpeg',
        },
      },
    ];

    mediaManager.query.mockImplementationOnce(async () => ({
      queryInfo: {
        type: 'image',
        id: fixtures['/articles/doc/listArticleTest5'].attachmentHash,
      },
      hits: MOCK_HITS,
    }));

    // Expect matching articles with similar attachment hashes,
    // as well as including similar transcripts.
    //
    // It will match:
    // 1st - attachment hash 100% similarity
    // 2nd - attachment hash 50% similarity, but has transcript (adopted in full-text search, raising its score)
    // 3rd - full text search w/ transcript of the 2nd
    //
    expect(
      await gql`
        {
          ListArticles(
            orderBy: [{ _score: DESC }]
            filter: { mediaUrl: "http://foo.com/input_image.jpeg" }
          ) {
            edges {
              mediaSimilarity
              node {
                id
                articleType
                attachmentHash
              }
            }
          }
        }
      `({}, { user: { id: 'user-id', appId: 'WEBSITE' } })
    ).toMatchInlineSnapshot(`
      Object {
        "data": Object {
          "ListArticles": Object {
            "edges": Array [
              Object {
                "mediaSimilarity": 1,
                "node": Object {
                  "articleType": "IMAGE",
                  "attachmentHash": "ffff8000",
                  "id": "listArticleTest5",
                },
              },
              Object {
                "mediaSimilarity": 0.5,
                "node": Object {
                  "articleType": "IMAGE",
                  "attachmentHash": "ffff8001",
                  "id": "listArticleTest6",
                },
              },
              Object {
                "mediaSimilarity": 0,
                "node": Object {
                  "articleType": "TEXT",
                  "attachmentHash": "",
                  "id": "listArticleTest1",
                },
              },
            ],
          },
        },
      }
    `);

    // Transcript already fetched from articles, no transcript is generated
    //
    expect(createTranscript).toHaveBeenCalledTimes(0);
  });

  it('filters by mediaUrl when hits include articles without attachmentHash', async () => {
    await loadFixtures(noAttachmentHashFixtures);

    mediaManager.query.mockImplementationOnce(async () => ({
      queryInfo: {
        type: 'image',
        id: fixtures['/articles/doc/listArticleTest6'].attachmentHash,
      },
      hits: [
        {
          similarity: 1,
          entry: {
            id: fixtures['/articles/doc/listArticleTest6'].attachmentHash,
            type: 'image',
            url: 'http://foo/image2.jpeg',
          },
        },
      ],
    }));

    // listArticleNoAttachmentHash has no attachmentHash field at all,
    // but is matched by full-text search using the transcript of listArticleTest6.
    // The mediaSimilarity script must not throw on it.
    //
    let result;
    try {
      result = await gql`
        {
          ListArticles(
            orderBy: [{ _score: DESC }]
            filter: { mediaUrl: "http://foo.com/input_image.jpeg" }
          ) {
            edges {
              mediaSimilarity
              node {
                id
                attachmentHash
              }
            }
          }
        }
      `({}, { appId: 'WEBSITE' });
    } finally {
      await unloadFixtures(noAttachmentHashFixtures);
    }

    expect(result.errors).toBeUndefined();
    expect(result.data.ListArticles.edges).toEqual([
      // Media hit is boosted above the text-only hit
      {
        mediaSimilarity: 1,
        node: { id: 'listArticleTest6', attachmentHash: 'ffff8001' },
      },
      {
        mediaSimilarity: 0,
        node: { id: 'listArticleNoAttachmentHash', attachmentHash: null },
      },
      {
        mediaSimilarity: 0,
        node: { id: 'listArticleTest1', attachmentHash: '' },
      },
    ]);
  });

  it('lists all articles with cooccurrences', async () => {
    expect(
      await gql`
        {
          ListArticles(
            filter: { ids: ["listArticleTest1", "listArticleTest2"] }
          ) {
            totalCount
            edges {
              node {
                id
                cooccurrences {
                  id
                }
              }
            }
          }
        }
      `()
    ).toMatchSnapshot('articles with cooccurrences');
  });

  it('filters by mediaUrl with no media manager hits and no transcripts', async () => {
    // Assume no hits
    mediaManager.query.mockImplementationOnce(async () => ({
      queryInfo: {
        type: 'image',
        id: fixtures['/articles/doc/listArticleTest5'].attachmentHash,
      },
      hits: [],
    }));

    // The transcript is created, but the media has no detectable text.
    mockUploadedMedia();
    createTranscript.mockImplementationOnce(async () => ({
      id: 'transcript-id',
      status: 'SUCCESS',
      text: '',
    }));

    // Expect to return nothing
    expect(
      await gql`
        {
          ListArticles(
            orderBy: [{ _score: DESC }]
            filter: { mediaUrl: "http://foo.com/input_image.jpeg" }
          ) {
            edges {
              node {
                id
                articleType
                attachmentHash
              }
            }
          }
        }
      `({}, { user: { id: 'user-id', appId: 'WEBSITE' } })
    ).toMatchInlineSnapshot(`
      Object {
        "data": Object {
          "ListArticles": Object {
            "edges": Array [],
          },
        },
      }
    `);
  });

  it('filters by mediaUrl with no media manager hits but creates transcripts', async () => {
    // Assume no hits
    mediaManager.query.mockImplementationOnce(async () => ({
      queryInfo: {
        type: 'image',
        id: fixtures['/articles/doc/listArticleTest5'].attachmentHash,
      },
      hits: [],
    }));

    const mediaEntry = mockUploadedMedia();
    createTranscript.mockImplementationOnce(async () => ({
      id: 'transcript-id',
      status: 'SUCCESS',
      text: '憶昔封書與君夜，金鑾殿後欲明天。微之，微之！此夕此心，君知之乎！',
    }));

    // Expect to return according to created transcript
    expect(
      await gql`
        {
          ListArticles(
            orderBy: [{ _score: DESC }]
            filter: { mediaUrl: "http://foo.com/input_image.jpeg" }
          ) {
            edges {
              mediaSimilarity
              node {
                id
                articleType
                attachmentHash
              }
              highlight {
                text
              }
            }
          }
        }
      `({}, { user: { id: 'user-id', appId: 'WEBSITE' } })
    ).toMatchInlineSnapshot(`
      Object {
        "data": Object {
          "ListArticles": Object {
            "edges": Array [
              Object {
                "highlight": Object {
                  "text": "
            <HIGHLIGHT>憶昔封書與君夜</HIGHLIGHT>，<HIGHLIGHT>金鑾殿後欲明天</HIGHLIGHT>。今夜<HIGHLIGHT>封書</HIGHLIGHT>在何處？廬山庵裏曉燈前。籠鳥檻猿俱未死，人間相見是何年？

            <HIGHLIGHT>微之</HIGHLIGHT>，<HIGHLIGHT>微之</HIGHLIGHT>！<HIGHLIGHT>此夕此心</HIGHLIGHT>，<HIGHLIGHT>君知之乎</HIGHLIGHT>！
          ",
                },
                "mediaSimilarity": 0,
                "node": Object {
                  "articleType": "TEXT",
                  "attachmentHash": "",
                  "id": "listArticleTest1",
                },
              },
            ],
          },
        },
      }
    `);

    // The media is uploaded as a media entry, which the transcript reads from.
    expect(mediaManager.insert).toHaveBeenCalledTimes(1);
    expect(mediaManager.insert.mock.calls[0][0].url).toBe(
      'http://foo.com/input_image.jpeg'
    );
    expect(createTranscript).toHaveBeenCalledTimes(1);
    expect(createTranscript.mock.calls[0][1]).toBe(mediaEntry);
  });

  afterAll(() => unloadFixtures(fixtures));
});

describe('ListArticles kNN retriever', () => {
  // These tests bypass `gql` and call ListArticles.resolve directly to check
  // which embedding / transcript is made or read for the search — no ES
  // roundtrip. How kNN selects and ranks the results is tested against ES in
  // "ListArticles kNN ranking" below.
  const baseContext = {
    loaders: { urlLoader: { load: jest.fn().mockResolvedValue(null) } },
    ...loggedIn,
  };

  beforeAll(() => loadFixtures(knnRetrieverFixtures));
  beforeEach(() => {
    createEmbedding.mockReset();
    createMediaEmbedding.mockReset();
    createTranscript.mockReset();
    mediaManager.query.mockReset();
    mediaManager.insert.mockReset();
  });
  afterAll(() => unloadFixtures(knnRetrieverFixtures));

  /**
   * @returns {number[] | undefined} the query vector of the kNN applied to the
   *   search request, or undefined when kNN is not applied
   */
  const getKnnVector = (result) =>
    result.body.query.bool.should.find((c) => c?.bool?.should?.[0]?.nested)
      ?.bool.should[0].nested.query.knn.query_vector;

  it('skips kNN for a URL-only text query', async () => {
    const result = await ListArticles.resolve(
      {},
      {
        filter: {
          moreLikeThis: { like: 'https://youtu.be/QoJeDjBfVFE?si=0waZA' },
          embedding: emb(0.6),
        },
      },
      {
        ...baseContext,
        // The URL is cached, so that it is not fetched.
        loaders: {
          urlLoader: {
            load: jest.fn().mockResolvedValue({
              url: 'https://youtu.be/QoJeDjBfVFE?si=0waZA',
              canonical: 'https://youtu.be/QoJeDjBfVFE',
              title: 'A video',
              summary: 'About a video',
            }),
          },
        },
      }
    );

    expect(createEmbedding).not.toHaveBeenCalled();
    expect(getKnnVector(result)).toBeUndefined();
  });

  it('falls through to BM25 when createEmbedding throws', async () => {
    createEmbedding.mockRejectedValue(new Error('vertex offline'));

    const result = await ListArticles.resolve(
      {},
      {
        filter: {
          moreLikeThis: { like: 'covid' },
          embedding: emb(0.6),
        },
      },
      baseContext
    );

    expect(createEmbedding).toHaveBeenCalledTimes(1);
    expect(getKnnVector(result)).toBeUndefined();
  });

  it('only uses the query embedding made before when not logged in', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const search = (like) =>
      ListArticles.resolve(
        {},
        { filter: { moreLikeThis: { like }, embedding: emb(0.6) } },
        { ...baseContext, user: null, userId: undefined, appId: undefined }
      );

    try {
      expect(getKnnVector(await search('cached query'))).toEqual([
        0.6, 0.5, 0.4,
      ]);
      // Not made before: BM25 only, and not logged as a failure.
      expect(getKnnVector(await search('covid'))).toBeUndefined();
      expect(createEmbedding).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('uploads the media that media manager does not have, then adds kNN', async () => {
    const queryInfo = { id: 'media-hash-miss', type: 'image' };
    mediaManager.query.mockResolvedValueOnce({ queryInfo, hits: [] });
    const mediaEntry = mockUploadedMedia();
    createMediaEmbedding.mockResolvedValueOnce([{ vector: [0.1, 0.2] }]);

    const result = await ListArticles.resolve(
      {},
      {
        filter: { mediaUrl: 'https://example.com/y.jpg', embedding: emb(0.6) },
      },
      baseContext
    );

    expect(mediaManager.insert).toHaveBeenCalledTimes(1);
    expect(mediaManager.insert.mock.calls[0][0].url).toBe(
      'https://example.com/y.jpg'
    );
    // The transcript is made from the same media entry.
    expect(createTranscript).toHaveBeenCalledWith(
      queryInfo,
      mediaEntry,
      baseContext.user
    );

    // Embedding only gets the media entry; it knows nothing about the upload.
    expect(createMediaEmbedding).toHaveBeenCalledTimes(1);
    expect(createMediaEmbedding).toHaveBeenCalledWith(
      queryInfo,
      mediaEntry,
      baseContext.user
    );

    expect(getKnnVector(result)).toEqual([0.1, 0.2]);
  });

  it('uploads nothing when media manager already has the file', async () => {
    const queryInfo = { id: 'media-hash-stored', type: 'image' };
    const storedEntry = {
      ...queryInfo,
      variants: ['original'],
      getFile: jest.fn(),
    };
    mediaManager.query.mockResolvedValueOnce({
      queryInfo,
      hits: [{ similarity: 1, entry: storedEntry }],
    });
    createMediaEmbedding.mockResolvedValueOnce([{ vector: [0.7, 0.8] }]);

    const result = await ListArticles.resolve(
      {},
      {
        filter: { mediaUrl: 'https://example.com/y.jpg', embedding: emb(0.6) },
      },
      {
        ...baseContext,
        loaders: {
          ...baseContext.loaders,
          searchResultLoader: { loadMany: jest.fn().mockResolvedValue([[]]) },
        },
      }
    );

    expect(mediaManager.insert).not.toHaveBeenCalled();
    expect(createMediaEmbedding).toHaveBeenCalledWith(
      queryInfo,
      storedEntry,
      baseContext.user
    );
    expect(getKnnVector(result)).toEqual([0.7, 0.8]);
  });

  it('shares one media entry between transcript and embedding', async () => {
    const queryInfo = { id: 'media-hash-both', type: 'video' };
    mediaManager.query.mockResolvedValueOnce({ queryInfo, hits: [] });
    const mediaEntry = mockUploadedMedia();
    createTranscript.mockResolvedValueOnce({
      status: 'SUCCESS',
      text: 'spoken words',
    });
    createMediaEmbedding.mockResolvedValueOnce([{ vector: [0.3, 0.4] }]);

    const result = await ListArticles.resolve(
      {},
      {
        filter: {
          mediaUrl: 'https://example.com/z.mp4',
          embedding: emb(0.6),
        },
      },
      baseContext
    );

    expect(mediaManager.insert).toHaveBeenCalledTimes(1);
    expect(createTranscript).toHaveBeenCalledWith(
      queryInfo,
      mediaEntry,
      baseContext.user
    );
    expect(createMediaEmbedding).toHaveBeenCalledWith(
      queryInfo,
      mediaEntry,
      baseContext.user
    );
    expect(getKnnVector(result)).toEqual([0.3, 0.4]);
  });

  it('does not embed audio, and still searches its transcript', async () => {
    mediaManager.query.mockResolvedValueOnce({
      queryInfo: { id: 'media-hash-audio', type: 'audio' },
      hits: [],
    });
    mockUploadedMedia();
    createTranscript.mockResolvedValueOnce({
      status: 'SUCCESS',
      text: 'spoken words',
    });

    const result = await ListArticles.resolve(
      {},
      {
        filter: {
          mediaUrl: 'https://example.com/z.mp3',
          embedding: emb(0.6),
        },
      },
      baseContext
    );

    // Audio is not embedded (cofacts/rumors-api#418): no Vertex call, no kNN.
    expect(createMediaEmbedding).not.toHaveBeenCalled();
    expect(getKnnVector(result)).toBeUndefined();
    expect(
      result.body.query.bool.should.some((clause) => clause.more_like_this)
    ).toBe(true);
  });

  it('keeps the transcript when only the embedding fails', async () => {
    mediaManager.query.mockResolvedValueOnce({
      queryInfo: { id: 'media-hash-embed-fail', type: 'video' },
      hits: [],
    });
    mockUploadedMedia();
    createTranscript.mockResolvedValueOnce({
      status: 'SUCCESS',
      text: 'spoken words',
    });
    createMediaEmbedding.mockRejectedValueOnce(new Error('vertex offline'));

    const result = await ListArticles.resolve(
      {},
      {
        filter: {
          mediaUrl: 'https://example.com/z.mp4',
          embedding: emb(0.6),
        },
      },
      baseContext
    );

    // The transcript is still searched for, without kNN.
    expect(
      result.body.query.bool.should.some((clause) => clause.more_like_this)
    ).toBe(true);
    expect(getKnnVector(result)).toBeUndefined();
  });

  it('searches without creating anything when the media cannot be uploaded', async () => {
    mediaManager.query.mockResolvedValueOnce({
      queryInfo: { id: 'media-hash-upload-fail', type: 'video' },
      hits: [],
    });
    mediaManager.insert.mockRejectedValueOnce(new Error('upload failed'));

    const result = await ListArticles.resolve(
      {},
      {
        filter: {
          mediaUrl: 'https://example.com/z.mp4',
          embedding: emb(0.6),
        },
      },
      baseContext
    );

    expect(createTranscript).not.toHaveBeenCalled();
    expect(createMediaEmbedding).not.toHaveBeenCalled();
    expect(getKnnVector(result)).toBeUndefined();
  });

  it('reads the embedding made before when the media cannot be uploaded', async () => {
    mediaManager.query.mockResolvedValueOnce({
      queryInfo: { id: 'media-hash-reuse', type: 'image' },
      hits: [],
    });
    mediaManager.insert.mockRejectedValueOnce(new Error('upload failed'));

    const result = await ListArticles.resolve(
      {},
      {
        filter: { mediaUrl: 'https://example.com/x.jpg', embedding: emb(0.75) },
      },
      baseContext
    );

    expect(createMediaEmbedding).not.toHaveBeenCalled();
    expect(getKnnVector(result)).toEqual([0.9, 0.8, 0.7]);
  });

  it('uses the media embedding even when a text query is given along with it', async () => {
    const queryInfo = { id: 'media-hash-media-first', type: 'image' };
    mediaManager.query.mockResolvedValueOnce({ queryInfo, hits: [] });
    const mediaEntry = mockUploadedMedia();
    createMediaEmbedding.mockResolvedValueOnce([{ vector: [0.5, 0.6] }]);

    const result = await ListArticles.resolve(
      {},
      {
        filter: {
          moreLikeThis: { like: 'covid' },
          mediaUrl: 'https://example.com/y.jpg',
          embedding: emb(0.6),
        },
      },
      baseContext
    );

    expect(createMediaEmbedding).toHaveBeenCalledWith(
      queryInfo,
      mediaEntry,
      baseContext.user
    );
    // The text is not vectorized; it only ranks by BM25.
    expect(createEmbedding).not.toHaveBeenCalled();
    expect(getKnnVector(result)).toEqual([0.5, 0.6]);
  });

  it('does not fall back to the text embedding when the media has none', async () => {
    // The media is the kNN query; the text given along with it is searched by
    // BM25 only.
    mediaManager.query.mockResolvedValueOnce({
      queryInfo: { id: 'media-hash-text-fallback', type: 'image' },
      hits: [],
    });
    mockUploadedMedia();
    createMediaEmbedding.mockRejectedValueOnce(new Error('vertex offline'));

    const result = await ListArticles.resolve(
      {},
      {
        filter: {
          moreLikeThis: { like: 'covid' },
          mediaUrl: 'https://example.com/y.jpg',
          embedding: emb(0.6),
        },
      },
      baseContext
    );

    expect(createEmbedding).not.toHaveBeenCalled();
    expect(getKnnVector(result)).toBeUndefined();
  });
});

describe('ListArticles kNN search with highlight', () => {
  // Unlike the kNN retriever tests above, these go through `gql` and hit ES, so
  // that the highlight on the kNN search request is exercised too.

  beforeAll(() => loadFixtures(knnHighlightFixtures));
  beforeEach(() => {
    createEmbedding.mockReset();
    createEmbedding.mockResolvedValue([{ vector: queryVector }]);
  });
  afterAll(() => unloadFixtures(knnHighlightFixtures));

  const query = gql`
    query ($embedding: ArticleEmbeddingFilter) {
      ListArticles(
        filter: {
          moreLikeThis: { like: "kiwifruit smoothie recipe" }
          embedding: $embedding
        }
        orderBy: [{ _score: DESC }]
      ) {
        edges {
          node {
            id
          }
          highlight {
            text
            hyperlinks {
              url
              title
            }
          }
        }
      }
    }
  `;

  it('returns the BM25 highlights when kNN is applied', async () => {
    const { data, errors } = await query({ embedding: emb(0.8) }, loggedIn);
    expect(errors).toBeUndefined();
    expect(createEmbedding).toHaveBeenCalledTimes(1);

    // BM25 matches first, then the kNN-only match
    const { edges } = data.ListArticles;
    const ids = edges.map(({ node }) => node.id);
    expect(ids.slice(0, 2).sort()).toEqual([
      'knnHighlightBoth',
      'knnHighlightFar',
    ]);
    expect(ids.slice(2)).toEqual(['knnHighlightSemantic']);

    // Highlights are the same as the ones without kNN
    const {
      data: {
        ListArticles: { edges: bm25Edges },
      },
    } = await query();
    const getHighlight = (edges, id) =>
      edges.find(({ node }) => node.id === id).highlight;
    const bm25Highlight = getHighlight(bm25Edges, 'knnHighlightBoth');
    expect(bm25Highlight.text).toMatch('<HIGHLIGHT>kiwifruit</HIGHLIGHT>');
    expect(bm25Highlight.hyperlinks[0].title).toMatch(
      '<HIGHLIGHT>kiwifruit</HIGHLIGHT>'
    );
    expect(getHighlight(edges, 'knnHighlightBoth')).toEqual(bm25Highlight);
    expect(getHighlight(edges, 'knnHighlightFar')).toEqual(
      getHighlight(bm25Edges, 'knnHighlightFar')
    );

    // No BM25 match, no highlight
    expect(getHighlight(edges, 'knnHighlightSemantic')).toMatchObject({
      text: null,
    });
  });
});

describe('ListArticles kNN pagination', () => {
  // Goes through `gql` and hits ES, to check that the kNN candidates are not
  // capped at the page size (`first`): totalCount and the next page must see
  // all kNN matches.

  beforeAll(() => loadFixtures(knnPageFixtures));
  beforeEach(() => {
    createEmbedding.mockReset();
    createEmbedding.mockResolvedValue([{ vector: queryVector }]);
  });
  afterAll(() => unloadFixtures(knnPageFixtures));

  const query = gql`
    query ($after: String) {
      ListArticles(
        filter: {
          moreLikeThis: { like: "fruit drink" }
          embedding: {
            textDocSimilarity: 0.8
            imageDocSimilarity: 0.8
            videoDocSimilarity: 0.8
          }
        }
        orderBy: [{ createdAt: DESC }]
        first: 2
        after: $after
      ) {
        totalCount
        edges {
          node {
            id
          }
          cursor
        }
      }
    }
  `;

  it('paginates through and counts all kNN matches', async () => {
    const page1 = await query({}, loggedIn);
    expect(page1.errors).toBeUndefined();
    expect(page1.data.ListArticles.totalCount).toBe(3);
    const page1Edges = page1.data.ListArticles.edges;
    expect(page1Edges.map(({ node }) => node.id)).toEqual([
      'knnPage1',
      'knnPage2',
    ]);

    const page2 = await query(
      { after: page1Edges[page1Edges.length - 1].cursor },
      loggedIn
    );
    expect(page2.errors).toBeUndefined();
    expect(page2.data.ListArticles.totalCount).toBe(3);
    expect(page2.data.ListArticles.edges.map(({ node }) => node.id)).toEqual([
      'knnPage3',
    ]);
  });
});

describe('ListArticles kNN ranking', () => {
  // Goes through `gql` and hits ES with hand-crafted vectors, to check that a
  // doc is returned when either BM25 or kNN (by the similarity threshold)
  // finds it, and that BM25 decides the order: the kNN score is at most 1.

  beforeEach(() => {
    createEmbedding.mockReset();
    createMediaEmbedding.mockReset();
    createTranscript.mockReset();
    mediaManager.query.mockReset();
    mediaManager.insert.mockReset();
  });

  describe('text search', () => {
    beforeAll(() => loadFixtures(knnRankingFixtures));
    beforeEach(() => {
      createEmbedding.mockResolvedValue([{ vector: queryVector }]);
    });
    afterAll(() => unloadFixtures(knnRankingFixtures));

    const query = gql`
      query ($embedding: ArticleEmbeddingFilter) {
        ListArticles(
          filter: {
            moreLikeThis: { like: "durian mooncake festival" }
            embedding: $embedding
          }
          orderBy: [{ _score: DESC }]
        ) {
          edges {
            score
            node {
              id
            }
          }
        }
      }
    `;

    it('sorts by relevance when orderBy is not given', async () => {
      const { data: sorted } = await query({ embedding: emb(0.8) }, loggedIn);
      const { data, errors } = await gql`
        query ($embedding: ArticleEmbeddingFilter) {
          ListArticles(
            filter: {
              moreLikeThis: { like: "durian mooncake festival" }
              embedding: $embedding
            }
          ) {
            edges {
              score
              node {
                id
              }
            }
          }
        }
      `({ embedding: emb(0.8) }, loggedIn);
      expect(errors).toBeUndefined();
      expect(data).toEqual(sorted);
    });

    it('returns what either BM25 or kNN finds, ranked by BM25', async () => {
      const { data, errors } = await query({ embedding: emb(0.8) }, loggedIn);
      expect(errors).toBeUndefined();

      // Similarity: NoKeyword 0.99 > WeakKeyword 0.95 > StrongKeyword 0.85,
      // but the order follows the keywords. BelowThreshold (0.75) is found by
      // BM25 only. Far (0.1) and NoKeywordBelowThreshold (0.75) match neither.
      const { edges } = data.ListArticles;
      const ids = edges.map(({ node }) => node.id);
      expect(ids.slice(0, 3)).toEqual(
        expect.arrayContaining([
          'knnRankStrongKeyword',
          'knnRankWeakKeyword',
          'knnRankBelowThreshold',
        ])
      );
      expect(ids.indexOf('knnRankStrongKeyword')).toBeLessThan(
        ids.indexOf('knnRankWeakKeyword')
      );
      expect(ids.slice(3)).toEqual(['knnRankNoKeyword']);

      // kNN-only match: kNN score only, which is at most 1
      expect(edges[3].score).toBeGreaterThan(0);
      expect(edges[3].score).toBeLessThanOrEqual(1);

      expect(createEmbedding).toHaveBeenCalledTimes(1);
      const [queryInfo, parts, , options] = createEmbedding.mock.calls[0];
      expect(queryInfo).toEqual({
        id: expect.stringMatching(/^query-text:/),
        type: 'text',
      });
      expect(parts).toEqual([{ text: 'durian mooncake festival' }]);
      expect(options).toEqual({ role: 'query' });
    });

    it('finds keyword matches only when kNN is not applied', async () => {
      const { data, errors } = await query();
      expect(errors).toBeUndefined();
      expect(createEmbedding).not.toHaveBeenCalled();

      const ids = data.ListArticles.edges.map(({ node }) => node.id);
      expect(ids).toEqual(
        expect.arrayContaining([
          'knnRankStrongKeyword',
          'knnRankWeakKeyword',
          'knnRankBelowThreshold',
        ])
      );
      expect(ids).not.toContain('knnRankNoKeyword');
      expect(ids).not.toContain('knnRankFar');
      expect(ids).not.toContain('knnRankNoKeywordBelowThreshold');
    });
  });

  describe('media search', () => {
    beforeAll(() => loadFixtures(knnMediaRankingFixtures));
    afterAll(() => unloadFixtures(knnMediaRankingFixtures));

    it('ranks the transcript match before the kNN-only match, using the transcript and embedding made before', async () => {
      // No similar media, so the order comes from the transcript only.
      mediaManager.query.mockResolvedValueOnce({
        queryInfo: { id: 'knn-media-rank-hash', type: 'image' },
        hits: [],
      });

      // Not logged in: nothing is uploaded nor generated, and what is made
      // before is read from airesponses.
      const { data, errors } = await gql`
        {
          ListArticles(
            filter: {
              mediaUrl: "https://example.com/knn-media-rank.jpg"
              embedding: {
                textDocSimilarity: 0.8
                imageDocSimilarity: 0.8
                videoDocSimilarity: 0.8
              }
            }
            orderBy: [{ _score: DESC }]
          ) {
            edges {
              score
              node {
                id
              }
            }
          }
        }
      `();
      expect(errors).toBeUndefined();

      const { edges } = data.ListArticles;
      expect(edges.map(({ node }) => node.id)).toEqual([
        'knnMediaRankTranscript',
        'knnMediaRankNoTranscript',
      ]);
      // kNN-only match: kNN score only, which is at most 1
      expect(edges[0].score).toBeGreaterThan(edges[1].score);
      expect(edges[1].score).toBeGreaterThan(0);
      expect(edges[1].score).toBeLessThanOrEqual(1);

      // The media is still looked up, but nothing is uploaded nor generated.
      expect(mediaManager.query).toHaveBeenCalledTimes(1);
      expect(mediaManager.insert).not.toHaveBeenCalled();
      expect(createTranscript).not.toHaveBeenCalled();
      expect(createMediaEmbedding).not.toHaveBeenCalled();
      expect(createEmbedding).not.toHaveBeenCalled();
    });
  });
});

describe('ListArticles kNN per doc type', () => {
  beforeAll(() => loadFixtures(knnMediaTypeFixtures));
  beforeEach(() => {
    createEmbedding.mockReset();
    createEmbedding.mockResolvedValue([{ vector: queryVector }]);
  });
  afterAll(() => unloadFixtures(knnMediaTypeFixtures));

  const query = gql`
    query ($filter: ListArticleFilter) {
      ListArticles(filter: $filter, first: 200) {
        edges {
          node {
            id
          }
        }
      }
    }
  `;
  const ids = ({ data }) => data.ListArticles.edges.map(({ node }) => node.id);

  it('finds the nearest of each doc type with the default thresholds', async () => {
    // More than 100 text docs (0.9) are closer than the video (0.75) and the
    // image (0.76); they still come up, since each doc type has its own kNN.
    const result = await query(
      { filter: { moreLikeThis: { like: 'zzz' }, embedding: {} } },
      loggedIn
    );
    expect(result.errors).toBeUndefined();
    expect(ids(result)).toEqual(
      expect.arrayContaining(['knnMediaTypeVideo', 'knnMediaTypeImage'])
    );
    // Below the default 0.75 for text -> VIDEO.
    expect(ids(result)).not.toContain('knnMediaTypeFarVideo');
    // Up to 100 per doc type.
    expect(
      ids(result).filter((id) => /^knnMediaType(Normal)?Text/.test(id))
    ).toHaveLength(100);
    // One query vector for every doc type.
    expect(createEmbedding).toHaveBeenCalledTimes(1);
  });

  it('takes the threshold given for a doc type, and skips a doc type given null', async () => {
    const result = await query(
      {
        filter: {
          moreLikeThis: { like: 'zzz' },
          embedding: { videoDocSimilarity: 0.55, imageDocSimilarity: null },
        },
      },
      loggedIn
    );
    expect(result.errors).toBeUndefined();
    expect(ids(result)).toEqual(
      expect.arrayContaining(['knnMediaTypeVideo', 'knnMediaTypeFarVideo'])
    );
    expect(ids(result)).not.toContain('knnMediaTypeImage');
  });

  it('only searches the doc types in articleTypes, and makes no query vector when there is none', async () => {
    const result = await query(
      {
        filter: {
          moreLikeThis: { like: 'zzz' },
          embedding: {},
          articleTypes: ['VIDEO'],
        },
      },
      loggedIn
    );
    expect(result.errors).toBeUndefined();
    expect(ids(result)).toEqual(['knnMediaTypeVideo']);

    createEmbedding.mockClear();
    const audioOnly = await query(
      {
        filter: {
          moreLikeThis: { like: 'zzz' },
          embedding: {},
          articleTypes: ['AUDIO'],
        },
      },
      loggedIn
    );
    expect(audioOnly.errors).toBeUndefined();
    expect(createEmbedding).not.toHaveBeenCalled();
  });

  it('takes k nearest of each doc type, and rejects k out of range', async () => {
    const result = await query(
      {
        filter: {
          moreLikeThis: { like: 'zzz' },
          embedding: { k: 3 },
          articleTypes: ['TEXT'],
        },
      },
      loggedIn
    );
    expect(result.errors).toBeUndefined();
    expect(ids(result)).toHaveLength(3);

    const tooMany = await query(
      { filter: { moreLikeThis: { like: 'zzz' }, embedding: { k: 251 } } },
      loggedIn
    );
    expect(tooMany.errors?.[0].message).toMatch('embedding.k');
  });

  it('does not let blocked docs take up the k nearest', async () => {
    // 105 blocked text docs are closer than the normal one; the default
    // status filter is applied before kNN takes the nearest.
    const result = await query(
      {
        filter: {
          moreLikeThis: { like: 'zzz' },
          embedding: {},
          articleTypes: ['TEXT'],
          statuses: ['NORMAL'],
        },
      },
      loggedIn
    );
    expect(result.errors).toBeUndefined();
    expect(ids(result)).toContain('knnMediaTypeNormalText');
  });
});
