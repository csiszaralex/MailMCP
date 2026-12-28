import { DISPLAY_NAME_MAX_CHARS, NAME_MAX_CHARS } from '../../config/names.js';
import { DESCRIPTION_MAX_CHARS } from '../../config/schema.js';
import { MAX_DAYS, MAX_VALUE_LENGTH } from '../../filter/rule.js';
import type { hu } from './hu.js';

const list = (xs: readonly string[]): string =>
  xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.slice(-1).join('')}`;

const count = (n: number, word: string): string => `${String(n)} ${word}${n === 1 ? '' : 's'}`;

const ago = (minutes: number): string => {
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${String(minutes)} min ago`;
  if (minutes < 1440) return `${String(Math.round(minutes / 60))} h ago`;
  if (minutes < 2880) return 'yesterday';
  return `${String(Math.round(minutes / 1440))} days ago`;
};

const name = `Enter a display name, ${String(DISPLAY_NAME_MAX_CHARS)} characters at most.`;

export const en: typeof hu = {
  levels: ['None', 'Read', 'Draft', 'Send'],
  does: [
    'Cannot reach this account',
    'Search and read mail',
    'Also write drafts, label, move, trash and mark spam',
    'Also send, reply and forward',
  ],
  ago,
  lastUsed: (minutes) => `used ${minutes < 60 ? 'in the last hour' : ago(minutes)}`,

  switchLanguage: 'Váltás magyarra',
  theme: 'Dark theme',
  themeTip: 'Light or dark theme',
  signOut: 'Sign out',
  close: 'Close message',
  undo: 'Undo',
  cancel: 'Cancel',
  edit: 'Edit',

  signIn: 'Sign in',
  password: 'Password',
  code: 'Authenticator code',
  codeTip: '6 digits',
  signInFailed: 'Invalid password or code.',
  signInBlocked: (seconds) =>
    `Too many failed sign-ins. Try again in ${
      seconds < 60 ? count(seconds, 'second') : count(Math.ceil(seconds / 60), 'minute')
    }.`,

  access: 'Access',
  addAccount: 'Add account',
  newEndpoint: 'New endpoint',
  legend: 'Key',
  legendHeld: 'Set to Send, but the account limit allows only Draft',
  accounts: 'Accounts',
  endpoints: 'Endpoints',
  clients: 'Signed-in clients',
  notConnected: 'not connected',
  editAccount: (account) => `Edit account ${account}`,
  editEndpoint: (endpoint) => `Edit endpoint ${endpoint}`,
  limit: 'Account limit',
  limitRow: 'No endpoint may do more than this with the account. Change it here.',
  limitAria: (account, level) => `Limit of account ${account}: ${level}. Change`,
  asks: 'asks before sending',
  limitMenu: (account) => `Limit of ${account}`,
  limitMenuLead: 'This applies to the account, not to one endpoint.',
  changesWith: (endpoints) => `These endpoints change too: ${list(endpoints)}`,
  limitMenuNote:
    'Endpoints remember their own setting. Raise the limit again and they get it back.',
  everything: 'All accounts',
  everythingHint: 'Built-in endpoint. The account limits always apply to it.',
  everythingAria: (account, level) => `${account}: ${level}, same as the account limit`,
  cellAria: (endpoint, account, state) => `${endpoint} on ${account}: ${state}. Change`,
  noAccess: 'no access',
  heldState: (now, own) => `${now}, set to ${own} but held by the account limit`,
  heldOption: (level) => `The account limit allows only ${level} for now`,
  menuTitle: (endpoint, account) => `${endpoint} on ${account}`,
  live: (clients) => `Signed in: ${list(clients)}. A change applies at once.`,
  reachesNothing: 'Reaches no account',
  revoke: 'Revoke',
  revokeAria: (client, path) => `Revoke ${client} on ${path}`,
  revokeTitle: (client) => `Revoke ${client}?`,
  revokeText: (path) =>
    `It loses access to ${path} at once. It can use the endpoint again only after a new sign-in.`,
  copyAria: (url) => `Copy the URL ${url}`,
  copyTip: 'Copy the URL',
  copyUrl: 'Copy URL',
  copyFailed: 'The browser did not allow copying. Select the URL and copy it by hand.',
  emptyTitle: 'No account yet',
  emptyText: 'Add a mailbox first. The built-in /mcp endpoint reaches it straight away.',
  missingTitle: 'Nothing here',
  missingText: 'It may have been deleted.',
  back: 'Back to access',

  nothingSaved: 'Nothing was saved.',
  unsaved: 'There are unsaved changes.',
  changedHere: 'Changed, not saved',
  save: 'Save changes',
  leaveTitle: 'Discard the unsaved changes?',
  leaveText: 'If you go on, what you changed on this page is lost.',
  leave: 'Discard and go on',
  stay: 'Stay here',

  connection: 'Connection',
  kind: 'Kind',
  gmail: 'Gmail',
  server: 'Another server',
  gmailHint: 'For Google Workspace accounts too.',
  address: 'Email address',
  addressHint:
    'Mail goes out from this address, and the AI sees it. It is also the login name unless you give another one.',
  host: (protocol) => `${protocol} host`,
  port: 'Port',
  user: 'User name',
  userHint: 'Leave empty when it is the same as the email address.',
  appPassword: 'App password',
  pwNew:
    'Stored encrypted, it cannot be viewed later. For Gmail, create one on the App passwords page of your Google Account.',
  pwKeep: 'One is saved. Leave this empty to keep it.',
  pwAgain: 'The connection details changed, so enter the password again.',
  pwPending:
    'The server remembers the password you just typed for 5 minutes. Until then you only need to type it again if you change the connection details. It is not shown here.',
  pwForgotten:
    'The password you typed is no longer remembered. Type it again, or leave it blank to keep the one saved before.',
  pwForgottenNew: 'The password you typed is no longer remembered, so type it again.',
  authMethod: 'Sign-in method',
  authGoogle: 'Google sign-in',
  authPassword: 'App password',
  authGoogleHint:
    "You sign in on Google's page when you save. The server never sees your password.",
  googleGo: 'Sign in with Google',
  signInAgain: 'Sign in again',
  signInNeeded: 'sign-in needed',
  signInNeededText:
    'Google ended the access, for example after a password change or because it was revoked. Sign in again, the settings stay.',
  googleOther: (got, expected) =>
    `You signed in with another Google account (${got}). This account needs ${expected}.`,
  googleScope:
    "You did not allow access to your mail. Sign in again and leave it ticked on Google's page.",
  googleDenied: 'The Google sign-in was interrupted, nothing was saved.',
  googleExpired: 'The Google sign-in took too long. Start it again.',
  googleFailed: 'Google did not accept the sign-in now. Try again later.',
  googleNoLasting: 'Google gave no lasting access, so nothing was saved. Sign in again.',
  googleNoAnswer: 'Google or the mail server did not answer.',
  googleClient:
    'Google refused the client of this server. Check the redirect address set in Google Cloud and the two Google variables of the server.',
  googleNotSet:
    'The Google client is not set up on this server, so this account cannot reach its mail now.',
  googleRevoke: 'The access given at Google stays. You can revoke it here:',
  googleContinue: 'Continue',
  stTested: (when) => `tested ${when}`,
  stUntested: 'not tested yet',
  stStale: 'changed since the last test',
  stAsk: 'asks before sending',
  stLimit: (level) => `At most ${level}`,
  stFilter: 'with a filter',
  stNoFilter: 'no filter',
  stBadFilter: 'the filter cannot be read',
  stNoPurpose: 'no purpose given',
  testOk: (when) => `Reading and sending both work. Tested ${when}.`,
  testNever: 'Not tested yet.',
  testStale: 'Changed since the last test. Saving tests it again.',
  testBad: (why, when) => `${why} Tested ${when}.`,
  test: 'Test connection',
  why: {
    rejected: 'The mail server refused the sign-in. Check the address and the app password.',
    unreachable: (host) =>
      host === null
        ? 'The mail server does not answer. Check the server name and the port.'
        : `The server ${host} does not answer. Check its name and the port.`,
    limited:
      'This server refused too many sign-ins with this user name, so none was tried now. Try again in 15 minutes.',
  },
  saveAnyway: 'Save anyway',
  anywayText: 'You can still save it. The account shows as not connected until a test passes.',

  forAi: 'What the AI sees',
  displayName: 'Display name',
  accountNameHint:
    'This is the name you see here. The AI gets it too, so it understands when you call the account by this name.',
  aiId: 'Id for the AI',
  aiIdHint:
    'The AI uses this short name in its tool calls. You can change it any time, sign-ins stay.',
  allowed: 'Only letters, digits and dashes. Accents and capitals are converted.',
  purpose: 'What is the account for?',
  purposeHint: 'One line. It helps the AI pick the right account.',
  signature: 'Signature',
  accessSection: 'Access',
  limitLead: 'No endpoint may do more than this with the account.',
  ask: 'Always ask before sending',
  askHint:
    'Clients that support it, such as Claude Code, ask for your approval before every send, reply and forward. It takes effect only after the client refreshes its tool list. In claude.ai the setting of the connector is what counts.',
  del: 'Delete',
  delAccountText: 'It is deleted from MailMCP only. The mailbox and its mail stay.',
  delAccount: 'Delete account',
  delAccountTitle: (account) => `Delete the account ${account}?`,
  delLoses: (endpoints) =>
    `These endpoints stay but no longer reach this account: ${list(endpoints)}.`,
  delEmpty: (endpoints) =>
    `These endpoints will reach no account at all: ${list(endpoints)}. Their clients stay signed in.`,
  delNoEndpoint: 'Only the built-in /mcp endpoint reaches it.',
  delFinal: 'The mail stays on the server. Deleting cannot be undone.',
  addWhat: 'What happens when you add it?',
  addTest:
    'The connection is tested first. If the test fails, you can still decide to add the account.',
  addMcp: '/mcp reaches it at once,',
  addMcpTail: 'up to the limit you choose.',
  addLive: (clients) => `Signed in there: ${list(clients)}.`,
  addOthers: 'Other endpoints reach it only after you give them access.',
  testAndAdd: 'Test and add account',

  url: 'URL',
  slugNewHint: 'You can change it as long as no client is signed in.',
  slugFree: 'No client is signed in, so you can change it.',
  slugLocked: 'The sign-ins are bound to this URL. Once you revoke the clients, you can change it.',
  slugMoved:
    'The old URL stops working. Where you already set it up as a connector, you have to replace it with the new one.',
  reach: 'Accounts it can reach',
  heldNote: (account, level) =>
    `The limit of ${account} allows only ${level} for now. Raise the limit and this setting takes effect.`,
  accountFilterNote: "The account's own filter applies too.",
  chooseLevel: 'Choose what this endpoint may do with each account.',
  create: 'Create endpoint',
  appliesTo: (clients) => `After saving it applies to ${list(clients)} at once.`,
  nextTitle: 'What happens next?',
  next1:
    'Copy the URL into your client as a remote MCP server or connector, then sign in from there.',
  next2:
    'The endpoint reaches only the accounts you choose. Accounts you add later need access separately.',
  noClients: 'None yet. Give the URL to a client and sign in from there.',
  delEndpointText: 'The accounts stay.',
  delEndpoint: 'Delete endpoint',
  delEndpointTitle: (endpoint) => `Delete the endpoint ${endpoint}?`,
  delEndpointStops: (path) => `This URL stops working at once: ${path}.`,
  delEndpointOut: (clients) => `Signed out: ${list(clients)}.`,
  delEndpointNoOut: 'No client is signed in.',
  delEndpointFinal: 'The accounts stay. Deleting cannot be undone.',

  filter: 'Mail filter',
  filterAdd: 'Add filter',
  filterEdit: 'Edit filter',
  filterAccountLead: 'Applies on every endpoint, /mcp too. An endpoint can narrow it further.',
  filterAiReads: 'The AI reads what you write here.',
  filterReady: 'The filter is ready.',
  filterPreparing: (percent) =>
    `The filter is being prepared (${String(percent)}%). Until then searching does not work on this account.`,
  filterFailed:
    'The filter could not be prepared, so searching does not work on this account. The server will try again.',
  filterUnreadable:
    'The saved filter cannot be read, so this account cannot be reached here now. Write it again.',
  filterBroken: 'broken filter',
  filterNeedsGmail:
    'A filter on folders works for this account only when its type is Gmail. Until you fix it, the mail of this account cannot be reached here.',
  filterRewrite: 'Rewrite filter',
  filterKept: 'The filter stays, and applies again once you give access.',
  filterNoJs: 'Editing the filter needs JavaScript.',
  filterNoPreview:
    'The summary cannot be updated now. The server checks the filter when you save, too.',
  filterOf: (endpoint, account) => `Filter of ${endpoint} on ${account}`,
  filterOfAccount: (account) => `Own filter of ${account}`,
  show: 'Show only what matches',
  hide: 'Hide what matches',
  filterStar:
    '* stands for any number of characters: *@example.com is every address of the domain.',
  filterValues:
    'Separate several values with commas: one that fits is enough, and with a “not” relation none may fit.',
  filterGroup: 'Drag a condition by its handle onto another one to make a group of them.',
  filterAddress: 'For senders and recipients only the email address counts, not the name.',
  filterImap: 'Only a label that the Gmail settings show in IMAP can be used.',
  filterDrafts:
    'A draft written on this endpoint stays visible here, whatever the filter says. Another endpoint sees it only if the filters let it through there.',
  filterDraftsAccount:
    'Whatever the filter says, a draft stays visible on the endpoint where it was written. Another endpoint sees it only if the filters let it through there.',
  newDrafts:
    'Except drafts written here: this endpoint still reaches them, only searching does not find them.',
  newDraftsAccount:
    'Except drafts on the endpoint where they were written: they can still be reached there, only searching does not find them.',
  addCondition: 'Condition',
  addConditionAria: 'Add condition',
  removeCondition: 'Remove condition',
  removeGroup: 'Remove group',
  joinAria: 'Between the lines',
  moveCondition:
    'Move: drag, or use the arrow keys (up and down: move, right: into a group, left: out of the group)',
  summary: 'In one sentence',
  preset: 'Hide the last 7 days, because of sign-in codes',
  fieldAria: 'What to look at',
  relAria: 'Relation',
  valueAria: 'Value',
  daysAria: 'Number of days',
  days: 'days',
  fields: {
    from: 'From',
    to: 'To or Cc',
    subject: 'Subject',
    attach: 'Attachment',
    date: 'Date',
  },
  labelName: { gmail: 'Label', server: 'Folder' },
  rels: {
    is: 'is',
    isnot: 'is not',
    has: 'contains',
    hasnot: 'does not contain',
    yes: 'has one',
    no: 'has none',
    older: 'older than',
    newer: 'newer than',
  },
  placeholders: {
    from: 'ann@example.com, *@example.com',
    to: 'me@example.com, *@example.com',
    subject: 'invoice, receipt',
    label: 'Invoices, Work/Clients',
  },
  pickLabel: 'Choose from the list',
  missingName: 'Missing',
  noList: 'The list cannot be fetched now, so type the exact name.',
  gone: (noun) =>
    `This ${noun} no longer exists. Until you fix this, the mail of the account cannot be reached here.`,
  noMatch: (noun) => `No ${noun} matches this now.`,
  nearlyAll:
    'This hides almost every mail: it is enough if one of the negative conditions is true. You probably mean “and” between them.',
  words: {
    and: 'and',
    or: 'or',
    missing: '?',
    quote: (x) => `“${x}”`,
    from: {
      has: (x) => `the sender’s address contains ${x}`,
      hasnot: (x) => `the sender’s address does not contain ${x}`,
      is: (x) => `from ${x}`,
      isnot: (x) => `not from ${x}`,
    },
    to: {
      has: (x) => `a to/cc address contains ${x}`,
      hasnot: (x) => `no to/cc address contains ${x}`,
      is: (x) => `to/cc ${x}`,
      isnot: (x) => `not to/cc ${x}`,
    },
    subject: {
      has: (x) => `the subject contains ${x}`,
      hasnot: (x) => `the subject does not contain ${x}`,
      is: (x) => `the subject is ${x}`,
      isnot: (x) => `the subject is not ${x}`,
    },
    labels: {
      gmail: {
        has: (x) => `a label contains ${x}`,
        hasnot: (x) => `no label contains ${x}`,
        is: (x) => `labelled ${x}`,
        isnot: (x) => `not labelled ${x}`,
      },
      server: {
        has: (x) => `the folder name contains ${x}`,
        hasnot: (x) => `the folder name does not contain ${x}`,
        is: (x) => `in the folder ${x}`,
        isnot: (x) => `not in the folder ${x}`,
      },
    },
    noun: { gmail: 'label', server: 'folder' },
    attach: { yes: 'has an attachment', no: 'has no attachment' },
    date: {
      older: (days) => `older than ${days} ${days === '1' ? 'day' : 'days'}`,
      newer: (days) => `newer than ${days} ${days === '1' ? 'day' : 'days'}`,
    },
    group: { and: 'all of these:', or: 'at least one of these:' },
    only: 'Only this is visible:',
    butNot: 'Hidden even then:',
    allBut: 'Everything is visible except:',
    neither: 'Every mail is visible.',
  },
  eAddrList: 'Enter an address, or remove this line.',
  eAddrOdd: (x) => `“${x}” is not a full address. Put a * where anything may stand.`,
  eAddrDomain: (domain) => `For every address of the domain write this: *@${domain}`,
  eOnlyStar: 'A * alone fits everything. Write something next to it, or remove this line.',
  eTextList: 'Enter a value, or remove this line.',
  eDays: `Enter a number of days from 1 to ${String(MAX_DAYS)}.`,
  eLong: `This is too long, ${String(MAX_VALUE_LENGTH)} characters at most.`,
  eMany: (most) => `At most ${String(most)} conditions fit here.`,
  eBroken: 'The filter arrived damaged. The saved one is shown.',

  errors: {
    invalid: {
      name,
      id: `Enter an id with lowercase letters, digits and dashes, ${String(NAME_MAX_CHARS)} at most.`,
      address: 'Enter a full email address.',
      username: 'Keep the user name on one line.',
      imapHost: 'Enter the IMAP host.',
      imapPort: 'Enter a port from 1 to 65535.',
      smtpHost: 'Enter the SMTP host.',
      smtpPort: 'Enter a port from 1 to 65535.',
      description: `Keep the purpose on one line, ${String(DESCRIPTION_MAX_CHARS)} characters at most.`,
      signature: 'This signature cannot be saved.',
      limit: 'Choose a limit.',
      filter: 'This filter cannot be saved as it is.',
      slug: `The end of the URL takes lowercase letters, digits and dashes, ${String(NAME_MAX_CHARS)} at most.`,
      key: 'This does not exist any more. It may have been deleted.',
      endpointKey: 'This endpoint does not exist any more. It may have been deleted.',
      accountKey: 'This account does not exist any more. It may have been deleted.',
    },
    taken: {
      name: 'Another account has this display name.',
      id: 'Another account has this id.',
      slug: 'This URL is taken.',
    },
    locked: {
      slug: (clients) =>
        `The URL cannot change now, because a client is signed in: ${list(clients)}.`,
    },
    required: { password: 'Enter the app password.' },
    password_again: {
      password: 'The connection details changed, so enter the app password again.',
    },
    stale: {
      key: 'It changed in the meantime. This page now shows the current values, so make your change again.',
    },
  },

  tSaved: (what) => `${what} is saved.`,
  tLimitNow: (level) => `New limit: ${level}.`,
  tAdded: (account) => `${account} is added. /mcp reaches it now, other endpoints do not yet.`,
  tAnyway: (account) => `${account} is saved, but not connected.`,
  tEndpointSaved: (endpoint, clients) =>
    `${endpoint} is saved.${clients.length ? ` It already applies to ${list(clients)}.` : ''}`,
  tMoved: (path) => `New URL: ${path}. Replace the old one in your connectors.`,
  tCreated: (endpoint) => `${endpoint} is created. Copy its URL into your client.`,
  tUndoRefused: 'It changed in the meantime, so it was not undone.',
  tRevoked: (client, path) => `${client} is signed out of ${path}.`,
  tTestOk: (account) => `${account}: reading and sending both work.`,
  tTestBad: (account, why) => `${account}: ${why}`,
  tTestMoved: (account) =>
    `${account}: the connection changed in the meantime, so the result of this test was not saved. Test it again.`,
  tLimit: (account, level, endpoints) =>
    `New limit of ${account}: ${level}. It affects ${count(endpoints, 'endpoint')}.`,
  tDeletedAccount: (account) => `${account} is deleted.`,
  tDeletedEndpoint: (endpoint, clients) =>
    `${endpoint} is deleted.${
      clients.length ? ` ${list(clients)} ${clients.length === 1 ? 'is' : 'are'} signed out.` : ''
    }`,
  tAccess: (endpoint, account, level) => `${endpoint} now has ${level} on ${account}.`,
  tHeld: (endpoint, account, own, now) =>
    `${endpoint} is set to ${own} on ${account}, the account limit allows ${now}.`,
  tNone: (endpoint, account) => `${endpoint} no longer reaches ${account}.`,
  tNothing: (endpoint) => `${endpoint} now reaches no account.`,
  tApplies: (clients) => `It already applies to ${list(clients)}.`,
};
