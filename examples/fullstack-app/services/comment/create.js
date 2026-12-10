'use strict';

const { defineService, NotFoundError } = require('../../lib/webspresso');

/**
 * Add a comment to a published post by slug inside an ACID transaction.
 */
module.exports = defineService({
  schema: ({ z }) => ({
    slug: z.string().min(1).max(220),
    authorName: z.string().trim().min(2).max(120),
    body: z.string().trim().min(2).max(2000),
  }),
  transaction: true,
  timeout: 5000,
  async handler({ slug, authorName, body }, ctx) {
    const post = await ctx.db
      .getRepository('Post')
      .query()
      .where('slug', slug)
      .where('status', 'published')
      .first();

    if (!post) throw new NotFoundError(`Post "${slug}" not found`);

    const comment = await ctx.db.getRepository('Comment').create({
      post_id: post.id,
      author_name: authorName,
      body,
    });

    if (ctx.services) ctx.services.clearCache('stats.overview');
    return comment;
  },
});
