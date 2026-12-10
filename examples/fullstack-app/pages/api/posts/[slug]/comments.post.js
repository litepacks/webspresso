'use strict';

const { defineApi, apiResult } = require('../../../../lib/webspresso');
const { writeLimiter } = require('../../../../lib/limiters');

/**
 * POST /api/posts/:slug/comments — rate-limited, Zod-validated comment creation
 * returning an `apiResult` envelope with fragment invalidation tags.
 */
module.exports = defineApi({
  middleware: [writeLimiter],
  schema: ({ z }) => ({
    params: z.object({
      slug: z.string().min(1).max(220),
    }),
    body: z.object({
      authorName: z.string().trim().min(2).max(120),
      body: z.string().trim().min(2).max(2000),
    }),
  }),
  async handler(req, res) {
    const comment = await req.service('comment.create', {
      slug: req.input.params.slug,
      ...req.input.body,
    });

    // Progressive enhancement: HTML form submissions redirect back to the post page
    const accept = String(req.headers.accept || '');
    if (accept.includes('text/html') && !accept.includes('application/json')) {
      return res.redirect(303, `/posts/${encodeURIComponent(req.input.params.slug)}#comments`);
    }

    return res.status(201).json(
      apiResult(comment, { invalidate: ['post-comments', 'stats'] })
    );
  },
});
