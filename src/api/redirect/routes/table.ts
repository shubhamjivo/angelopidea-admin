// The whole Redirects table in one answer, for the website's server to keep in memory (it checks
// every request against it). Read with the site's read token, like the table's own list route.
// Its own path, not /redirects/table, which the built-in /redirects/:id route would take.
export default {
  routes: [
    {
      method: 'GET',
      path: '/redirect-table',
      handler: 'api::redirect.table.list',
      config: { auth: { scope: ['api::redirect.redirect.find'] } },
    },
  ],
};
