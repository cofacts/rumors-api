import { loadFixtures, unloadFixtures } from 'util/fixtures';
import gql from 'util/GraphQL';
import { createEmbedding, getCachedEmbedding } from 'util/embedding';
import fixtures, {
  knnHighlightFixtures,
  knnPageFixtures,
  knnUnionFixtures,
} from '../__fixtures__/ListReplies';
import { queryVector } from 'util/vectors';
import ListReplies from '../ListReplies';

jest.mock('util/embedding', () => ({
  createEmbedding: jest.fn(),
  getCachedEmbedding: jest.fn(),
  getQueryEmbeddingCacheId: (text) => `query-text:${text}`,
  getReplyEmbeddingCacheId: (text, ref) => `reply:${text}:${ref || ''}`,
}));

/** Context of a logged-in user; query embeddings are only created for one */
const loggedIn = { user: { id: 'u', appId: 'a' }, userId: 'u', appId: 'a' };

/** kNN thresholds for every doc type, as the embedding filter */
const emb = (similarity) => ({
  textDocSimilarity: similarity,
});

describe('ListReplies', () => {
  beforeAll(() => loadFixtures(fixtures));

  const getCursor = async (id) => {
    const {
      data: {
        ListReplies: { edges },
      },
    } = await gql`
      {
        ListReplies {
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

  it('lists all replies', async () => {
    expect(
      await gql`
        {
          ListReplies {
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
          ListReplies(orderBy: [{ createdAt: DESC }]) {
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

  it('sorts by relevance when moreLikeThis is given without orderBy', async () => {
    const query = (orderBy) =>
      gql`
        query ($orderBy: [ListReplyOrderBy]) {
          ListReplies(
            filter: { moreLikeThis: { like: "foo", minimumShouldMatch: "5%" } }
            orderBy: $orderBy
          ) {
            edges {
              score
              node {
                id
              }
            }
          }
        }
      `({ orderBy });

    const { data, errors } = await query(undefined);
    expect(errors).toBeUndefined();
    expect(data.ListReplies.edges.length).toBeGreaterThan(1);
    expect(data).toEqual((await query([{ _score: 'DESC' }])).data);
  });

  it('filters', async () => {
    expect(
      await gql`
        {
          ListReplies(
            filter: { moreLikeThis: { like: "foo", minimumShouldMatch: "5%" } }
            # The two hits match in different fields and score close; their
            # _score order depends on the index stats, so pin the order.
            orderBy: [{ createdAt: DESC }]
          ) {
            edges {
              node {
                id
                text
              }
              highlight {
                text
                reference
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
    ).toMatchSnapshot('moreLikeThis = foo');

    expect(
      await gql`
        {
          ListReplies(filter: { selfOnly: true }) {
            edges {
              node {
                id
                user {
                  id
                }
              }
            }
            totalCount
          }
        }
      `(
        {},
        {
          userId: 'foo',
          appId: 'test',
        }
      )
    ).toMatchSnapshot('selfOnly (userId = foo)');

    // Deprecated
    expect(
      await gql`
        {
          ListReplies(filter: { type: RUMOR }) {
            edges {
              node {
                id
                type
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('type = RUMOR');

    expect(
      await gql`
        {
          ListReplies(filter: { types: [RUMOR, NOT_RUMOR] }) {
            edges {
              node {
                id
                type
              }
            }
            totalCount
          }
        }
      `()
    ).toMatchSnapshot('types = RUMOR, NOT_RUMOR');

    expect(
      await gql`
        {
          ListReplies(filter: { userId: "foo" }) {
            edges {
              node {
                id
                user {
                  id
                }
              }
            }
            totalCount
          }
        }
      `(
        {},
        {
          userId: 'foo',
          appId: 'test',
        }
      )
    ).toMatchSnapshot('userId = foo');

    expect(
      await gql`
        {
          ListReplies(filter: { userIds: ["foo"] }) {
            edges {
              node {
                id
                user {
                  id
                }
              }
            }
            totalCount
          }
        }
      `(
        {},
        {
          userId: 'foo',
          appId: 'test',
        }
      )
    ).toMatchSnapshot('userIds = [foo]');
  });

  it('filters by moreLikeThis and given text, find replies containing hyperlinks with the said text', async () => {
    expect(
      await gql`
        {
          ListReplies(
            filter: { moreLikeThis: { like: "「長鋏歸來乎！食無魚。」" } }
          ) {
            edges {
              node {
                id
              }
              highlight {
                text
                reference
                hyperlinks {
                  url
                  title
                  summary
                }
              }
            }
          }
        }
      `()
    ).toMatchSnapshot();
  });

  it("filters by moreLikeThis and given text, find replies with the said URL's content", async () => {
    expect(
      await gql`
        {
          ListReplies(
            filter: {
              moreLikeThis: {
                like: "請看 http://foo.com"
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
                reference
                hyperlinks {
                  url
                  title
                  summary
                }
              }
            }
          }
        }
      `()
    ).toMatchSnapshot();
  });

  it('filters by time range', async () => {
    expect(
      await gql`
        {
          ListReplies(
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
    ).toMatchSnapshot('createdAt > 2020/2/6');
    expect(
      await gql`
        {
          ListReplies(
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
    ).toMatchSnapshot('createdAt <= 2020/2/6');
    expect(
      await gql`
        {
          ListReplies(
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
    ).toMatchSnapshot('2020/2/4 <= createdAt <= 2020/2/6');
  });

  it('filters by mixed query', async () => {
    // Mixes 'should' and 'filter' query. At least 1 'should' must match.
    // Therefore, this query should only match 2 results instead of all that satisfies type = NOT_ARTICLE

    expect(
      await gql`
        {
          ListReplies(
            filter: { type: NOT_ARTICLE, moreLikeThis: { like: "foo" } }
            orderBy: [{ createdAt: DESC }]
          ) {
            edges {
              node {
                id
              }
              highlight {
                text
                reference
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

  it('supports after', async () => {
    expect(
      await gql`
        query ($cursor: String) {
          ListReplies(after: $cursor) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `({ cursor: await getCursor('moreLikeThis2') })
    ).toMatchSnapshot();
  });

  it('supports before', async () => {
    expect(
      await gql`
        query ($cursor: String) {
          ListReplies(before: $cursor) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `({ cursor: await getCursor('moreLikeThis1') })
    ).toMatchSnapshot();
  });

  it('handles selfOnly filter properly if not logged in', async () => {
    expect(
      await gql`
        {
          ListReplies(filter: { selfOnly: true }) {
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

  afterAll(() => unloadFixtures(fixtures));
});

describe('ListReplies kNN search with highlight', () => {
  // Unlike the kNN retriever tests above, these go through `gql` and hit ES, so
  // that the highlight on the kNN search request is exercised too.

  beforeAll(() => loadFixtures(knnHighlightFixtures));
  beforeEach(() => {
    createEmbedding.mockReset();
    createEmbedding.mockResolvedValue([{ vector: queryVector }]);
  });
  afterAll(() => unloadFixtures(knnHighlightFixtures));

  const query = gql`
    query ($embedding: ReplyEmbeddingFilter) {
      ListReplies(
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
            reference
          }
        }
      }
    }
  `;

  it('uses the default threshold with {}, and skips kNN with null', async () => {
    // knnHighlightSemantic is found by kNN only.
    const { data, errors } = await query({ embedding: {} }, loggedIn);
    expect(errors).toBeUndefined();
    expect(data.ListReplies.edges.map(({ node }) => node.id)).toContain(
      'knnHighlightSemantic'
    );

    createEmbedding.mockClear();
    const skipped = await query(
      { embedding: { textDocSimilarity: null } },
      loggedIn
    );
    expect(skipped.errors).toBeUndefined();
    expect(
      skipped.data.ListReplies.edges.map(({ node }) => node.id)
    ).not.toContain('knnHighlightSemantic');
    expect(createEmbedding).not.toHaveBeenCalled();
  });

  it('returns the BM25 highlights when kNN is applied', async () => {
    const { data, errors } = await query({ embedding: emb(0.8) }, loggedIn);
    expect(errors).toBeUndefined();
    expect(createEmbedding).toHaveBeenCalledTimes(1);

    // BM25 matches first, then the kNN-only match
    const { edges } = data.ListReplies;
    const ids = edges.map(({ node }) => node.id);
    expect(ids.slice(0, 2).sort()).toEqual([
      'knnHighlightBoth',
      'knnHighlightFar',
    ]);
    expect(ids.slice(2)).toEqual(['knnHighlightSemantic']);

    // Highlights are the same as the ones without kNN
    const {
      data: {
        ListReplies: { edges: bm25Edges },
      },
    } = await query();
    const getHighlight = (edges, id) =>
      edges.find(({ node }) => node.id === id).highlight;
    const bm25Highlight = getHighlight(bm25Edges, 'knnHighlightBoth');
    expect(bm25Highlight.text).toMatch('<HIGHLIGHT>kiwifruit</HIGHLIGHT>');
    expect(bm25Highlight.reference).toMatch('<HIGHLIGHT>kiwifruit</HIGHLIGHT>');
    expect(getHighlight(edges, 'knnHighlightBoth')).toEqual(bm25Highlight);
    expect(getHighlight(edges, 'knnHighlightFar')).toEqual(
      getHighlight(bm25Edges, 'knnHighlightFar')
    );

    // No BM25 match, no highlight
    expect(getHighlight(edges, 'knnHighlightSemantic')).toMatchObject({
      text: null,
      reference: null,
    });
  });
});

describe('ListReplies kNN pagination', () => {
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
      ListReplies(
        filter: {
          moreLikeThis: { like: "fruit drink" }
          embedding: { textDocSimilarity: 0.8 }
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
    expect(page1.data.ListReplies.totalCount).toBe(3);
    const page1Edges = page1.data.ListReplies.edges;
    expect(page1Edges.map(({ node }) => node.id)).toEqual([
      'knnPage1',
      'knnPage2',
    ]);

    const page2 = await query(
      { after: page1Edges[page1Edges.length - 1].cursor },
      loggedIn
    );
    expect(page2.errors).toBeUndefined();
    expect(page2.data.ListReplies.totalCount).toBe(3);
    expect(page2.data.ListReplies.edges.map(({ node }) => node.id)).toEqual([
      'knnPage3',
    ]);
  });
});

describe('ListReplies kNN with BM25', () => {
  // Goes through `gql` and hits ES with hand-crafted vectors.

  beforeAll(() => loadFixtures(knnUnionFixtures));
  beforeEach(() => {
    createEmbedding.mockReset();
    createEmbedding.mockResolvedValue([{ vector: queryVector }]);
  });
  afterAll(() => unloadFixtures(knnUnionFixtures));

  const query = gql`
    query ($embedding: ReplyEmbeddingFilter) {
      ListReplies(
        filter: {
          moreLikeThis: { like: "earthquake drill schedule" }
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

  // kNN only adds to what BM25 finds, so a reply that matches the keywords is
  // still returned when it has no embedding (e.g. not backfilled yet).
  it('returns what either BM25 or kNN finds, BM25 matches first', async () => {
    const { data, errors } = await query({ embedding: emb(0.8) }, loggedIn);
    expect(errors).toBeUndefined();
    const { edges } = data.ListReplies;
    expect(edges.map(({ node }) => node.id)).toEqual([
      'knnUnionNoEmbedding',
      'knnUnionSemantic',
    ]);
    // kNN-only match: kNN score only, which is at most 1
    expect(edges[1].score).toBeGreaterThan(0);
    expect(edges[1].score).toBeLessThanOrEqual(1);

    expect(createEmbedding).toHaveBeenCalledTimes(1);
    const [queryInfo, parts, , options] = createEmbedding.mock.calls[0];
    expect(queryInfo).toEqual({
      id: expect.stringMatching(/^query-text:/),
      type: 'text',
    });
    expect(parts).toEqual([{ text: 'earthquake drill schedule' }]);
    expect(options).toEqual({ role: 'query' });

    // Without kNN, the keyword match is found.
    createEmbedding.mockClear();
    const { data: bm25Data, errors: bm25Errors } = await query();
    expect(bm25Errors).toBeUndefined();
    expect(createEmbedding).not.toHaveBeenCalled();
    expect(bm25Data.ListReplies.edges.map(({ node }) => node.id)).toEqual([
      'knnUnionNoEmbedding',
    ]);
  });
});

describe('ListReplies kNN when not logged in', () => {
  const search = () =>
    ListReplies.resolve(
      {},
      { filter: { moreLikeThis: { like: 'covid' }, embedding: {} } },
      { loaders: { urlLoader: { load: jest.fn().mockResolvedValue(null) } } }
    );

  it('only uses the query embedding made before', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    createEmbedding.mockReset();

    try {
      getCachedEmbedding.mockResolvedValueOnce([{ vector: queryVector }]);
      expect((await search()).highlightQuery).toBeDefined();
      expect(getCachedEmbedding).toHaveBeenCalledWith(
        { id: 'query-text:covid', type: 'text' },
        { role: 'query' }
      );

      // Not made before: BM25 only, and not logged as a failure.
      getCachedEmbedding.mockResolvedValueOnce(null);
      expect((await search()).highlightQuery).toBeUndefined();
      expect(createEmbedding).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('ListReplies kNN with a URL-only query', () => {
  const like = 'https://youtu.be/QoJeDjBfVFE?si=0waZA';
  const context = {
    ...loggedIn,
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
  };

  beforeEach(() => {
    createEmbedding.mockReset();
    createEmbedding.mockResolvedValue([{ vector: queryVector }]);
  });

  it('skips kNN', async () => {
    const result = await ListReplies.resolve(
      {},
      { filter: { moreLikeThis: { like }, embedding: {} } },
      context
    );
    expect(createEmbedding).not.toHaveBeenCalled();
    expect(result.highlightQuery).toBeUndefined();
  });

  it('still rejects an invalid k', async () => {
    await expect(
      ListReplies.resolve(
        {},
        { filter: { moreLikeThis: { like }, embedding: { k: 999 } } },
        context
      )
    ).rejects.toThrow('embedding.k');
  });
});
