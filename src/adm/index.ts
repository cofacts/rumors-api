import 'dotenv/config';

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRouter, Response } from 'fets';
import { Type } from '@sinclair/typebox';

import { useAuditLog, useAuth } from './util';

import pingHandler from './handlers/ping';
import blockUser from './handlers/moderation/blockUser';
import awardBadge from './handlers/badge/awardBadge';
import revokeBadge from './handlers/badge/revokeBadge';
import replaceMediaHandler from './handlers/moderation/replaceMedia';
import genAIReplyHandler from './handlers/moderation/genAIReply';
import genAITranscript from './handlers/moderation/genAITranscript';
import restoreTranscript from './handlers/moderation/restoreTranscript';

const shouldAuth = process.env.NODE_ENV === 'production';

const [titleLine, ...readmeLines] = readFileSync(
  path.resolve(__dirname, 'README.md'),
  'utf-8'
).split('\n');

const restoreTranscriptResultSchema = Type.Object({
  count: Type.Number({
    description: 'Number of successfully restored articles',
  }),
  results: Type.Array(
    Type.Object({
      id: Type.String(),
      status: Type.Union([Type.Literal('SUCCESS'), Type.Literal('ERROR')]),
      reason: Type.Optional(Type.String()),
      removedContributorIds: Type.Optional(Type.Array(Type.String())),
    })
  ),
});

