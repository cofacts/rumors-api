import { ImageAnnotatorClient } from '@google-cloud/vision';
import sharp from 'sharp';
import {
  GraphQLInputObjectType,
  GraphQLObjectType,
  GraphQLString,
  GraphQLInt,
  GraphQLList,
  GraphQLEnumType,
  GraphQLFloat,
  GraphQLNonNull,
  GraphQLID,
  GraphQLBoolean,
} from 'graphql';
import { MediaType, variants } from '@cofacts/media-manager';
import mediaManager, {
  IMAGE_PREVIEW,
  IMAGE_THUMBNAIL,
} from 'util/mediaManager';
import { startVideoVariantJob } from 'util/videoVariants';

import Connection from './interfaces/Connection';
import Edge from './interfaces/Edge';
import PageInfo from './interfaces/PageInfo';
import Highlights from './models/Highlights';
import client from 'util/client';
import { assertUser } from 'util/user';
import delayForMs from 'util/delayForMs';
import { createGenAI } from 'util/genai';
import langfuse from 'util/langfuse';

// https://www.graph.cool/docs/tutorials/designing-powerful-apis-with-graphql-query-parameters-aing7uech3
//
// Filtering args definition & parsing
//

/**
 * @param {string} typeName
 * @param {GraphQLScalarType} argType
 * @param {string} description
 * @returns {GraphQLInputObjectType}
 */
function getArithmeticExpressionType(typeName, argType, description) {
  return new GraphQLInputObjectType({
    name: typeName,
    description,
    fields: {
      LT: { type: argType },
      LTE: { type: argType },
      GT: { type: argType },
      GTE: { type: argType },
      EQ: { type: argType },
    },
  });
}

export const timeRangeInput = getArithmeticExpressionType(
  'TimeRangeInput',
  GraphQLString,
  'List only the entries that were created between the specific time range. ' +
    'The time range value is in elasticsearch date format (https://www.elastic.co/guide/en/elasticsearch/reference/current/mapping-date-format.html)'
);
export const intRangeInput = getArithmeticExpressionType(
  'RangeInput',
  GraphQLInt,
  'List only the entries whose field match the criteria.'
);

/**
 * @param {object} arithmeticFilterObj - {LT, LTE, GT, GTE, EQ}, the structure returned by getArithmeticExpressionType
 * @returns {object} Elasticsearch range filter param
 * @see https://www.elastic.co/guide/en/elasticsearch/reference/current/query-dsl-range-query.html#range-query-field-params
 */
export function getRangeFieldParamFromArithmeticExpression(
  arithmeticFilterObj
) {
  // EQ overrides all other operators
  if (typeof arithmeticFilterObj.EQ !== 'undefined') {
    return {
      gte: arithmeticFilterObj.EQ,
      lte: arithmeticFilterObj.EQ,
    };
  }

  const conditionEntries = Object.entries(arithmeticFilterObj);

  if (conditionEntries.length === 0) throw new Error('Invalid Expression!');

  return Object.fromEntries(
    conditionEntries.map(([key, value]) => [key.toLowerCase(), value])
  );
}

export const moreLikeThisInput = new GraphQLInputObjectType({
  name: 'MoreLikeThisInput',
  description:
    'Parameters for Elasticsearch more_like_this query.\n' +
    'See: https://www.elastic.co/guide/en/elasticsearch/reference/current/query-dsl-mlt-query.html',
  fields: {
    like: {
      type: GraphQLString,
      description: 'The text string to search for.',
    },
    minimumShouldMatch: {
      type: GraphQLString,
      description:
        'more_like_this query\'s "minimum_should_match" query param.\n' +
        'See https://www.elastic.co/guide/en/elasticsearch/reference/current/query-dsl-minimum-should-match.html for possible values.',
    },
  },
});

/**
 * HNSW candidates per shard: how many vectors HNSW looks at, of which the `k`
 * nearest are returned. Twice `k`, and at least 200. On production data
 * (2026-10-25 snapshot, 233k text articles; #411 eval), 100 candidates found
 * 93.8% of the exact top 10, 200 found 96.3% at about 1.5x the latency, and
 * 500 found 98.1% at about 3x.
 *
 * @param {number} k
 * @returns {number}
 */
const getNumCandidates = (k) => Math.max(200, 2 * k);

/**
 * How many nearest neighbors each kNN clause (one per doc type) takes, by
 * default. Set explicitly: when omitted, ES falls back to the request's `size`,
 * which makes the set of kNN hits (and thus `totalCount`) change with the page
 * size. We have one shard, so this is also the count per clause.
 */
export const KNN_DEFAULT_K = 100;

/**
 * The largest `k` a client may ask for: its 500 candidates are the most #411
 * measured (about 3x the latency of the default).
 */
export const KNN_MAX_K = 250;

/**
 * relatedArticles runs on every article page (twice per page on the website),
 * so it takes fewer neighbors and a narrower HNSW search than a search query:
 * 100 candidates found 93.8% of the exact top 10 in the #411 eval (200: 96.3%
 * at about 1.5x the latency). A page shows only a handful of related articles.
 */
export const RELATED_ARTICLES_KNN_DEFAULT_K = 20;
export const RELATED_ARTICLES_KNN_NUM_CANDIDATES = 100;

const knnKField = (perWhat) => ({
  type: GraphQLInt,
  description:
    `How many nearest neighbors kNN takes${
      perWhat ? ` ${perWhat}` : ''
    }, between 1 and ${KNN_MAX_K}. ` +
    `Defaults to ${KNN_DEFAULT_K} (${RELATED_ARTICLES_KNN_DEFAULT_K} for Article.relatedArticles).`,
});

/**
 * @param {number} [k] - `filter.embedding.k` as given
 * @param {number} [defaultK] - k when none is given
 * @returns {number} k to use
 */
