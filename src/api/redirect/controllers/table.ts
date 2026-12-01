import type { Core } from '@strapi/strapi';
import type { Context } from 'koa';

export default ({ strapi }: { strapi: Core.Strapi }) => ({
  /**
   * Every redirect as `[source, destination]`, oldest first: one query for the whole table, where
   * the REST list would take hundreds of pages of 100. Redirects have no drafts, so every row counts.
   */
  async list(ctx: Context) {
    const rows: Array<{ source: string | null; destination: string | null }> = await strapi.db
      .connection('redirects')
      .select('source', 'destination')
      .orderBy('id', 'asc');
    ctx.set('Cache-Control', 'no-store');
    ctx.body = rows.flatMap((row) => (row.source && row.destination ? [[row.source, row.destination]] : []));
  },
});
