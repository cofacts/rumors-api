import gql from 'util/GraphQL';
import client from 'util/client';
import { loadFixtures, unloadFixtures } from 'util/fixtures';
import fixtures from '../__fixtures__/ListCategories';

describe('ListCategories', () => {
  beforeAll(async () => {
    await loadFixtures(fixtures);

    // Without orderBy, cursors hold `_shard_doc`, the position of the doc in the index.
    // It changes when Elasticsearch merges segments in the background, e.g. to drop
    // docs deleted by previous test suites. Merge now so that it does not happen
    // between getting a cursor and using it.
    await client.indices.forcemerge({
      index: 'categories',
      max_num_segments: 1,
    });
  });

  const getCursor = async (id) => {
    const {
      data: {
        ListCategories: { edges },
      },
    } = await gql`
      {
        ListCategories {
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

  it('lists all Categories', async () => {
    expect(
      await gql`
        {
          ListCategories {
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
          ListCategories(orderBy: [{ createdAt: DESC }]) {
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

  it('supports after', async () => {
    expect(
      await gql`
        query ($cursor: String) {
          ListCategories(after: $cursor) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `({ cursor: await getCursor('c2') })
    ).toMatchSnapshot();
  });

  it('supports before', async () => {
    expect(
      await gql`
        query ($cursor: String) {
          ListCategories(before: $cursor) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `({ cursor: await getCursor('c2') })
    ).toMatchSnapshot();
  });

  afterAll(() => unloadFixtures(fixtures));
});