export function getKnnK(k, defaultK = KNN_DEFAULT_K) {
  if (k == null) return defaultK;
  if (!Number.isInteger(k) || k < 1 || k > KNN_MAX_K) {
    throw new Error(`embedding.k must be between 1 and ${KNN_MAX_K}`);
  }
  return k;
}

/**
 * Whether relatedArticles may run kNN. Set RELATED_ARTICLES_KNN=off (or false,
 * 0, no) to turn it off without a release, e.g. when it loads Elasticsearch
 * too much; the api container needs to be recreated to pick it up.
 *
 * @returns {boolean}
 */
export const isRelatedArticlesKnnEnabled = () =>
  !['off', 'false', '0', 'no'].includes(
    (process.env.RELATED_ARTICLES_KNN ?? '').trim().toLowerCase()
  );

/**
 * Default minimum cosine similarity of kNN hits, by the type of the query
 * (text / image / video) and then by the article type of the doc. Pairs not
 * listed are not searched by kNN unless the client gives a threshold for them:
 * how high a truly similar pair of those types scores has not been measured,
 * and a guessed threshold that is too low brings in unrelated docs.
 *
 * - text -> TEXT 0.75: #411 eval, 0.6-0.75 about the same (Hit@10).
 * - text -> IMAGE / VIDEO 0.75: text-to-media eval (2026-11-27, 150 videos and
 *   150 images; devops workspace text2video-threshold). At 0.7, ~128 unrelated
 *   videos per keyword query; at 0.75, ~6.
 * - image -> IMAGE 0.7: #411 eval and pr411-image-eval, 0.6-0.8 about the same.
 * - video -> VIDEO 0.85: video kNN eval (2026-11-24). Video vectors sit close
 *   to each other: at 0.7-0.8, every query brings in ~100 unrelated videos.
 *
 * Audio is never searched by kNN: it is not to be embedded (#418).
 */
export const DEFAULT_DOC_SIMILARITY = {
  text: { TEXT: 0.75, IMAGE: 0.75, VIDEO: 0.75 },
  image: { IMAGE: 0.7 },
  video: { VIDEO: 0.85 },
};

/** Article types that have embeddings, with their field in the embedding filter */
export const DOC_SIMILARITY_FIELDS = {
  TEXT: 'textDocSimilarity',
  IMAGE: 'imageDocSimilarity',
  VIDEO: 'videoDocSimilarity',
};

const docSimilarityField = (docType) => ({
  type: GraphQLFloat,
  description:
    `Minimum cosine similarity for ${docType} docs to be found by kNN. ` +
    'Defaults to a value that depends on the type of the query (text, image or video); ' +
    `\`null\` skips kNN on ${docType} docs.`,
});

export const ArticleEmbeddingFilterInput = new GraphQLInputObjectType({
  name: 'ArticleEmbeddingFilter',
  description:
    'Opt-in hybrid search: also retrieve the nearest neighbors via kNN, in addition to what BM25 matches. ' +
    'Pass `{}` to use the default threshold of each doc type, which depends on the type of the query. ' +
    'kNN runs separately for each doc type (TEXT, IMAGE, VIDEO; AUDIO is never searched by kNN), ' +
    'taking up to `k` nearest neighbors of each doc type. ' +
    'A doc type without a default threshold for the query type is not searched by kNN unless a threshold is given here. ' +
    'Docs only kNN finds come after the BM25 matches. ' +
    '`totalCount` then also counts the nearest neighbors, so it no longer tells how many match the keywords.',
  fields: {
    textDocSimilarity: docSimilarityField('TEXT'),
    imageDocSimilarity: docSimilarityField('IMAGE'),
    videoDocSimilarity: docSimilarityField('VIDEO'),
    k: knnKField('for each doc type (TEXT, IMAGE and VIDEO each)'),
  },
});

export const ReplyEmbeddingFilterInput = new GraphQLInputObjectType({
  name: 'ReplyEmbeddingFilter',
  description:
    'Opt-in hybrid search: also retrieve the nearest neighbors via kNN, in addition to what BM25 matches ' +
    '(up to `k`). Pass `{}` to use the defaults. ' +
    '`totalCount` then also counts the nearest neighbors, so it no longer tells how many match the keywords.',
  fields: {
    textDocSimilarity: {
      type: GraphQLFloat,
      description: `Minimum cosine similarity for replies to be found by kNN. Defaults to ${DEFAULT_DOC_SIMILARITY.text.TEXT}.`,
    },
    k: knnKField(''),
  },
});

/**
 * @param {string} docType - TEXT, IMAGE or VIDEO
 * @returns {object} a query matching the articles of that type. TEXT also
 *   matches articles without `articleType`, as legacy text articles may have none.
 */
export function articleTypeQuery(docType) {
  return docType === 'TEXT'
    ? {
        bool: {
          must_not: [{ terms: { articleType: ['IMAGE', 'VIDEO', 'AUDIO'] } }],
        },
      }
    : { term: { articleType: docType } };
}

/**
 * Decides which article types to search by kNN, and the threshold of each.
 *
 * @param {object} param
 * @param {'text'|'image'|'video'|'audio'} param.queryType
 * @param {object} param.embeddingFilter - `filter.embedding` (ArticleEmbeddingFilter)
 * @param {string[]} [param.articleTypes] - `filter.articleTypes`; doc types
 *   outside it are skipped, since their hits would be filtered out anyway.
 * @returns {{docType: string, similarity: number}[]} empty when nothing is to be searched
 */
export function getDocSimilarities({
  queryType,
  embeddingFilter,
  articleTypes,
}) {
  if (!embeddingFilter || queryType === 'audio') return [];
  const defaults = DEFAULT_DOC_SIMILARITY[queryType] ?? {};

  return Object.entries(DOC_SIMILARITY_FIELDS).flatMap(([docType, field]) => {
    if (articleTypes && !articleTypes.includes(docType)) return [];
    // Given (even as null) takes precedence over the default.
    const similarity =
      field in embeddingFilter ? embeddingFilter[field] : defaults[docType];
    return similarity == null ? [] : [{ docType, similarity }];
  });
}