const router = createRouter({
  openAPI: {
    info: {
      title: titleLine.replace(/^#+\s+/, ''),
      version: '1.0.0',
      description: shouldAuth ? readmeLines.join('\n').trim() : '',
    },
  },

  plugins: [
    ...(shouldAuth ? [useAuth()] : []), // block non-cloudflare requests only in production
    useAuditLog(),
  ],
})
  .route({
    method: 'POST',
    path: '/ping',
    description:
      'Please use this harmless endpoint to test if your connection with API is wired up correctly.',
    schemas: {
      request: {
        json: Type.Object(
          {
            echo: Type.String({
              description: 'Text that will be included in response message',
            }),
          },
          { additionalProperties: false }
        ),
      },
    },
    handler: async (request: Request) =>
      Response.json(pingHandler(await request.json())),
  })
  .route({
    method: 'POST',
    path: '/moderation/blockUser',
    description:
      'Block the specified user by marking all their content as BLOCKED.',
    schemas: {
      request: {
        json: Type.Object(
          {
            userId: Type.String({
              description: 'The user ID to block',
            }),
            blockedReason: Type.String({
              description: 'The URL to the announcement that blocks this user',
            }),
          },
          { additionalProperties: false }
        ),
      },
      responses: {
        200: Type.Object({
          updatedArticles: Type.Number(),
          updatedReplyRequests: Type.Number(),
          updatedArticleReplies: Type.Number(),
          updateArticleReplyFeedbacks: Type.Number(),
        }),
      },
    },
    handler: async (request: Request) =>
      Response.json(await blockUser(await request.json())),
  })
  .route({
    method: 'POST',
    path: '/badge/award',
    description: 'Award the badge to the specified user.',
    schemas: {
      request: {
        json: Type.Object(
          {
            userId: Type.String({
              description: 'The user ID',
            }),
            badgeId: Type.String({
              description: 'The badge key',
            }),
            badgeMetaData: Type.String({
              description: 'The badge metadata, json in string format',
            }),
          },
          { additionalProperties: false }
        ),
      },
      responses: {
        200: Type.Object({
          badgeId: Type.String(),
          badgeMetaData: Type.String(),
        }),
      },
    },
    handler: async (request: Request) => {
      const body = await request.json();
      return Response.json(
        await awardBadge({
          ...body,
          request, // Pass the entire request object from feTS
        })
      );
    },
  })
  .route({
    method: 'DELETE',
    path: '/badge/revoke',
    description: 'Revoke the badge from the specified user.',
    schemas: {
      request: {
        json: Type.Object(
          {
            userId: Type.String({
              description: 'The user ID',
            }),
            badgeId: Type.String({
              description: 'The badge key',
            }),
          },
          { additionalProperties: false }
        ),
      },
      responses: {
        200: Type.Object({
          badgeId: Type.String(),
          success: Type.Boolean(),
        }),
      },
    },
    handler: async (request: Request) => {
      const body = await request.json();
      return Response.json(
        await revokeBadge({
          ...body,
          request, // Pass the entire request object from feTS
        })
      );
    },
  })
  .route({
    method: 'POST',
    path: '/moderation/article/media',
    description:
      "Replace the specified article's media with content from the given URL.",
    schemas: {
      request: {
        json: Type.Object(
          {
            articleId: Type.String({
              description:
                'The ID of the article whose media should be replaced',
            }),
            url: Type.String({
              description: 'The URL pointing to the new media content',
            }),
            force: Type.Optional(
              Type.Boolean({
                description:
                  'If true, skip checking if the old media entry exists before replacing',
                default: false,
              })
            ),
          },
          { additionalProperties: false }
        ),
      },
      responses: {
        200: Type.Object(
          {
            attachmentHash: Type.String({
              description: 'The attachment hash of the newly uploaded media',
            }),
          },
          { additionalProperties: false }
        ),
        // Add potential error responses based on the handler
        400: Type.Object({ message: Type.String() }), // e.g., old media missing and force=false
        404: Type.Object({ message: Type.String() }), // e.g., article not found
        409: Type.Object({ message: Type.String() }), // same image ID or concurrent article update
        500: Type.Object({ message: Type.String() }), // Internal server error
      },
    },
    handler: async (request) =>
      Response.json(await replaceMediaHandler(await request.json())),
  })
  .route({
    method: 'POST',
    path: '/moderation/aiReply',
    description:
      'Generate a new AI reply for the specified article, replacing any existing one.',
    schemas: {
      request: {
        json: Type.Object(
          {
            articleId: Type.String({
              description: 'The ID of the article to generate an AI reply for',
            }),
            temperature: Type.Optional(
              Type.Number({
                description:
                  'OpenAI temperature setting (0-2). Higher values make the output more random.',
                minimum: 0,
                maximum: 2,
              })
            ),
          },
          { additionalProperties: false }
        ),
      },
      responses: {
        200: Type.Object(
          {
            success: Type.Boolean({
              description:
                'Indicates if the AI reply generation was initiated successfully.',
            }),
          },
          { additionalProperties: false }
        ),
        // Add potential error responses based on the handler
        400: Type.Object({ message: Type.String() }), // e.g., invalid input
        404: Type.Object({ message: Type.String() }), // e.g., article not found
        500: Type.Object({ message: Type.String() }), // Internal server error during generation
      },
    },
    handler: async (request) =>
      Response.json(await genAIReplyHandler(await request.json())),
  })
  .route({
    method: 'POST',
    path: '/moderation/media/transcript',
    description: 'Regenerate AI transcript for the given media articles.',
    schemas: {
      request: {
        json: Type.Object(
          {
            articleIds: Type.Array(
              Type.String({ description: 'List of article IDs to process' })
            ),
            force: Type.Optional(
              Type.Boolean({
                description: 'Force regeneration even if transcript exists',
              })
            ),
          },
          { additionalProperties: false }
        ),
      },
      responses: {
        200: Type.Object({
          count: Type.Number({
            description: 'Number of successfully processed articles',
          }),
          results: Type.Array(
            Type.Object({
              id: Type.String(),
              status: Type.String(),
              reason: Type.Optional(Type.String()),
            })
          ),
        }),
      },
    },
    handler: async (request: Request) =>
      Response.json(await genAITranscript(await request.json())),
  })
  .route({
    method: 'POST',
    path: '/moderation/article/transcript',
    description:
      "Restore the transcripts of the given articles to versions saved in their edit history (see `GetYdoc(id).versions` in GraphQL API). Contributors whose edits are all after the restored version are removed from the article; an account that also edited before that version is kept, so check `removedContributorIds` and handle such accounts manually. Run it when nobody has the transcript editor open: collab-server keeps an open document in memory and writes it back over the restore. Block the vandal first, and check `GetYdoc(id).versions` again later. Responds with HTTP 500 (still listing every article's result) when any article fails.",
    schemas: {
      request: {
        json: Type.Object(
          {
            articles: Type.Array(
              Type.Object(
                {
                  articleId: Type.String({
                    description: 'The ID of the article to restore',
                  }),
                  versionCreatedAt: Type.String({
                    description:
                      '`createdAt` of the transcript version to restore to',
                  }),
                },
                { additionalProperties: false }
              ),
              { minItems: 1 }
            ),
          },
          { additionalProperties: false }
        ),
      },
      responses: {
        200: restoreTranscriptResultSchema,
        // Returned when any article fails, so that callers such as the takedowns workflow see
        // the call as failed. The body still lists every article's result.
        500: restoreTranscriptResultSchema,
      },
    },
    handler: async (request: Request) => {
      const result = await restoreTranscript(await request.json());
      return result.results.some(({ status }) => status === 'ERROR')
        ? Response.json(result, { status: 500 })
        : Response.json(result, { status: 200 });
    },
  });

createServer(router).listen(process.env.ADM_PORT, () => {
  console.log(`[Adm] API is running on port ${process.env.ADM_PORT}`);
});
