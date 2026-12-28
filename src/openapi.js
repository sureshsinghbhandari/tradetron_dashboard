/**
 * OpenAPI 3 description of the dashboard's local API, served at /api/openapi.json and shown
 * by the Swagger page at /docs. Keep it in step with the routes in server.js.
 */
import { NOTIFICATION_COLUMNS } from './notifications.js';

const json = (schema, example) => ({ 'application/json': { schema, ...(example ? { example } : {}) } });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const ok = (dataSchema, description = 'OK', example) => ({
  description,
  content: json({ type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', const: true }, data: dataSchema } }, example),
});
const errors = {
  400: { description: 'Bad request: a parameter or the body is wrong (the message says which)', content: json(ref('Error')) },
  403: { description: 'Refused: not from this PC, a cross-site POST, or a POST without Content-Type: application/json', content: json(ref('Error')) },
  404: { description: 'No such account, deployment or endpoint', content: json(ref('Error')) },
};
const pick = (...codes) => Object.fromEntries(codes.map((c) => [c, errors[c]]));

const q = (name, description, schema = { type: 'string' }, example) => ({ name, in: 'query', required: false, description, schema, ...(example != null ? { example } : {}) });

const FILTER_PARAMS = [
  q('account', 'Account id or name; comma-separate several', { type: 'string' }),
  q('deployment', 'Deployment id(s) or exact strategy name. Enough on its own: the account that holds it is found.', { type: 'string' }),
  q('strategy', 'Part of a strategy name (not case-sensitive)'),
  q('since', 'Start: 6h, 7d, today, 2026-12-10 (local midnight) or an ISO time such as 2026-12-10T09:15:00+05:30'),
  q('until', 'End, same formats as since (a plain date means the end of that day)'),
  q('hours', 'Shortcut for the last N hours (overrides since)', { type: 'number' }),
  q('market', 'Only Indian or US strategies', { type: 'string', enum: ['IN', 'US'] }),
  q('deployment_type', 'Only strategies of this type: auto (Live Auto), offline (Live Offline) or paper; comma-separate several', { type: 'string' }, 'offline'),
  q('module', 'Module, comma-separated (Status for API status changes, Engine for imported website lines)'),
  q('category', 'Category, comma-separated (Notification, Signal, Order, Repair, Other)'),
  q('sub_category', 'Type, comma-separated, as shown in the Type filter: Status Change, Entry, Exit, Repair Once, Tranching, Condition values'),
  q('kind', 'status, signal, order, repair or other; comma-separate several', { type: 'string' }),
  q('churn', 'false hides status changes undone within 2 seconds; true shows only those', { type: 'string', enum: ['true', 'false'] }),
  q('q', 'Text in the message, strategy name or account name'),
];

const notification = {
  type: 'object',
  description: 'One saved notification. CSV files have these columns in this order.',
  properties: {
    at: { type: 'string', format: 'date-time', description: 'When it happened, UTC' },
    at_local: { type: 'string', description: "Same time in this PC's time zone", example: '2026-12-10 14:30:11' },
    account_id: { type: 'string', example: 'acmeboost02' },
    account_name: { type: 'string', example: 'AcmeBoost02' },
    deployment_id: { type: ['integer', 'string', 'null'], example: 1000000101 },
    deployment_name: { type: ['string', 'null'], example: 'Sample SPX 0DTE ITM2 Buying V23' },
    market: { type: ['string', 'null'], enum: ['IN', 'US', null] },
    module: { type: ['string', 'null'], example: 'Engine' },
    category: { type: ['string', 'null'], example: 'Repair' },
    sub_category: { type: ['string', 'null'], example: 'Repair Once' },
    message: { type: 'string', description: 'The text; condition values are on separate lines', example: 'Repair Once (S1 R1) satisfied, taking position OPTIDX_SPX_10DEC2026_CE_7000, Qty -100' },
    kind: { type: ['string', 'null'], enum: ['status', 'signal', 'order', 'repair', 'other', null] },
    source: { type: ['string', 'null'], description: '"Status Change", or the engine queue for website lines', example: 'LocalQueues-02' },
    condition: { type: ['string', 'null'], description: 'The condition that fired, or #N for a tranche', example: 'S1 R1' },
    instrument: { type: ['string', 'null'], example: 'OPTIDX_SPX_10DEC2026_CE_7000' },
    qty: { type: ['number', 'null'], example: -100 },
    from_status: { type: ['string', 'null'], description: 'Status changes only', example: null },
    to_status: { type: ['string', 'null'], description: 'Status changes only', example: null },
    churn: { type: ['boolean', 'null'], description: 'Status changes only: true when undone within 2 seconds' },
    origin: { type: 'string', enum: ['api', 'website'], description: 'Developer API, or an imported website log' },
  },
};
// guard: every exported column is described
for (const c of NOTIFICATION_COLUMNS) if (!notification.properties[c]) throw new Error(`openapi.js: describe the column ${c}`);

const websiteExample = {
  success: true,
  data: [
    {
      timestamp: '2026-12-10T14:30:11-05:00',
      source: 'LocalQueues-02',
      message: 'Repair Once (S1 R1) satisfied, taking position OPTIDX_SPX_10DEC2026_CE_7000, Qty -100',
      hint: null,
      formatted_date: '10 Dec',
      formatted_time: '02:30:11 PM',
      kind: 'repair',
      churn: false,
      transition: null,
      attention: false,
    },
  ],
};

export function openApiSpec({ origin, signIn = false, localNoAuth = false } = {}) {
  const spec = {
    openapi: '3.1.0',
    info: {
      title: 'Tradetron Dashboard local API',
      version: '1.0.0',
      description: [
        'Reads what the dashboard collected from your Tradetron accounts. It answers only on this PC.',
        '',
        'Read-only towards Tradetron: nothing here can place, change or exit a trade. The POST endpoints only',
        'write files to the exports folder, add imported log lines to the saved notifications, open the',
        'exports folder in Explorer, or ask the dashboard to refresh sooner.',
        '',
        'Answers use the envelope `{"success": true, "data": ...}` or `{"success": false, "error": "..."}`.',
        'POST bodies must be JSON (`Content-Type: application/json`).',
        ...(signIn && localNoAuth
          ? [
              '',
              '**Sign-in is on, and `localNoAuth` is set in accounts.json.** On this PC the calls on this page need no',
              'username or password and see **every account**. Send a username and password (**Authorize** above, or',
              '`curl -u alex ...`) to see only that person\'s accounts. A person\'s own page (`/u/<username>/docs/`)',
              'still uses their sign-in.',
            ]
          : signIn
          ? [
              '',
              '**Sign-in is on.** Every call sees only the accounts of the person asking. This description and the',
              'page are open on this PC; the calls are not. On your own page (`/u/<username>/docs/`) they use your',
              'sign-in. On `/docs/` click **Authorize** above and enter your dashboard username and password',
              '(HTTP Basic), as a script does (`curl -u alex ...`).',
            ]
          : []),
      ].join('\n'),
    },
    servers: [{ url: origin || 'http://localhost:4300', description: 'This dashboard' }],
    tags: [
      { name: 'Notifications', description: 'Saved Tradetron notifications: read, export, import' },
      { name: 'Accounts', description: 'Accounts and their deployments (ids for the other calls)' },
      { name: 'Exports', description: 'The exports folder (save and export-all are under Notifications)' },
      { name: 'Dashboard', description: "Used by the dashboard's own page. The shapes may change." },
    ],
    paths: {
      '/api/accounts': {
        get: {
          tags: ['Accounts'],
          summary: 'Accounts with their deployment ids',
          operationId: 'listAccounts',
          responses: { 200: ok({ type: 'object', properties: { accounts: { type: 'array', items: ref('Account') } } }) },
        },
      },
      '/api/notifications': {
        get: {
          tags: ['Notifications'],
          summary: 'Saved notifications, newest first',
          description: 'Filters combine. With format=csv or jsonl the answer is the file itself; download=1 sends it as an attachment named Account_Strategy_from_to.',
          operationId: 'getNotifications',
          parameters: [
            ...FILTER_PARAMS,
            q('order', 'asc for oldest first', { type: 'string', enum: ['desc', 'asc'], default: 'desc' }),
            q('limit', 'Most rows to return (1 to 200000)', { type: 'integer', default: 10000, minimum: 1, maximum: 200000 }),
            q('offset', 'Rows to skip, for paging', { type: 'integer', default: 0, minimum: 0 }),
            q('format', 'Answer format', { type: 'string', enum: ['json', 'csv', 'jsonl'], default: 'json' }),
            q('download', '1 to send as a file', { type: 'string', enum: ['1'] }),
            q('filename', 'File name for download=1, without extension (default Account_Strategy_from_to)'),
            q('refresh', '1 to ask Tradetron for anything new first (waits up to 45 seconds)', { type: 'string', enum: ['1'] }),
          ],
          responses: {
            200: {
              description: 'The notifications. X-Total-Count has the number that matched.',
              headers: { 'X-Total-Count': { schema: { type: 'integer' }, description: 'Rows that matched, before limit/offset' } },
              content: {
                'application/json': { schema: { type: 'object', properties: { success: { type: 'boolean' }, data: ref('NotificationsResult') } } },
                'text/csv': { schema: { type: 'string' } },
                'application/x-ndjson': { schema: { type: 'string' } },
              },
            },
            ...pick(400, 403, 404),
          },
        },
      },
      '/api/notifications/save': {
        post: {
          tags: ['Notifications'],
          summary: 'Write an export file to the exports folder',
          description: 'Same filters as GET /api/notifications, sent as an object. Never overwrites: adds " (2)" instead.',
          operationId: 'saveNotifications',
          requestBody: {
            required: true,
            content: json(
              {
                type: 'object',
                properties: {
                  filters: { type: 'object', additionalProperties: { type: 'string' }, description: 'Any GET /api/notifications filters' },
                  format: { type: 'string', enum: ['csv', 'json', 'jsonl'], default: 'csv' },
                  filename: { type: 'string', description: 'Without extension; default Account_Strategy_from_to' },
                },
              },
              { filters: { deployment: '1000000101', since: 'today' }, format: 'csv' },
            ),
          },
          responses: {
            201: ok({ type: 'object', properties: { path: { type: 'string' }, file: { type: 'string' }, rows: { type: 'integer' }, total: { type: 'integer' } } }, 'Saved'),
            ...pick(400, 403, 404),
          },
        },
      },
      '/api/notifications/export-all': {
        post: {
          tags: ['Notifications'],
          summary: 'One file per strategy, in a new folder under exports',
          description: 'deployment and strategy filters are ignored: every strategy that has notifications gets its own file.',
          operationId: 'exportAllNotifications',
          requestBody: {
            required: true,
            content: json(
              {
                type: 'object',
                properties: {
                  filters: { type: 'object', additionalProperties: { type: 'string' } },
                  format: { type: 'string', enum: ['csv', 'json', 'jsonl'], default: 'csv' },
                },
              },
              { filters: { market: 'US', since: '24h' }, format: 'csv' },
            ),
          },
          responses: {
            201: ok(ref('ExportAllResult'), 'Files written'),
            200: ok(ref('ExportAllResult'), 'Nothing matched (folder is null)'),
            ...pick(400, 403),
          },
        },
      },
      '/api/notifications/import': {
        post: {
          tags: ['Notifications'],
          summary: "Import a strategy's log copied from tradetron.tech",
          description: [
            "The Developer API only sends status changes. The website's log also has the Entry, Exit, Repair Once and",
            'Tranching lines. Copy the Response of the `notifications` request (F12 → Network) and send it as `data`,',
            'either as text or as the JSON itself. Lines already saved are skipped, so importing again is safe.',
            '',
            "Also accepts a Developer API answer, a plain list, or this dashboard's own JSON export. Up to 50 MB.",
          ].join('\n'),
          operationId: 'importNotifications',
          requestBody: {
            required: true,
            content: json(
              {
                type: 'object',
                required: ['deployment', 'data'],
                properties: {
                  deployment: { type: 'string', description: 'Deployment id or exact strategy name the log belongs to' },
                  data: { description: 'The pasted text, or the parsed answer', oneOf: [{ type: 'string' }, { type: 'object' }, { type: 'array' }] },
                },
              },
              { deployment: '1000000101', data: websiteExample },
            ),
          },
          responses: {
            201: ok(ref('ImportResult'), 'Lines added'),
            200: ok(ref('ImportResult'), 'Nothing new: everything was already saved'),
            413: { description: 'More than 50 MB', content: json(ref('Error')) },
            ...pick(400, 403, 404),
          },
        },
      },
      '/api/exports/open': {
        post: {
          tags: ['Exports'],
          summary: 'Open the exports folder in Explorer on this PC',
          description: 'With path (a file or folder inside exports, as save and export-all return), that item is selected. Nothing outside the exports folder can be opened.',
          operationId: 'openExportsFolder',
          requestBody: {
            required: false,
            content: json({ type: 'object', properties: { path: { type: ['string', 'null'], description: 'A file or folder inside exports' } } }, {}),
          },
          responses: {
            200: ok({ type: 'object', properties: { folder: { type: 'string' }, selected: { type: ['string', 'null'] } } }),
            ...pick(400, 403),
          },
        },
      },
      '/api/state': {
        get: {
          tags: ['Dashboard'],
          summary: 'Everything the dashboard page shows: accounts, deployments, P&L, positions, API usage',
          operationId: 'getState',
          responses: { 200: { description: 'Current state (not in the envelope)', content: json({ type: 'object' }) } },
        },
      },
      '/api/accounts/{accountId}/state': {
        get: {
          tags: ['Dashboard'],
          summary: 'The same as /api/state, for one account only (only that account is refreshed if it is due)',
          operationId: 'getAccountState',
          parameters: [{ name: 'accountId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'State of that account (not in the envelope)', content: json({ type: 'object' }) }, 404: { description: 'No such account' } },
        },
      },
      '/api/accounts/{accountId}/refresh': {
        post: {
          tags: ['Dashboard'],
          summary: "Read this account's list of strategies (a newly deployed one appears) and positions again, and no other account",
          operationId: 'refreshAccount',
          parameters: [{ name: 'accountId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 202: { description: 'Queued', content: json({ type: 'object' }) }, 404: { description: 'No such account' } },
        },
      },
      '/api/accounts/{accountId}/deployments/{deploymentId}/refresh': {
        post: {
          tags: ['Dashboard'],
          summary: "Read one strategy's positions again, and nothing else",
          operationId: 'refreshDeployment',
          parameters: [
            { name: 'accountId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'deploymentId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { 202: { description: 'Queued', content: json({ type: 'object' }) }, 404: { description: 'No such account or strategy' } },
        },
      },
      '/api/positions/dates': {
        get: {
          tags: ['Dashboard'],
          summary: 'The dates for which positions are saved on this computer (newest first)',
          operationId: 'getPositionDates',
          responses: { 200: { description: 'Dates (not in the envelope)', content: json({ type: 'object', properties: { dates: { type: 'array', items: { type: 'string' } } } }) } },
        },
      },
      '/api/positions': {
        get: {
          tags: ['Dashboard'],
          summary: "The positions saved on a date, with each strategy's last values of that day (Tradetron no longer lists closed positions of an earlier day)",
          operationId: 'getSavedPositions',
          parameters: [{ name: 'date', in: 'query', required: true, schema: { type: 'string', example: '2026-12-14' }, description: 'YYYY-MM-DD' }],
          responses: { 200: { description: 'Accounts with their saved strategies and positions (not in the envelope)', content: json({ type: 'object' }) }, 400: { description: 'No valid date' } },
        },
      },
      '/api/reports': {
        get: {
          tags: ['Dashboard'],
          summary: 'The daily P&L of every saved day, per account and strategy: what the Reports tab is worked out from',
          operationId: 'getReports',
          responses: { 200: { description: 'Accounts, their deployments and days as [date, pnl, capital] (not in the envelope)', content: json({ type: 'object' }) } },
        },
      },
      '/api/reports/import': {
        post: {
          tags: ['Dashboard'],
          summary: 'Import past daily P&L from a CSV or cells copied from a sheet (not on a server)',
          operationId: 'importReports',
          requestBody: {
            required: true,
            content: json({ type: 'object', properties: { text: { type: 'string' }, account: { type: 'string' }, dryRun: { type: 'boolean' } } }, { text: 'Date,Account,Strategy,P&L,Capital\n2026-11-02,My account,My strategy,1250,200000', dryRun: true }),
          },
          responses: { 200: { description: 'What was (or with dryRun would be) imported, and the rows that could not be' }, 400: { description: 'No usable columns or rows' } },
        },
      },
      '/api/reports/import/remove': {
        post: {
          tags: ['Dashboard'],
          summary: 'Take every imported day out again (not on a server)',
          operationId: 'removeImportedReports',
          requestBody: { required: false, content: json({ type: 'object' }) },
          responses: { 200: { description: 'How many rows were removed' } },
        },
      },
      '/api/publish': {
        post: {
          tags: ['Dashboard'],
          summary: 'Copy the saved P&L, positions and orders to Supabase for the website (only what changed). This PC only.',
          operationId: 'publishSavedData',
          requestBody: { required: false, content: json({ type: 'object' }) },
          responses: { 200: { description: 'How many files were sent' }, 400: { description: 'Publishing is not set up' } },
        },
      },
      '/api/connect/{accountId}/{action}': {
        post: {
          tags: ['Dashboard'],
          summary: 'Connect an account to Tradetron for order history (start), read it now (sync) or forget the sign-in (disconnect). This PC only.',
          operationId: 'connectAccount',
          parameters: [
            { name: 'accountId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'action', in: 'path', required: true, schema: { type: 'string', enum: ['start', 'sync', 'disconnect'] } },
          ],
          requestBody: { required: false, content: json({ type: 'object' }) },
          responses: { 200: { description: 'The sign-in address (start), or the state of the connection' }, 404: { description: 'This account cannot be connected' } },
        },
      },
      '/api/history': {
        get: {
          tags: ['Dashboard'],
          summary: "Today's P&L history used for the chart",
          operationId: 'getHistory',
          responses: { 200: { description: 'History (not in the envelope)', content: json({ type: 'object' }) } },
        },
      },
      '/api/refresh': {
        post: {
          tags: ['Dashboard'],
          summary: 'Ask the dashboard to read from Tradetron sooner (still within the API limits)',
          operationId: 'requestRefresh',
          requestBody: {
            required: false,
            content: json({ type: 'object', properties: { accountId: { type: 'string' }, deploymentId: { type: 'string' } } }, { accountId: 'acmeboost02' }),
          },
          responses: { 202: { description: 'Queued', content: json({ type: 'object', properties: { queued: { type: 'integer' } } }) }, ...pick(403) },
        },
      },
      '/api/raw': {
        get: {
          tags: ['Dashboard'],
          summary: 'The last answer Tradetron gave, as received (for checking a number)',
          operationId: 'getRaw',
          parameters: [
            { name: 'account', in: 'query', required: true, schema: { type: 'string' }, description: 'Account id' },
            q('deployment', 'Deployment id for its positions; leave out for the deployment list'),
          ],
          responses: { 200: { description: "Tradetron's answer", content: json({ type: 'object' }) }, 404: { description: 'Nothing fetched yet', content: json({ type: 'object' }) } },
        },
      },
    },
    components: {
      securitySchemes: {
        basicAuth: { type: 'http', scheme: 'basic', description: 'Your dashboard username and password (only when sign-in is on)' },
      },
      schemas: {
        Error: { type: 'object', properties: { success: { type: 'boolean', const: false }, error: { type: 'string' } }, example: { success: false, error: 'market must be IN or US' } },
        Notification: notification,
        NotificationsResult: {
          type: 'object',
          properties: {
            count: { type: 'integer', description: 'Rows in this answer' },
            total: { type: 'integer', description: 'Rows that matched' },
            truncated: { type: 'boolean' },
            timezone: { type: 'string' },
            default_filename: { type: 'string', description: 'Account_Strategy_from_to' },
            account_label: { type: 'string' },
            export_range: { type: 'object', properties: { from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' } } },
            first_at: { type: ['string', 'null'], format: 'date-time' },
            last_at: { type: ['string', 'null'], format: 'date-time' },
            filters: { type: 'object' },
            facets: { type: 'object', description: 'Counts per module, category and sub_category' },
            collection: { type: 'array', items: { type: 'object' }, description: 'Per account: last fetch time and any error' },
            notifications: { type: 'array', items: ref('Notification') },
          },
        },
        Account: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            market: { type: ['string', 'null'] },
            status: { type: 'string' },
            error: { type: ['string', 'null'] },
            notifications: { type: 'object' },
            deployments: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  type: { type: 'string' },
                  status: { type: 'string' },
                  broker: { type: 'string' },
                  currency: { type: 'string' },
                  market: { type: ['string', 'null'] },
                  is_paper: { type: 'boolean' },
                },
              },
            },
            seen_before: { type: 'array', items: { type: 'object' }, description: "Deployments seen earlier under the other region that Tradetron doesn't list now (made by someone else, or a key without creator:read)" },
          },
        },
        ExportAllResult: {
          type: 'object',
          properties: {
            folder: { type: ['string', 'null'] },
            files: {
              type: 'array',
              items: { type: 'object', properties: { file: { type: 'string' }, account: { type: 'string' }, deployment_id: {}, strategy: { type: 'string' }, rows: { type: 'integer' } } },
            },
            total: { type: 'integer' },
            export_range: { type: 'object' },
          },
        },
        ImportResult: {
          type: 'object',
          properties: {
            account_id: { type: 'string' },
            account_name: { type: 'string' },
            deployment_id: {},
            deployment_name: { type: ['string', 'null'] },
            market: { type: ['string', 'null'] },
            received: { type: 'integer', description: 'Lines read from data' },
            added: { type: 'integer', description: 'New lines saved' },
            already_saved: { type: 'integer' },
            other_strategy: { type: 'integer', description: 'Lines that named another deployment and were left out' },
            skipped: { type: 'integer', description: 'Entries that could not be read' },
            added_by_type: { type: 'object', additionalProperties: { type: 'integer' }, example: { Tranching: 41, 'Condition values': 41, 'Repair Once': 15, Entry: 13, Exit: 13 } },
            first_at: { type: 'string', format: 'date-time' },
            last_at: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
  };
  // the sign-in calls, for scripts that want a cookie rather than sending the password each time
  spec.paths['/api/status'] = {
    get: {
      tags: ['Dashboard'],
      summary: 'Is the dashboard running, and is sign-in on (no names, no amounts; open to everyone)',
      operationId: 'getStatus',
      security: [],
      responses: { 200: { description: 'Status (not in the envelope)', content: json({ type: 'object' }) } },
    },
  };
  if (signIn) {
    spec.security = [{ basicAuth: [] }, {}];
    spec.paths['/api/login'] = {
      post: {
        tags: ['Dashboard'],
        summary: 'Sign in (the page does this); sets the sign-in cookie for /u/<username>/',
        operationId: 'login',
        security: [],
        requestBody: {
          required: true,
          content: json({
            type: 'object',
            required: ['password'],
            properties: {
              username: { type: 'string', description: 'Needed only when not called under /u/<username>/' },
              password: { type: 'string', format: 'password' },
              remember: { type: 'boolean', description: 'Stay signed in for 30 days (else 12 hours, or until the browser closes)' },
            },
          }),
        },
        responses: {
          200: ok({ type: 'object', properties: { username: { type: 'string' }, page: { type: 'string', example: '/u/alex/' } } }),
          401: { description: 'Wrong username or password', content: json(ref('Error')) },
          409: { description: 'No password set for this username yet', content: json(ref('Error')) },
          429: { description: 'Too many wrong passwords: wait a minute', content: json(ref('Error')) },
        },
      },
    };
    spec.paths['/api/logout'] = {
      post: {
        tags: ['Dashboard'],
        summary: 'Sign out of this page',
        operationId: 'logout',
        security: [],
        responses: { 200: ok({ type: 'object', properties: { signed_out: { type: 'boolean' } } }) },
      },
    };
    for (const p of Object.values(spec.paths)) {
      for (const op of Object.values(p)) {
        if (!op.security) op.responses[401] ??= { description: 'Not signed in, or wrong username or password', content: json(ref('Error')) };
      }
    }
  }
  return spec;
}