/**
 * Build a nested-kNN bool/should query, one nested-knn clause per query chunk.
 * Intended as one more `should` clause next to the BM25 ones: a doc matches it
 * when any query chunk is within `similarity` of one of its stored embeddings,
 * and is among the `k` nearest of its shard.
 *
 * @param {object} param
 * @param {number[][]} param.queryVectors - one vector per query chunk
 * @param {number} param.similarity - min cosine similarity for KNN hits
 * @param {object} [param.filter] - pre-filter on the parent document (e.g.
 *   `{ term: { articleType: 'VIDEO' } }`), so that the `k` nearest are
 *   taken among the matching docs only. A filter in the enclosing bool query is
 *   NOT applied before kNN; it only drops hits after the k nearest are taken.
 * @param {number} [param.k] - nearest neighbors to take; see getKnnK
 * @param {number} [param.numCandidates] - HNSW candidates; defaults to
 *   max(200, 2k)
 * @returns {object} a bool/should query suitable as a `should` clause
 */
export function buildKnnQuery({
  queryVectors,
  similarity,
  filter,
  k = KNN_DEFAULT_K,
  numCandidates = getNumCandidates(k),
}) {
  const nestedKnnQueries = queryVectors.map((qv) => ({
    nested: {
      path: 'embeddings',
      score_mode: 'max',
      query: {
        knn: {
          field: 'embeddings.vector',
          query_vector: qv,
          k,
          num_candidates: Math.max(numCandidates, k),
          similarity,
          ...(filter ? { filter } : {}),
        },
      },
    },
  }));

  // No `_name`: a named query makes Elasticsearch work out the matched
  // queries of each hit in the fetch phase, which runs the kNN once more.
  return { bool: { should: nestedKnnQueries } };
}

export const userAndExistInput = new GraphQLInputObjectType({
  name: 'UserAndExistInput',
  fields: {
    userId: {
      type: new GraphQLNonNull(GraphQLString),
    },
    exists: {
      type: GraphQLBoolean,
      defaultValue: true,
      description: `
        When true (or not specified), return only entries with the specified user's involvement.
        When false, return only entries that the specified user did not involve.
      `,
    },
  },
});

export function createFilterType(typeName, args) {
  const filterType = new GraphQLInputObjectType({
    name: typeName,
    fields: () => ({
      ...args,
      // TODO: converting nested AND / OR to elasticsearch
      // AND: { type: new GraphQLList(filterType) },
      // OR: { type: new GraphQLList(filterType) },
    }),
  });
  return filterType;
}

//
// Sort args definition & parsing
//

const SortOrderEnum = new GraphQLEnumType({
  name: 'SortOrderEnum',
  values: {
    ASC: { value: 'asc' },
    DESC: { value: 'desc' },
  },
});

/**
 * @param {string} typeName
 * @param {Array<string|{name: string, description: string}>} filterableFields
 * @returns {GraphQLList<GarphQLInputObjectType>} sort input type for an field input argument.
 */
export function createSortType(typeName, filterableFields = []) {
  return new GraphQLList(
    new GraphQLInputObjectType({
      name: typeName,
      description:
        'An entry of orderBy argument. Specifies field name and the sort order. Only one field name is allowd per entry.',
      fields: filterableFields.reduce((fields, field) => {
        const fieldName = typeof field === 'string' ? field : field.name;
        const description =
          typeof field === 'string' ? undefined : field.description;

        return {
          ...fields,
          [fieldName]: { type: SortOrderEnum, description },
        };
      }, {}),
    })
  );
}

export const pagingArgs = {
  first: {
    type: GraphQLInt,
    description: 'Returns only first <first> results',
    defaultValue: 10,
  },
  after: {
    type: GraphQLString,
    description:
      'Specify a cursor, returns results after this cursor. cannot be used with "before".',
  },
  before: {
    type: GraphQLString,
    description:
      'Specify a cursor, returns results before this cursor. cannot be used with "after".',
  },
};

/**
 * @param {object[]} orderBy - sort input object type
 * @param {{[string]: (order: object) => object}} fieldFnMap - Defines one elasticsearch sort argument entry for a field
 * @returns {Array<{[string]: {order: string}}>} Elasticsearch sort argument in query body
 */
export function getSortArgs(orderBy, fieldFnMap = {}) {
  return orderBy
    .map((item) => {
      const field = Object.keys(item)[0];
      const order = item[field];
      const defaultFieldFn = (o) => ({ [field]: { order: o } });

      return (fieldFnMap[field] || defaultFieldFn)(order);
    })
    .concat({ _shard_doc: { order: 'desc' } }); // enforce at least 1 sort order for pagination
}

/**
 * The orderBy of a list that can be a search. A search with no orderBy given
 * is sorted by relevance; otherwise getSortArgs would leave only `_shard_doc`,
 * that is, index order.
 *
 * @param {object[] | null | undefined} orderBy - the orderBy argument
 * @param {boolean} isSearch - whether the list has a query that affects scores
 * @returns {object[]} orderBy to pass to getSortArgs
 */
export function getSearchOrderBy(orderBy, isSearch) {
  if (orderBy?.length) return orderBy;
  return isSearch ? [{ _score: 'desc' }] : [];
}

// sort: [{fieldName: {order: 'desc'}}, {fieldName2: {order: 'desc'}}, ...]
// This utility function reverts the direction of each sort params.
//
function reverseSortArgs(sort) {
  if (!sort) return undefined;
  return sort.map((item) => {
    const field = Object.keys(item)[0];
    const order = item[field].order === 'desc' ? 'asc' : 'desc';
    return {
      [field]: {
        ...item[field],
        order,
      },
    };
  });
}

// Export for custom resolveEdges() and resolveLastCursor()
//
export function getCursor(cursor) {
  return Buffer.from(JSON.stringify(cursor)).toString('base64');
}

