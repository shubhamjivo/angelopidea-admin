import type { Modules } from '@strapi/strapi';
import { publishDue } from '../src/scheduling';

export default {
  /** Publishes articles and photo stories whose scheduled time has passed. */
  scheduledPublish: {
    task: async ({ strapi }) => publishDue(strapi),
    options: {
      rule: '0 0 * * * *', // every hour, on the hour
      tz: 'Asia/Kolkata',
    },
  },
} satisfies Modules.Cron.CronTasks;
