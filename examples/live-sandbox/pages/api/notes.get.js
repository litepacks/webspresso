'use strict';

const { defineApi } = require('../../../..');

module.exports = defineApi({
  mcp: {
    name: 'sandbox_notes_list',
    description: 'List seeded demo notes in the Webspresso Live Sandbox (optional category filter)',
  },
  schema: ({ z }) => ({
    query: z.object({
      category: z.enum(['ssr', 'orm', 'mcp', 'client']).optional(),
    }),
  }),
  async handler(req, res) {
    const repo = req.db.getRepository('SandboxNote');
    const category = req.input?.query?.category;
    const notes = category ? await repo.find({ category }) : await repo.find();
    return res.json({ data: notes, total: notes.length });
  },
});