export function getSearchAfterFromCursor(cursor) {
  if (!cursor) return undefined;
  return JSON.parse(Buffer.from(cursor, 'base64').toString('utf8'));
}

async function defaultResolveTotalCount({
  first, // eslint-disable-line no-unused-vars
  before, // eslint-disable-line no-unused-vars
  after, // eslint-disable-line no-unused-vars
  highlightQuery, // eslint-disable-line no-unused-vars
  body,
  ...searchContext
}) {
  try {
    const countParams = {
      ...searchContext,
    };

    // count API only supports "query"
    if (body?.query) {
      countParams.query = body.query;
    }

    return (await client.count(countParams)).count;
  } catch (e) /* istanbul ignore next */ {
    console.error('[defaultResolveTotalCount]', JSON.stringify(e));
    throw e;
  }
}

/**
 * @param {object} searchContext - returned by the List* query resolvers. Besides
 *   the Elasticsearch search params, it may carry `highlightQuery`: the query to
 *   highlight with in place of `body.query`. A list query with a kNN clause sets
 *   it to its query less that clause, because the `plain` highlighter cannot
 *   walk a kNN query (the whole search fails with
 *   `unsupported_operation_exception`), and there is no term to highlight in it.
 */
export async function defaultResolveEdges(
  { first, before, after, highlightQuery, ...searchContext },
  args,
  { loaders }
) {
  if (before && after) {
    throw new Error('Use of before & after is prohibited.');
  }

  const nodes = await loaders.searchResultLoader.load({
    ...searchContext,
    body: {
      ...searchContext.body,
      size: first,
      search_after: getSearchAfterFromCursor(before || after),

      // if "before" is given, reverse the sort order and later reverse back
      //
      sort: before
        ? reverseSortArgs(searchContext.body.sort)
        : searchContext.body.sort,
      highlight: {
        order: 'score',
        highlight_query: highlightQuery,
        fields: {
          text: {
            number_of_fragments: 1, // Return only 1 piece highlight text
            fragment_size: 200, // word count of highlighted fragment
            type: 'plain',
          },
          reference: {
            number_of_fragments: 1, // Return only 1 piece highlight text
            fragment_size: 200, // word count of highlighted fragment
            type: 'plain',
          },
        },
        pre_tags: ['<HIGHLIGHT>'],
        post_tags: ['</HIGHLIGHT>'],
      },
    },
  });

  if (before) {
    nodes.reverse();
  }

  return nodes.map(
    ({ _score: score, highlight, inner_hits, _cursor, ...node }) => ({
      node,
      cursor: getCursor(_cursor),
      score,
      highlight,
      inner_hits,
    })
  );
}

async function defaultResolveLastCursor(
  {
    first, // eslint-disable-line no-unused-vars
    before, // eslint-disable-line no-unused-vars
    after, // eslint-disable-line no-unused-vars
    highlightQuery, // eslint-disable-line no-unused-vars
    ...searchContext
  },
  args,
  { loaders }
) {
  const lastNode = (
    await loaders.searchResultLoader.load({
      ...searchContext,
      body: {
        ...searchContext.body,
        sort: reverseSortArgs(searchContext.body.sort),
      },
      size: 1,
    })
  )[0];

  return lastNode && getCursor(lastNode._cursor);
}

async function defaultResolveFirstCursor(
  {
    first, // eslint-disable-line no-unused-vars
    before, // eslint-disable-line no-unused-vars
    after, // eslint-disable-line no-unused-vars
    highlightQuery, // eslint-disable-line no-unused-vars
    ...searchContext
  },
  args,
  { loaders }
) {
  const firstNode = (
    await loaders.searchResultLoader.load({
      ...searchContext,
      size: 1,
    })
  )[0];

  return firstNode && getCursor(firstNode._cursor);
}

async function defaultResolveHighlights(edge) {
  const { highlight: { text, reference } = {}, inner_hits } = edge;

  const hyperlinks = inner_hits?.hyperlinks.hits.hits?.map(
    ({
      _source: { url },
      highlight: {
        'hyperlinks.title': title,
        'hyperlinks.summary': summary,
      } = {},
    }) => ({
      url,
      title: title ? title[0] : undefined,
      summary: summary ? summary[0] : undefined,
    })
  );

  // Elasticsearch highlight returns an array because it can be multiple fragments,
  // We directly returns first element(text, title, summary) here because we set number_of_fragments to 1.
  return {
    text: text ? text[0] : undefined,
    reference: reference ? reference[0] : undefined,
    hyperlinks,
  };
}

// All search
//
export function createConnectionType(
  typeName,
  nodeType,
  {
    // Default resolvers
    resolveTotalCount = defaultResolveTotalCount,
    resolveEdges = defaultResolveEdges,
    resolveLastCursor = defaultResolveLastCursor,
    resolveFirstCursor = defaultResolveFirstCursor,
    resolveHighlights = defaultResolveHighlights,
    extraEdgeFields = {},
  } = {}
) {
  return new GraphQLObjectType({
    name: typeName,
    interfaces: [Connection],
    fields: () => ({
      totalCount: {
        type: new GraphQLNonNull(GraphQLInt),
        description:
          'The total count of the entire collection, regardless of "before", "after".',
        resolve: resolveTotalCount,
      },
      edges: {
        type: new GraphQLNonNull(
          new GraphQLList(
            new GraphQLNonNull(
              new GraphQLObjectType({
                name: `${typeName}Edge`,
                interfaces: [Edge],
                fields: {
                  node: { type: new GraphQLNonNull(nodeType) },
                  cursor: { type: new GraphQLNonNull(GraphQLString) },
                  score: { type: GraphQLFloat },
                  highlight: {
                    type: Highlights,
                    resolve: resolveHighlights,
                  },
                  ...extraEdgeFields,
                },
              })
            )
          )
        ),
        resolve: resolveEdges,
      },
      pageInfo: {
        type: new GraphQLNonNull(
          new GraphQLObjectType({
            name: `${typeName}PageInfo`,
            interfaces: [PageInfo],
            fields: {
              lastCursor: {
                type: GraphQLString,
                resolve: resolveLastCursor,
              },
              firstCursor: {
                type: GraphQLString,
                resolve: resolveFirstCursor,
              },
            },
          })
        ),
        resolve: (params) => params,
      },
    }),
  });
}

