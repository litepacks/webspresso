'use strict';

module.exports = {
  async load({ db, req }) {
    const category = req.query && typeof req.query.category === 'string' ? req.query.category : '';
    const repo = db.getRepository('SandboxNote');
    const notes = category ? await repo.find({ category }) : await repo.find();
    return {
      notes,
      activeCategory: category || 'all',
      docsUrl: 'https://webspresso.ahmets.dev/',
    };
  },
};
