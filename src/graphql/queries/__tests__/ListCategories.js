import gql from 'util/GraphQL';
import { loadFixtures, unloadFixtures } from 'util/fixtures';
import fixtures from '../__fixtures__/ListCategories';

describe('ListCategories', () => {
  beforeAll(() => loadFixtures(fixtures));

  // Sort by the (unique) createdAt when paginating. Without orderBy, cursors only hold
  // `_shard_doc`, which may change between two requests when Elasticsearch merges
  // segments in the background.
  const getCursor = async (id) => {
    const {
      data: {
        ListCategories: { edges },
      },
    } = await gql`
      {
        ListCategories(orderBy: [{ createdAt: DESC }]) {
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
          ListCategories(after: $cursor, orderBy: [{ createdAt: DESC }]) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `({ cursor: await getCursor('c1') })
    ).toMatchSnapshot();
  });

  it('supports before', async () => {
    expect(
      await gql`
        query ($cursor: String) {
          ListCategories(before: $cursor, orderBy: [{ createdAt: DESC }]) {
            edges {
              node {
                id
              }
            }
            totalCount
          }
        }
      `({ cursor: await getCursor('c1') })
    ).toMatchSnapshot();
  });

  afterAll(() => unloadFixtures(fixtures));
});