/**
 * @param {{status: T}[]} entriesWithStatus - list of objects with "status" field
 * @param {T[]} statuses - list of status to keep
 * @returns {Object[]}
 */
export function filterByStatuses(entriesWithStatus, statuses) {
  return entriesWithStatus
    .filter(Boolean) // Ensure no null inside
    .filter(({ status }) => statuses.includes(status));
}

export const DEFAULT_ARTICLE_STATUSES = ['NORMAL'];
export const DEFAULT_ARTICLE_REPLY_STATUSES = ['NORMAL'];
export const DEFAULT_ARTICLE_CATEGORY_STATUSES = ['NORMAL'];
export const DEFAULT_REPLY_REQUEST_STATUSES = ['NORMAL'];
export const DEFAULT_ARTICLE_REPLY_FEEDBACK_STATUSES = ['NORMAL'];

/**
 * @param {string} pluralEntityName - the name to display on argument description
 * @returns {object} GraphQL args for common list filters
 */
export function createCommonListFilter(pluralEntityName) {
  return {
    appId: {
      type: GraphQLString,
      description: `Show only ${pluralEntityName} created by a specific app.`,
    },
    userId: {
      type: GraphQLString,
      description: `Show only ${pluralEntityName} created by the specific user.`,
    },
    userIds: {
      type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
      description: `Show only ${pluralEntityName} created by the specified users.`,
    },
    createdAt: {
      type: timeRangeInput,
      description: `List only the ${pluralEntityName} that were created between the specific time range.`,
    },
    ids: {
      type: new GraphQLList(new GraphQLNonNull(GraphQLID)),
      description: `If given, only list out ${pluralEntityName} with specific IDs`,
    },
    selfOnly: {
      type: GraphQLBoolean,
      description: `Only list the ${pluralEntityName} created by the currently logged in user`,
    },
  };
}

/**
 * Attach (mutates) filterQueries with Elasticsearch query objects by args.filter in GraphQL resolver
 *
 * @param {Array<Object>} filterQueries - list of filter queries of Elasticsearch bool query
 * @param {object} filter - args.filter in resolver
 * @param {string} userId - userId for the currently logged in user
 * @param {string} appid - appId for the currently logged in user
 * @param {string?} fieldPrefix - If given, filters fields will be prefixed with the given string. Disables handling of `ids`.
 */
export function attachCommonListFilter(
  filterQueries,
  filter,
  userId,
  appId,
  fieldPrefix = ''
) {
  ['userId', 'appId'].forEach((field) => {
    if (!filter[field]) return;
    filterQueries.push({ term: { [`${fieldPrefix}${field}`]: filter[field] } });
  });

  if (filter.userIds) {
    filterQueries.push({ terms: { [`${fieldPrefix}userId`]: filter.userIds } });
  }

  if (filter.createdAt) {
    filterQueries.push({
      range: {
        [`${fieldPrefix}createdAt`]: getRangeFieldParamFromArithmeticExpression(
          filter.createdAt
        ),
      },
    });
  }

  if (!fieldPrefix && filter.ids) {
    filterQueries.push({ ids: { values: filter.ids } });
  }

  if (filter.selfOnly) {
    if (!userId) throw new Error('selfOnly can be set only after log in');
    filterQueries.push(
      { term: { [`${fieldPrefix}userId`]: userId } },
      { term: { [`${fieldPrefix}appId`]: appId } }
    );
  }
}

/**
 * Read a successful AI response of a given `type` and `docId`.
 * If not, it tries to wait for the latest (within 1min) loading AI response.
 * Returns null if there is no successful nor latest loading AI response.
 *
 * @param {object} param
 * @param {'AI_REPLY' | 'TRANSCRIPT' | 'EMBEDDING'} param.type
 * @param {string} param.docId
 * @returns {AIReponse | null}
 */
export async function getAIResponse({ type, docId }) {
  for (;;) {
    // Look for a successful AI response and a recent loading one in a single
    // search. One search sees each document once, so a loading response that
    // turns SUCCESS during the search is either returned as SUCCESS or still
    // counted as LOADING -- it is never missed. (Searching SUCCESS and then
    // counting LOADING in two queries left a gap where it could be missed, and
    // a duplicate AI response would be generated.)
    //
    const {
      hits: {
        hits: [aiResponse],
      },
    } = await client.search({
      index: 'airesponses',
      query: {
        bool: {
          filter: [{ term: { type } }, { term: { docId } }],
          should: [
            { term: { status: 'SUCCESS' } },
            {
              bool: {
                must: [
                  { term: { status: 'LOADING' } },
                  {
                    // loading document created within 1 min
                    range: { createdAt: { gte: 'now-1m' } },
                  },
                ],
              },
            },
          ],
          minimum_should_match: 1,
        },
      },
      // 'SUCCESS' sorts after 'LOADING', so desc puts successful responses first
      sort: [{ status: 'desc' }, { createdAt: 'desc' }],
      size: 1,
    });

    // No AI response available now, break the loop
    //
    if (!aiResponse) break;

    if (aiResponse._source.status === 'SUCCESS') {
      return {
        id: aiResponse._id,
        ...aiResponse._source,
      };
    }

    // Some AI response is loading. Wait a bit and search again; if it becomes
    // successful during the wait, it will be picked up in the next round.
    await delayForMs(1000);
  }

  // Nothing is found
  return null;
}

