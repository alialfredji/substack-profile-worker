import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import type { ProfileQuery, ProfilesResponse, QueueHealthResponse } from './contracts.js';
import { PAGE_SIZES } from './contracts.js';

interface AppOptions {
  listProfiles: (query: ProfileQuery) => Promise<ProfilesResponse>;
  queueHealth?: () => Promise<QueueHealthResponse>;
  frontendRoot?: string;
  logger?: boolean;
}

export function createApp(options: AppOptions) {
  const app = Fastify({
    logger: options.logger ?? false,
    ajv: { customOptions: { removeAdditional: false } },
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof Error && 'validation' in error) {
      return reply.code(400).send({ message: 'Invalid filters. Use a positive page, a page size of 10, 20, 30, 40, or 50, asc, desc or relevance order, a search of at most 200 characters, and nonnegative whole subscriber counts.' });
    }
    request.log.error({ err: error }, 'Profile request failed');
    return reply.code(503).send({ message: 'Profiles are temporarily unavailable. Please try again.' });
  });
  app.get<{ Querystring: ProfileQuery }>('/api/profiles', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          page: { type: 'integer', minimum: 1, maximum: 1_000_000, default: 1 },
          pageSize: { type: 'integer', enum: [...PAGE_SIZES], default: 10 },
          order: { type: 'string', enum: ['asc', 'desc', 'relevance'], default: 'desc' },
          q: { type: 'string', maxLength: 200 },
          minSubscribers: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          maxSubscribers: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        },
      },
    },
  }, async (request, reply) => {
    const { minSubscribers, maxSubscribers } = request.query;
    if (minSubscribers !== undefined && maxSubscribers !== undefined && minSubscribers > maxSubscribers) {
      return reply.code(400).send({ message: 'Minimum subscribers must not exceed maximum subscribers.' });
    }
    reply.header('Cache-Control', 'no-store');
    return options.listProfiles(request.query);
  });

  app.get('/api/queue-health', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (Object.keys(request.query as object).length) {
      return reply.code(400).send({ message: 'Queue health does not accept query parameters.' });
    }
    try {
      if (!options.queueHealth) throw new Error('Queue monitor is not configured.');
      return await options.queueHealth();
    } catch {
      // Do not log arbitrary driver errors, SQL, payloads, or connection credentials.
      request.log.warn('Queue health unavailable; check PostgreSQL, read permissions, and pg-boss schema version 38.');
      return reply.code(503).send({ message: 'Queue health is unavailable. Check PostgreSQL, read permissions, and pg-boss schema version 38.' });
    }
  });

  if (options.frontendRoot) {
    app.register(staticFiles, { root: options.frontendRoot });
  }
  return app;
}
