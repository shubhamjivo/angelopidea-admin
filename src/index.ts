import type { Core } from '@strapi/strapi';
import { registerScheduling } from './scheduling';

export default {
  register({ strapi }: { strapi: Core.Strapi }) {
    registerScheduling(strapi);
  },

  bootstrap() {},
};