/**
 * Creates a loading AI Response.
 * Returns `{ update, getAIResponseId }` that can be used to finalize / look up
 * the created record.
 *
 * @param {object} loadingResponseBody
 * @param {'AI_REPLY' | 'TRANSCRIPT' | 'EMBEDDING'} loadingResponseBody.type
 * @param {string} loadingResponseBody.docId
 * @param {string} [loadingResponseBody.request] - the request to AI endpoint,
 *   for record. For EMBEDDING, the settings the vectors are made with.
 * @param {object} loadingResponseBody.user - the user who requested the AI
 *   response. Required, so that every AI response has userId / appId.
 *
 * @returns {{
 *   update: (responseBody: any) => Promise<any>,
 *   getAIResponseId: () => Promise<string>,
 * }}
 */
export function createAIResponse({ user, ...loadingResponseBody }) {
  if (!user) throw new Error('[createAIResponse] user is required');

  const newResponse = {
    userId: user.id,
    appId: user.appId,
    status: 'LOADING',
    createdAt: new Date(),
    ...loadingResponseBody,
  };

  // Resolves to loading AI Response.
  const newResponseIdPromise = client
    .index({
      index: 'airesponses',
      document: newResponse,
    })
    .then(({ result, _id }) => {
      /* istanbul ignore if */
      if (result !== 'created') {
        throw new Error(`Cannot create AI response: ${result}`);
      }
      return _id;
    });

  // Update using aiResponse._id according to apiResult
  async function update(responseBody) {
    const aiResponseId = await newResponseIdPromise;

    const {
      get: { _source },
    } = await client.update({
      index: 'airesponses',
      id: aiResponseId,
      _source: true,
      doc: {
        updatedAt: new Date(),
        ...responseBody,
      },
    });

    return {
      id: aiResponseId,
      ..._source,
    };
  }

  return {
    /**
     * Updates the AI response with new data
     * @param {Object} responseBody - The response data to update
     * @param {string} [responseBody.status] - New status (SUCCESS/ERROR)
     * @param {string} [responseBody.text] - Response text content
     * @param {Object} [responseBody.usage] - Token usage statistics
     * @returns {Promise<Object>} Updated AI response object
     */
    update,

    /**
     * Gets the ID of the created AI response
     * @returns {Promise<string>} Promise that resolves to the AI response ID
     */
    getAIResponseId() {
      return newResponseIdPromise;
    },
  };
}

const METADATA = {
  cacheControl: 'public, max-age=31536000, immutable',
};

/**
 * Maps a media articleType to its media-manager media type, which is also the
 * media type that createTranscript takes. createMediaEmbedding takes only the
 * embedded ones (image, video; see EMBEDDED_MEDIA_TYPES in util/embedding).
 * TEXT is absent (it has no media file).
 *
 * @type {Record<string, MediaType.image | MediaType.video | MediaType.audio>}
 */
export const VALID_ARTICLE_TYPE_TO_MEDIA_TYPE = {
  IMAGE: MediaType.image,
  VIDEO: MediaType.video,
  AUDIO: MediaType.audio,
};

/**
 * Fallback mime type per media type when GCS metadata lacks contentType.
 */
export const DEFAULT_MEDIA_MIME_TYPE = {
  [MediaType.image]: 'image/jpeg',
  [MediaType.audio]: 'audio/mpeg',
  [MediaType.video]: 'video/mp4',
};

/**
 * Upload media of specified article type from the given mediaUrl
 *
 * @param {object} param
 * @param {string} param.mediaUrl
 * @param {ArticleTypeEnum} param.articleType
 * @param {undefined | (error: Error | null) => void} param.onUploadStop
 * @returns {Promise<import('@cofacts/media-manager').MediaEntry>}
 */
export async function uploadMedia({ mediaUrl, articleType, onUploadStop }) {
  const mappedMediaType = VALID_ARTICLE_TYPE_TO_MEDIA_TYPE[articleType];
  const mediaEntry = await mediaManager.insert({
    url: mediaUrl,
    getVariantSettings(options) {
      const { type, contentType } = options;

      // Abort if articleType does not match mediaUrl's file type
      //
      if (!mappedMediaType || mappedMediaType !== type) {
        throw new Error(
          `Specified article type is "${articleType}", but the media file is a ${type}.`
        );
      }

      switch (type) {
        case MediaType.image:
          return [
            variants.original(contentType),
            {
              name: IMAGE_THUMBNAIL,
              contentType: 'image/jpeg',
              transform: sharp()
                .resize({ height: 240, withoutEnlargement: true })
                .jpeg({ quality: 60 }),
            },
            {
              name: IMAGE_PREVIEW,
              contentType: 'image/webp',
              transform: sharp()
                .resize({ width: 600, withoutEnlargement: true })
                .webp({ quality: 30 }),
            },
          ];

        default:
          return variants.defaultGetVariantSettings(options);
      }
    },
    onUploadStop(error) {
      /* istanbul ignore if */
      if (error) {
        console.error(`[createNewMediaArticle] onUploadStop error:`, error);
      } else {
        mediaEntry.variants.forEach((variant) =>
          mediaEntry.getFile(variant).setMetadata(METADATA)
        );

        // The original is now at its final path, so Transcoder can read it.
        // Not awaited: generating variants must not hold up or fail the upload.
        if (mediaEntry.type === MediaType.video)
          startVideoVariantJob(mediaEntry);
      }

      if (onUploadStop) {
        onUploadStop(error);
      }
    },
  });

  return mediaEntry;
}

/**
 * Upload media like {@link uploadMedia}, but resolve only when the file can be
 * read at the media entry's path, so that Vision / Vertex can be handed its
 * `gs://` URI right away.
 *
 * media-manager stores a file once per content hash. When the same file is
 * already there, it reports `onUploadStop` with an "already exists" error
 * before `insert()` even returns; the existing file is readable, so the error
 * is ignored here. For a real upload failure the entry is still resolved, and
 * whoever reads the missing file handles the error.
 *
 * The file is stored permanently, so a logged-in user is required.
 *
 * @param {object} param
 * @param {string} param.mediaUrl
 * @param {ArticleTypeEnum} param.articleType
 * @param {object} param.user - the user that the media is uploaded for
 * @returns {Promise<MediaEntry>}
 */
