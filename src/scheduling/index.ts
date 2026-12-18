import type { Core } from '@strapi/strapi';

/**
 * Scheduled publishing for articles and Angel Edit (Fashion & Beauty) looks.
 *
 * An editor sets "scheduledAt" on a draft and saves it (without publishing). Once an hour, on the hour,
 * the cron task publishes every draft whose time has come and clears the schedule; on a
 * first publish it also sets "Published on" to the day it went live. Publishing by hand also clears the
 * schedule, so a later run never republishes a draft the editor has changed since.
 */
export const SCHEDULED_TYPES = ['api::article.article', 'api::fashion-look.fashion-look'] as const;
type ScheduledType = (typeof SCHEDULED_TYPES)[number];

/** "Published on" days follow the site's time zone, like the migrated dates. */
const SITE_TIME_ZONE = 'Asia/Kolkata';

const isScheduledType = (uid: string): uid is ScheduledType =>
  (SCHEDULED_TYPES as readonly string[]).includes(uid);

/** The calendar day (YYYY-MM-DD) of a moment in the site's time zone. */
const siteDay = (moment: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: SITE_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(moment);

/** Clears a document's schedule on its draft row; the published copy then gets none. */
const clearSchedule = (strapi: Core.Strapi, uid: ScheduledType, documentId: string) =>
  strapi.db.query(uid).updateMany({ where: { documentId, publishedAt: null }, data: { scheduledAt: null } });

/** Any publish of a scheduled type, by hand or by the cron task, ends that document's schedule. */
export function registerScheduling(strapi: Core.Strapi) {
  strapi.documents.use(async (context, next) => {
    const documentId = (context.params as { documentId?: string } | undefined)?.documentId;
    if (context.action === 'publish' && isScheduledType(context.uid) && documentId) {
      await clearSchedule(strapi, context.uid, documentId);
    }
    return next();
  });
}

/** Publishes every draft whose scheduled time has passed. */
export async function publishDue(strapi: Core.Strapi) {
  const now = new Date();
  for (const uid of SCHEDULED_TYPES) {
    const due: Array<{ documentId: string; scheduledAt: string; title?: string }> = await strapi.db
      .query(uid)
      .findMany({
        where: { publishedAt: null, scheduledAt: { $notNull: true, $lte: now.toISOString() } },
        select: ['documentId', 'scheduledAt', 'title'],
      });

    for (const { documentId, scheduledAt, title } of due) {
      try {
        // A first publish dates the story to the day it goes live; a scheduled update to a
        // story already live keeps its date.
        const live = await strapi.db.query(uid).count({ where: { documentId, publishedAt: { $notNull: true } } });
        if (!live) {
          await strapi.db
            .query(uid)
            .updateMany({ where: { documentId, publishedAt: null }, data: { publishedOn: siteDay(now) } });
        }
        await strapi.documents(uid).publish({ documentId });
        strapi.log.info(`[scheduling] Published ${uid} "${title ?? documentId}" (scheduled for ${scheduledAt}).`);
      } catch (error) {
        // Keep the schedule so the next run tries again.
        await strapi.db
          .query(uid)
          .updateMany({ where: { documentId, publishedAt: null }, data: { scheduledAt } })
          .catch(() => undefined);
        strapi.log.error(`[scheduling] Could not publish ${uid} ${documentId}: ${(error as Error).message}`);
      }
    }
  }
}