export function uploadMediaAndWait({ mediaUrl, articleType, user }) {
  return new Promise((resolve, reject) => {
    assertUser(user);

    let isUploadStopped = false;
    let mediaEntryToResolve = undefined;
    uploadMedia({
      mediaUrl,
      articleType,
      onUploadStop: () => {
        isUploadStopped = true;
        if (mediaEntryToResolve) resolve(mediaEntryToResolve);
      },
    }).then((mediaEntry) => {
      if (isUploadStopped) {
        resolve(mediaEntry);
      } else {
        // Initialize mediaEntry so that we can pick it up when upload stop
        mediaEntryToResolve = mediaEntry;
      }
    }, reject);
  });
}

/**
 * Get the media entry behind `mediaUrl` with its file readable, so that the
 * transcript and the embedding can share it. The media is uploaded only when
 * media manager does not have the file yet; otherwise the stored one is used
 * as-is, without transferring the media again.
 *
 * @param {object} param
 * @param {string} param.mediaUrl
 * @param {SearchResult} param.queryResult - result of mediaManager.query() on mediaUrl
 * @param {object} param.user - required when the media needs uploading
 * @returns {Promise<MediaEntry>}
 */
export async function getOrUploadMedia({ mediaUrl, queryResult, user }) {
  const { id, type } = queryResult.queryInfo;

  const existingHit = queryResult.hits.find(
    ({ entry }) =>
      entry.id === id &&
      entry.variants?.includes(variants.DEFAULT_ORIGINAL_VARIANT_NAME)
  );
  if (existingHit) return existingHit.entry;

  return uploadMediaAndWait({
    mediaUrl,
    articleType: type.toUpperCase(),
    user,
  });
}

const imageAnnotator = new ImageAnnotatorClient();
const OCR_CONFIDENCE_THRESHOLD = 0.75;

/**
 * @param {ITextAnnotation} fullTextAnnotation - The fullTextAnnotation returned by client.documentTextDetection
 * @returns {string} The extracted text that is comprised of paragraphs passing OCR_CONFIDENCE_THRESHOLD
 */
function extractTextFromFullTextAnnotation(fullTextAnnotation) {
  const {
    pages: [{ blocks }],
  } = fullTextAnnotation;

  // Hierarchy described in https://cloud.google.com/vision/docs/fulltext-annotations#annotating_an_image_using_document_text_ocr
  //
  return blocks
    .flatMap(({ paragraphs }) =>
      paragraphs
        .filter(({ confidence }) => confidence >= OCR_CONFIDENCE_THRESHOLD)
        .flatMap(({ words }) =>
          words.flatMap(({ symbols }) =>
            symbols.map(({ text, property }) => {
              if (!property || !property.detectedBreak) return text;

              // Word break type described in
              // http://googleapis.github.io/googleapis/java/grpc-google-cloud-vision-v1/0.1.5/apidocs/com/google/cloud/vision/v1/TextAnnotation.DetectedBreak.BreakType.html#UNKNOWN
              const breakStr = [
                'EOL_SURE_SPACE',
                'HYPHEN',
                'LINE_BREAK',
              ].includes(property.detectedBreak.type)
                ? '\n'
                : ' ';
              return property.detectedBreak.isPrefix
                ? `${breakStr}${text}`
                : `${text}${breakStr}`;
            })
          )
        )
    )
    .join('');
}

/**
 * Transcribes audio/video content using Gemini model
 *
 * @param {object} params
 * @param {string} params.fileUri - The URI starting with gs://
 * @param {string} params.mimeType - The mime type of the file
 * @param {import('@langfuse/langfuse').Trace} params.langfuseTrace - Langfuse trace object
 * @param {string} params.modelName - Name of the Gemini model
 * @param {string} params.location - Regional endpoint of the model
 * @returns {Promise<{text: string, usage: {promptTokens?: number, completionTokens?: number, totalTokens?: number}}>}
 */
export async function transcribeAV({
  fileUri,
  mimeType,
  langfuseTrace,
  modelName,
  location,
}) {
  const genAI = await createGenAI(location);

  /**@type {import('@google/genai').GenerateContentParameters} */
  const generateContentArgs = {
    model: modelName,
    contents: [
      {
        role: 'user',
        parts: [
          { fileData: { fileUri, mimeType } },
          {
            text: `
Your job is to transcribe the given media file accurately.
Please watch the media file as well as listen to the audio from start to end.
Your text will be used for indexing these media files, so please follow these rules carefully:
- Only output the exact text that appears on the media file visually or said verbally.
- Try your best to recognize and include every word said or any piece of text displayed. Don't miss any text.
- Please output transcript only -- no timestamps, no explanation.
- Your output text should follow the language used in the media file.
  - When choosing between Traditional Chinese and Simplified Chinese, use the variant that is used in displayed text.
  - If there is no displayed text, then prefer Traditional Chinese over the Simplified variant.
- To maximize readability, sentenses should be grouped into paragraphs with appropriate punctuations whenever applicable.
            `.trim(),
          },
        ],
      },
    ],
    config: {
      systemInstruction:
        'You are a transcriber that provide precise transcript to video and audio content.',
      responseModalities: ['TEXT'],
      maxOutputTokens: 2048, // Stop looping output early
      safetySettings: [
        {
          category: 'HARM_CATEGORY_HATE_SPEECH',
          threshold: 'OFF',
        },
        {
          category: 'HARM_CATEGORY_DANGEROUS_CONTENT',
          threshold: 'OFF',
        },
        {
          category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT',
          threshold: 'OFF',
        },
        {
          category: 'HARM_CATEGORY_HARASSMENT',
          threshold: 'OFF',
        },
      ],
    },
  };

  const generation = langfuseTrace.generation({
    name: 'gemini-transcript',
    modelParameters: {
      maxOutputTokens: generateContentArgs.config.maxOutputTokens,
      safetySettings: JSON.stringify(generateContentArgs.config.safetySettings),
    },
    input: JSON.stringify({
      systemInstruction: generateContentArgs.config.systemInstruction,
      contents: generateContentArgs.contents,
    }),
  });

  const response = await genAI.models.generateContent(generateContentArgs);
  console.log('[transcribeAV]', JSON.stringify(response));

  const output = response.candidates[0].content.parts[0].text;
  const usage = {
    promptTokens: response.usageMetadata?.promptTokenCount,
    completionTokens: response.usageMetadata?.candidatesTokenCount,
    totalTokens:
      (response.usageMetadata?.promptTokenCount || 0) +
      (response.usageMetadata?.candidatesTokenCount || 0),
  };

  langfuseTrace.update({ output });
  generation.end({
    output: JSON.stringify(response),
    usage,
    model: modelName,
    modelParameters: { location },
  });

  return { text: output, usage };
}

const TRANSCRIPT_MODELS = [
  // Ordered by preference; on quota (429) or a retired/inaccessible model
  // (404) we fall through to the next.
  { model: 'gemini-3.1-flash-lite', location: 'global' },
  { model: 'gemini-3.5-flash-lite', location: 'global' },
];

/**
 * Get the transcript of a media that is in media manager: the one made before
 * for the same media if there is any, or a newly generated one.
 *
 * Whether the file is there is media manager's business: the caller hands over
 * a media entry whose file is readable, and this only turns it into text.
 *
 * @param {object} queryInfo - contains type and media entry ID of the media
 * @param {MediaEntry} mediaEntry - the audio, image or video to process. It must
 *   be fully uploaded already; Vision / Vertex read it by its `gs://` URI.
 * @param {object} user - the user who requested the transcription
 * @param {object} [options]
 * @param {boolean} [options.force] - generate even if there is a transcript already
 */
export async function createTranscript(
  queryInfo,
  mediaEntry,
  user,
  { force = false } = {}
) {
  if (!user) throw new Error('[createTranscript] user is required');

  if (!force) {
    // Also waits for the transcript that is being generated by someone else.
    const existing = await getAIResponse({
      type: 'TRANSCRIPT',
      docId: queryInfo.id,
    });
    if (existing) return existing;
  }

  const { update, getAIResponseId } = createAIResponse({
    user,
    type: 'TRANSCRIPT',
    docId: queryInfo.id,
  });

  try {
    switch (queryInfo.type) {
      case 'image': {
        const imageUri = mediaEntry.getFile().cloudStorageURI.href;

        const [response] = await imageAnnotator.documentTextDetection(imageUri);
        console.info('[createTranscript] Request', queryInfo.id, imageUri);

        const { fullTextAnnotation, error } = response;

        if (error) {
          console.error('[createTranscript] Vision API error:', error);
          return update({
            status: 'ERROR',
            text: error.message || 'Vision API error',
          });
        }

        console.info(
          '[createTranscript] Response',
          queryInfo.id,
          fullTextAnnotation
        );

        if (
          !fullTextAnnotation ||
          !fullTextAnnotation.pages ||
          fullTextAnnotation.pages.length === 0
        ) {
          if (!fullTextAnnotation) {
            console.info(
              '[createTranscript] No fullTextAnnotation. Full response:',
              JSON.stringify(response)
            );
          }
          return update({
            status: 'SUCCESS',
            // No text detected
            text: '',
          });
        }

        return update({
          status: 'SUCCESS',
          // Write '' if no text detected
          text: extractTextFromFullTextAnnotation(fullTextAnnotation),
        });
      }

      case 'video':
      case 'audio': {
        const aiResponseId = await getAIResponseId();
        // Hand Vertex the media entry's own `gs://` URI — it reads the bucket
        // directly. (A public https URL is capped at 15 MB for audio / video.)
        const file = mediaEntry.getFile();
        const [metadata] = await file.getMetadata();
        const mimeType =
          metadata.contentType || DEFAULT_MEDIA_MIME_TYPE[queryInfo.type];
        const fileUri = file.cloudStorageURI.href;

        console.log('[createTranscript] using mimeType:', mimeType);

        const trace = langfuse.trace({
          id: aiResponseId,
          name: `Transcript for ${queryInfo.id}`,
          input: fileUri,
        });

        let lastError;
        for (const { model, location } of TRANSCRIPT_MODELS) {
          try {
            const { text, usage } = await transcribeAV({
              fileUri,
              mimeType,
              langfuseTrace: trace,
              modelName: model,
              location,
            });

            return update({ status: 'SUCCESS', text, usage });
          } catch (e) {
            console.error('[createTranscript]', e);

            const isQuotaExceeded =
              e.message.includes('429') &&
              e.message.includes('RESOURCE_EXHAUSTED');
            // Model retired or not available to the project
            const isModelNotFound =
              e.message.includes('404') || e.message.includes('NOT_FOUND');

            if (isQuotaExceeded || isModelNotFound) {
              console.warn(
                `[createTranscript] Model ${model} @ ${location} ${
                  isQuotaExceeded ? 'quota exceeded' : 'not found'
                }, trying next model.`
              );
              lastError = e;
              continue; // Try the next model
            }

            throw e; // Re-throw other errors
          }
        }

        // If all models fail
        return update({
          status: 'ERROR',
          text: `All models failed. Last error: ${lastError}`,
        });
      }
      default:
        throw new Error(`Type ${queryInfo.type} not supported`);
    }
  } catch (e) {
    console.error('[createTranscript]', e);
    return update({
      status: 'ERROR',
      text: e.toString(),
    });
  }
}
