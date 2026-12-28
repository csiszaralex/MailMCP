import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { CredentialChecker } from '../auth/credentials.js';
import type { Clock, TokenService } from '../auth/tokens.js';
import {
  accountRevision,
  endpointRevision,
  normalizeAccount,
  type AccountInput,
  type FieldError,
  type Registry,
} from '../config/registry.js';
import { effectiveLevel } from '../config/levels.js';
import type { FilterIndex, IndexState } from '../filter/index-builder.js';
import type { SeenLabels } from '../filter/seen-labels.js';
import { isEmptyRule } from '../filter/rule.js';
import { GoogleError, sameMailbox, type GoogleSignIn } from '../google/oauth.js';
import { BUILT_IN_ENDPOINT_KEY, type Endpoint } from '../config/snapshot.js';
import type { AccessLevel, AuthMethod, CredentialLookup, Secret } from '../config/types.js';
import { html } from '../html.js';
import { clientIp } from '../http/client-ip.js';
import type { Fields } from '../http/form-body.js';
import { errorClass, type HttpErrorLogger } from '../log.js';
import { testSaved, type ConnectionTester, type TestOutcome } from '../mail/connection-test.js';
import type { AccountRow, StoredFilter } from '../store/config-store.js';
import {
  accountToTest,
  byFormField,
  connectionOf,
  inputOf,
  NEW_ACCOUNT,
  readValues,
  sameValues,
  signsInWithGoogle,
  testRecord,
  valuesOf,
  whyNot,
  type AccountValues,
} from './account-form.js';
import { clientName } from './client-names.js';
import { filterNotes, filterProblem, readFilter } from './filter-form.js';
import { formLimit, formParser, localPath } from './forms.js';
import {
  CALLBACK_PATH,
  googleErrorText,
  type GoogleSignInClient,
  type SignInTarget,
} from './google-sign-in.js';
import type { LabelLister } from './labels.js';
import {
  describeChange,
  levelOf,
  movedByLimit,
  parseLevel,
  rankOf,
  signedIn,
  writeLevel,
  type LevelTarget,
} from './level-changes.js';
import type { AdminGoogleRecord, AdminLogger } from './log.js';
import { accountPage, type AccountView } from './pages/account.js';
import { endpointPage, filterField, readEndpoint, type EndpointView } from './pages/endpoint.js';
import { googleCallbackPage } from './pages/google-callback.js';
import { layout, type Flash, type PageContext } from './pages/layout.js';
import { overviewPage } from './pages/overview.js';
import { errorTexts } from './pages/parts.js';
import { signInPage, type SignInError } from './pages/sign-in.js';
import { AdminCookies, requestRules, securityHeaders, type PageSecurity } from './security.js';
import { SessionStore, type Session } from './session.js';
import { languageFrom, texts } from './texts/index.js';

export interface AdminDeps {
  /** MAILMCP_ADMIN_URL: the only accepted Host, and the only accepted Origin of a POST. */
  adminUrl: URL;
  /** The one of the admin surface. */
  credentials: CredentialChecker;
  clock: Clock;
  registry: Registry;
  tokens: TokenService;
  tester: Pick<ConnectionTester, 'test'>;
  /** The mail layer's own, for testing what is saved. */
  credentialFor: CredentialLookup;
  /** Undefined if Google sign-in is not set up (D76): then no page offers it. */
  google: GoogleSignInClient | undefined;
  filterIndex: Pick<FilterIndex, 'state'>;
  labelsOf: LabelLister;
  seenLabels: Pick<SeenLabels, 'of'>;
  behindProxy: boolean;
  /** The connection's peer address; injected so tests need no real Node server. */
  remoteAddress: (c: Context) => string | undefined;
  log: AdminLogger;
  /** Gets the class of every error no route handled. */
  logError: HttpErrorLogger;
}

interface AdminEnv {
  Variables: {
    /** The fields of a POST; empty for a GET. */
    form: Fields;
    page: PageSecurity;
    /** Both are set by the session check: read them only in the routes after it. */
    session: Session;
    sessionId: string;
  };
}

type AdminContext = Context<AdminEnv>;

const SIGN_IN_PATH = '/sign-in';
const UNDO_TOKEN_BYTES = 16;

/** The only files served, so no path of a request reaches the disk. */
const STATIC_FILES = {
  'site.css': 'text/css; charset=utf-8',
  'site.js': 'text/javascript; charset=utf-8',
  'filter.js': 'text/javascript; charset=utf-8',
  'google-callback.js': 'text/javascript; charset=utf-8',
  'favicon.svg': 'image/svg+xml',
} as const;

function readStatic(name: string): string {
  // Next to this module both in src/ and in dist/, where the build copies the folder.
  return readFileSync(new URL(`./static/${name}`, import.meta.url), 'utf8');
}

function missingPage(ctx: PageContext): string {
  const { t } = ctx;
  return layout(
    ctx,
    t.missingTitle,
    html`<h1>${t.missingTitle}</h1>
      <p>${t.missingText}</p>
      <p><a class="btn" href="/">${t.back}</a></p>`,
  );
}

function themeFrom(cookie: string | undefined): PageContext['theme'] {
  return cookie === 'light' || cookie === 'dark' ? cookie : null;
}

/**
 * The admin interface (D68 to D73), served on its own port. The middlewares run in the order they are
 * added: a route added after the session check needs a session, and its POST has a checked Origin and
 * a parsed form.
 */
export function createAdminApp(deps: AdminDeps): Hono<AdminEnv> {
  const { adminUrl, google, log, registry } = deps;
  const redirectUri = `${adminUrl.origin}${CALLBACK_PATH}`;
  const cookies = new AdminCookies(adminUrl);
  const sessions = new SessionStore(deps.clock);

  const ipOf = (c: Context): string =>
    clientIp(c.req.header('x-forwarded-for'), deps.remoteAddress(c), deps.behindProxy);

  const looksOf = (c: Context): Pick<PageContext, 't' | 'language' | 'theme'> => {
    const language = languageFrom(getCookie(c, 'lang'));
    return { t: texts[language], language, theme: themeFrom(getCookie(c, 'theme')) };
  };
  /** Renders a page in the browser's language and theme. */
  const render = (
    c: Context,
    page: (ctx: PageContext) => string,
    status: ContentfulStatusCode,
    flash: Flash | null,
  ): Response => {
    // Without the query: no page rendered here reads one, and it may hold a code from Google.
    const path = new URL(c.req.url).pathname;
    const ctx: PageContext = { ...looksOf(c), path, flash };
    return c.html(page(ctx), status);
  };
  /** A page for a signed-in browser, with the message that was left for it. */
  const show = (
    c: AdminContext,
    page: (ctx: PageContext) => string,
    status: ContentfulStatusCode = 200,
  ): Response => {
    const { session } = c.var;
    const { flash } = session;
    session.flash = null;
    return render(c, page, status, flash);
  };
  /** The texts of the browser's language, for a message left by a POST. */
  const textsOf = (c: Context) => texts[languageFrom(getCookie(c, 'lang'))];
  const missing = (c: AdminContext): Response => show(c, missingPage, 404);
  const logChange = (action: string, target: string, fields: string[]): void => {
    log({ event: 'admin_change', action, target, fields });
  };
  const logLevel = (verb: 'set' | 'undone', { accountKey, endpointKey }: LevelTarget): void => {
    const field = endpointKey === null ? 'limit' : 'access';
    logChange(`${field}_${verb}`, endpointKey ?? accountKey, [field]);
  };

  /** How far the index of a stored filter is; undefined if there is none that can be read. */
  const filterStateOf = (
    accountKey: string,
    stored: StoredFilter | null | undefined,
  ): IndexState | undefined => {
    const account = registry.current().mailAccounts.get(accountKey);
    const rule = stored?.rule ?? undefined;
    if (account === undefined || rule === undefined || isEmptyRule(rule)) return undefined;
    return deps.filterIndex.state(account, rule);
  };

  /** A change made on the overview, which can be undone. `to` is undefined if it was no level. */
  const changeLevel = (
    c: AdminContext,
    target: LevelTarget,
    to: AccessLevel | null | undefined,
  ): Response => {
    const from = levelOf(registry.current(), target);
    if (from === undefined || to === undefined) return missing(c);
    if (from === to) return c.redirect('/', 303);
    if (!writeLevel(registry, target, to)) return missing(c);

    const token = randomBytes(UNDO_TOKEN_BYTES).toString('base64url');
    c.var.session.undo = { ...target, token, from, to };
    c.var.session.flash = { ...describeChange(textsOf(c), registry, target, from), undo: token };
    logLevel('set', target);
    return c.redirect('/', 303);
  };

  /** The page of one account, or of a new one with key null, over what is stored now. */
  const showAccount = (
    c: AdminContext,
    key: string | null,
    refused: Partial<AccountView> = {},
    status: ContentfulStatusCode = refused.errors === undefined ? 200 : 422,
  ): Response => {
    const snapshot = registry.current();
    const saved = snapshot.accounts.find((account) => account.key === key);
    if (key !== null && saved === undefined) return missing(c);
    const isGoogleSetUp = google !== undefined;
    const fresh: AccountValues = { ...NEW_ACCOUNT, auth: isGoogleSetUp ? 'google' : 'password' };
    const view: AccountView = {
      saved,
      values: saved === undefined ? fresh : valuesOf(saved),
      revision: saved === undefined ? undefined : accountRevision(saved),
      snapshot,
      clients: signedIn(registry.liveGrants(BUILT_IN_ENDPOINT_KEY)),
      google: isGoogleSetUp,
      filterState: saved === undefined ? undefined : filterStateOf(saved.key, saved.filter),
      now: deps.clock(),
      ...refused,
    };
    if (isGoogleSetUp) c.var.page.hasGoogleButton = true;
    return show(c, (ctx) => accountPage(ctx, view), status);
  };
  const accountPath = (key: string | null): string =>
    `/accounts/${key === null ? 'new' : encodeURIComponent(key)}`;
  /** With what a failed Google sign-in left for this page, once. */
  const openAccount = (c: AdminContext, key: string | null): Response => {
    const { draft } = c.var.session;
    if (draft?.accountKey !== key) return showAccount(c, key);
    c.var.session.draft = null;
    return showAccount(c, key, draft.view, 200);
  };

  /**
   * A test takes up to TEST_TIMEOUT_MS. If the browser was signed out by then, nothing is written
   * and no password is held for it.
   */
  const signedOut = (c: AdminContext): boolean => sessions.get(c.var.sessionId) === undefined;

  /** The end of every save of an account: its message, and back to the overview. */
  const leaveSaved = (
    c: AdminContext,
    /** As it was before; undefined for a new one. */
    saved: AccountRow | undefined,
    account: AccountInput,
    key: string,
    outcome: TestOutcome | null,
  ): Response => {
    const { session } = c.var;
    const t = textsOf(c);
    session.held.clear();
    // An older sign-in of this session may have failed meanwhile.
    session.draft = null;
    const changed = saved === undefined ? [`:${key}`] : [];
    let text = saved === undefined ? t.tAdded(account.name) : t.tSaved(account.name);
    if (saved !== undefined && saved.limit !== account.limit) {
      text += ` ${t.tLimitNow(t.levels[rankOf(account.limit)] ?? '')}`;
      const moved = movedByLimit(registry.current(), saved.key, saved.limit, account.limit);
      changed.push(`:${saved.key}`, ...moved.map((endpoint) => `${endpoint.key}:${saved.key}`));
    }
    if (outcome === null) session.flash = { text, changed };
    else if (outcome.result === 'ok') session.flash = { tone: 'ok', text, changed };
    else session.flash = { tone: 'bad', text: t.tAnyway(account.name), changed };
    return c.redirect('/', 303);
  };

  /** Sends the browser to Google. The target must have been checked. */
  const goToGoogle = (
    c: AdminContext,
    client: GoogleSignInClient,
    target: SignInTarget,
  ): Response => {
    const { session } = c.var;
    session.draft = null;
    const { state, codeChallenge } = session.signIn.begin(target);
    const loginHint = target.account.username;
    const url = client.authorizationUrl({ redirectUri, state, codeChallenge, loginHint });
    return c.redirect(url.href, 303);
  };

  /** The browser is back from Google: checks the sign-in (D82), tries it and saves the account. */
  const finishSignIn = async (c: AdminContext, client: GoogleSignInClient): Promise<Response> => {
    const { form, session } = c.var;
    const t = textsOf(c);
    const taken = session.signIn.take(form.state ?? '');
    if (taken === undefined) {
      log({ event: 'google_sign_in_failed', target: null, reason: 'state' });
      session.flash = { tone: 'bad', text: t.googleExpired };
      return c.redirect('/', 303);
    }
    const { target, codeVerifier } = taken;
    const { accountKey, values, account, revision } = target;
    const savedNow = (): AccountRow | undefined =>
      registry.current().accounts.find(({ key }) => key === accountKey);
    const leaveDraft = (view: Partial<AccountView>): Response => {
      session.draft = { accountKey, view };
      return c.redirect(accountPath(accountKey), 303);
    };
    const keepForm = (view: Partial<AccountView>): Response => {
      const saved = savedNow();
      // A plain "sign in again" has no edits to lose.
      const unsaved = saved === undefined || !sameValues(values, valuesOf(saved));
      return leaveDraft({ values, revision, unsaved, ...view });
    };
    const logFailure = (reason: AdminGoogleRecord['reason']): void => {
      log({ event: 'google_sign_in_failed', target: accountKey, reason });
    };
    const fail = (reason: AdminGoogleRecord['reason'], refused: string): Response => {
      logFailure(reason);
      return keepForm({ refused });
    };
    /** Signed out while waiting: there is no session to leave a message in. */
    const abandon = (): Response => {
      logFailure('session');
      return c.redirect(SIGN_IN_PATH, 303);
    };

    if (codeVerifier === undefined) return fail('state', t.googleExpired);
    const { code, error } = form;
    if (code === undefined || error !== undefined) return fail('denied', t.googleDenied);

    let signIn: GoogleSignIn | GoogleError;
    try {
      signIn = await client.exchange({ code, codeVerifier, redirectUri });
    } catch (err) {
      if (!(err instanceof GoogleError)) throw err;
      signIn = err;
    }
    if (signedOut(c)) return abandon();
    if (signIn instanceof GoogleError) {
      return fail(signIn.reason, googleErrorText(t, signIn.reason));
    }
    if (!sameMailbox(signIn.email, account.username)) {
      return fail('other_account', t.googleOther(signIn.email, account.username));
    }

    const tested = accountToTest(account, 'google');
    const { accessToken, refreshToken } = signIn;
    const outcome = await deps.tester.test(tested, { accessToken, fresh: true });
    if (signedOut(c)) return abandon();
    const why = whyNot(t, outcome, tested);
    if (why !== undefined) return fail('test', why);

    const saved = savedNow();
    const secret: Secret = { auth: 'google', value: refreshToken };
    const test = testRecord(outcome, deps.clock());
    // Checks everything again: the owner was away for up to SIGN_IN_MS.
    const result = registry.saveAccount(accountKey, account, secret, test, revision);
    if (!result.ok) {
      logFailure('stale');
      const { errors } = result;
      // The page of an account that is gone says so by itself.
      if (errors.key === 'invalid') return c.redirect(accountPath(accountKey), 303);
      // Changed meanwhile: the edits are dropped, as in saveAccount.
      if (errors.key !== undefined) return leaveDraft({ errors: errorTexts(t, errors) });
      return keepForm({ errors: byFormField(errorTexts(t, errors)) });
    }
    logChange('google_signed_in', result.value, result.changed);
    return leaveSaved(c, saved, account, result.value, outcome);
  };

  /**
   * Adds an account (key null) or saves one; the order of the steps is D56 and D67. In Google mode a
   * save that needs a new sign-in leads to Google instead, and finishSignIn does the rest.
   */
  const saveAccount = async (c: AdminContext, key: string | null): Promise<Response> => {
    const { form, session } = c.var;
    const t = textsOf(c);
    const saved = registry.current().accounts.find((account) => account.key === key);
    const values = readValues(form);
    const { input, errors: formErrors } = inputOf(values, saved);
    // What is tested and what a held password is bound to is exactly what is saved.
    const account = normalizeAccount(input);
    const connection = connectionOf(account);
    // Undefined would skip the check, so an edit without a revision is one of no known version.
    const revision = key === null ? undefined : (form.revision ?? '');

    const byGoogle = google !== undefined && signsInWithGoogle(values);
    // Google mode hides the password field, so what was typed there before does not count.
    const typed = byGoogle ? '' : (form.password ?? '');
    const held =
      typed === '' && !byGoogle ? session.held.find(form.held, key, connection) : undefined;
    const password = typed === '' ? held?.password : typed;
    const secret: Secret | undefined =
      password === undefined ? undefined : { auth: 'password', value: password };
    // The page said that the password is remembered. Falling back to the saved one would look like
    // a save of the typed one.
    const forgotten = !byGoogle && password === undefined && (form.held ?? '') !== '';
    // A blank password keeps the saved one, but a Google account has none.
    const switchesBack = saved?.auth === 'google' && values.auth === 'password';
    let outcome = held?.outcome ?? null;
    let testedAt = held?.testedAt ?? null;

    const reviewWith = (newSecret: AuthMethod | undefined): Record<string, FieldError> => ({
      ...formErrors,
      ...(switchesBack && newSecret === undefined && { password: 'required' }),
      ...registry.checkAccount(key, input, newSecret, revision),
    });
    const review = (): Record<string, FieldError> => reviewWith(secret?.auth);
    const refuse = (errors: Record<string, FieldError>, failed?: string): Response => {
      if (errors.key !== undefined) {
        // Gone, or changed meanwhile: then the edits are dropped, because saving them again would
        // undo that change.
        session.held.clear();
        if (errors.key === 'invalid') return missing(c);
        return showAccount(c, key, { errors: errorTexts(t, { key: errors.key }) });
      }
      // During the test it may have run out, or another form of this session may have cleared or
      // replaced it.
      const still = held && session.held.find(held.id, key, connection);
      const gone = forgotten || (held !== undefined && still === undefined);
      let heldId = still?.id;
      if (still !== undefined) Object.assign(still, { outcome, testedAt });
      else if (typed !== '') {
        const kept = { accountKey: key, connection, password: typed, outcome, testedAt };
        heldId = session.held.hold(kept).id;
      }
      // Without the password: a changed connection needs it, and then a blank field keeps nothing.
      const left = gone ? reviewWith(undefined).password : undefined;
      const texts = byFormField(
        errorTexts(t, left === undefined ? errors : { ...errors, password: left }),
      );
      // Which condition is wrong, and why.
      if (texts.filter !== undefined) texts.filter = filterProblem(t, values.filter);
      if (gone && key === null) texts.password = t.pwForgottenNew;
      else if (gone && left === undefined) texts.password = t.pwForgotten;
      return showAccount(c, key, {
        values,
        revision,
        unsaved: true,
        errors: texts,
        // Saving anyway needs the password that was tested.
        failed: gone ? undefined : failed,
        heldId,
      });
    };

    if (google !== undefined && byGoogle) {
      const needsSignIn =
        saved?.auth !== 'google' ||
        form.signin !== undefined ||
        reviewWith(undefined).password !== undefined;
      if (needsSignIn) {
        const refused = reviewWith('google');
        if (Object.keys(refused).length > 0) return refuse(refused);
        return goToGoogle(c, google, { accountKey: key, values, account, revision });
      }
    }

    const errors = review();
    if (forgotten || Object.keys(errors).length > 0) return refuse(errors);

    const anyway = form.anyway !== undefined;
    if (password !== undefined && !(anyway && outcome !== null)) {
      const tested = accountToTest(account, 'password');
      outcome = await deps.tester.test(tested, { password });
      testedAt = deps.clock();
      if (signedOut(c)) return c.redirect(SIGN_IN_PATH, 303);
      const later = review();
      if (Object.keys(later).length > 0) return refuse(later);
      const failed = whyNot(t, outcome, tested);
      if (failed !== undefined && !anyway) return refuse({}, failed);
    }

    const test = outcome === null ? null : testRecord(outcome, testedAt ?? deps.clock());
    const result = registry.saveAccount(key, input, secret, test, revision);
    if (!result.ok) return refuse(result.errors);

    const action = key === null ? 'account_added' : 'account_saved';
    if (result.changed.length > 0) logChange(action, result.value, result.changed);
    return leaveSaved(c, saved, account, result.value, outcome);
  };

  /** A stored endpoint by its key: /mcp is built in, so it has no page. */
  const storedEndpoint = (key: string): Endpoint | undefined =>
    registry
      .current()
      .endpoints.find((endpoint) => endpoint.key === key && key !== BUILT_IN_ENDPOINT_KEY);

  /** The page of one endpoint, or of a new one with key null, over what is stored now. */
  const showEndpoint = (
    c: AdminContext,
    key: string | null,
    refused: Partial<EndpointView> = {},
  ): Response => {
    const saved = key === null ? undefined : storedEndpoint(key);
    if (key !== null && saved === undefined) return missing(c);
    const view: EndpointView = {
      saved,
      values: {
        name: saved?.name ?? '',
        slug: saved?.slug ?? '',
        access: saved?.own ?? new Map(),
        filters: new Map(),
      },
      filterStates: new Map(
        [...(saved?.ownFilters ?? [])].flatMap(([account, stored]) => {
          const state = filterStateOf(account, stored);
          return state === undefined ? [] : [[account, state] as const];
        }),
      ),
      revision: saved === undefined ? undefined : endpointRevision(saved),
      snapshot: registry.current(),
      grants: saved === undefined ? [] : registry.liveGrants(saved.key),
      now: deps.clock(),
      ...refused,
    };
    return show(c, (ctx) => endpointPage(ctx, view), refused.errors === undefined ? 200 : 422);
  };

  /** Adds an endpoint (key null) or saves one. */
  const saveEndpoint = (c: AdminContext, key: string | null): Response => {
    const { form, session } = c.var;
    const t = textsOf(c);
    const saved = key === null ? undefined : storedEndpoint(key);
    if (key !== null && saved === undefined) return missing(c);
    const { input, badLevel, typedFilters, badFilters } = readEndpoint(
      form,
      registry.current().accounts,
      saved,
    );
    // Undefined would skip the check, so an edit without a revision is one of no known version.
    const revision = key === null ? undefined : (form.revision ?? '');
    const refuse = (errors: Record<string, string>, values = input): Response =>
      showEndpoint(c, key, { values, typedFilters, revision, unsaved: true, errors });

    // Of an outdated form, saveEndpoint writes nothing and says 'stale', which is what counts then.
    const current = saved === undefined || endpointRevision(saved) === revision;
    if ((badLevel || badFilters.length > 0) && current) {
      return refuse({
        ...(badLevel && { access: t.chooseLevel }),
        ...Object.fromEntries(
          badFilters.map((account) => [
            filterField(account),
            filterProblem(t, typedFilters.get(account)),
          ]),
        ),
      });
    }

    const result = registry.saveEndpoint(key, input, revision);
    if (!result.ok) {
      const { errors } = result;
      if (errors.key === 'invalid') return missing(c);
      // Changed meanwhile: the edits are dropped, because saving them again would undo that.
      if (errors.key !== undefined) {
        return showEndpoint(c, key, { errors: errorTexts(t, { key: errors.key }) });
      }
      const clients = saved === undefined ? [] : signedIn(registry.liveGrants(saved.key));
      // The read-only field has to show the URL that stays.
      const values =
        errors.slug === 'locked' ? { ...input, slug: saved?.slug ?? input.slug } : input;
      return refuse(errorTexts(t, errors, clients), values);
    }

    const stored = storedEndpoint(result.value);
    if (stored === undefined) throw new Error('The saved endpoint is not there.');
    const action = key === null ? 'endpoint_added' : 'endpoint_saved';
    if (result.changed.length > 0) logChange(action, stored.key, result.changed);
    let text = t.tCreated(stored.name);
    let changed: string[] = [];
    if (saved !== undefined) {
      text = t.tEndpointSaved(stored.name, signedIn(registry.liveGrants(stored.key)));
      if (saved.path !== stored.path) text += ` ${t.tMoved(stored.path)}`;
      changed = registry
        .current()
        .accounts.filter(({ key: account, limit }) => {
          const level = (endpoint: Endpoint) =>
            effectiveLevel(limit, endpoint.own.get(account) ?? null);
          return level(saved) !== level(stored);
        })
        .map((account) => `${stored.key}:${account.key}`);
    }
    session.flash = { text, changed };
    return c.redirect('/', 303);
  };

  const showSignIn = (
    c: Context,
    error: SignInError | null,
    status: ContentfulStatusCode = 200,
  ): Response => render(c, (ctx) => signInPage(ctx, error), status, null);

  const app = new Hono<AdminEnv>();
  app.use('*', securityHeaders, requestRules(adminUrl), formLimit, formParser);

  // Before the session check on purpose: a file does not count as a use of the session.
  for (const [name, type] of Object.entries(STATIC_FILES)) {
    const content = readStatic(name);
    app.get(`/${name}`, (c) => c.body(content, 200, { 'Content-Type': type }));
  }

  app.get(SIGN_IN_PATH, (c) => {
    // SameSite=Strict hides the cookie when a link on another site leads here, so a signed-in owner
    // can land on this page. Coming back to it from here brings the cookie.
    if (sessions.get(cookies.sessionId(c)) !== undefined) return c.redirect('/', 303);
    return showSignIn(c, null);
  });
  app.post(SIGN_IN_PATH, (c) => {
    const { password = '', totp = '' } = c.var.form;
    const ip = ipOf(c);
    const result = deps.credentials.check({ ip, password, totp });
    if (result.kind === 'blocked') {
      log({ event: 'admin_login_blocked', ip });
      c.header('Retry-After', String(result.retryAfterSeconds));
      return showSignIn(c, result, 429);
    }
    if (result.kind === 'failed') {
      log({ event: 'admin_login_failed', ip });
      return showSignIn(c, result, 422);
    }
    const old = cookies.sessionId(c);
    if (old !== undefined) sessions.delete(old);
    cookies.setSessionId(c, sessions.create());
    log({ event: 'admin_login_ok', ip });
    return c.redirect('/', 303);
  });

  app.post('/language', (c) => {
    cookies.setLanguage(c, languageFrom(c.var.form.lang));
    return c.redirect(localPath(c.var.form.back, adminUrl.origin), 303);
  });

  /** Puts the session of the request into c.var; false if there is none. */
  const openSession = (c: AdminContext): boolean => {
    const id = cookies.sessionId(c);
    const session = sessions.get(id);
    if (id === undefined || session === undefined) return false;
    c.set('session', session);
    c.set('sessionId', id);
    return true;
  };

  // Before the session check too: a browser that comes from Google does not send the cookie, because
  // it is SameSite=Strict. The page only sends the values on, and its POST has the cookie (D80).
  app.get(CALLBACK_PATH, (c) => {
    const fields = ['code', 'state', 'error'].flatMap((name): [string, string][] => {
      const value = c.req.query(name);
      return value === undefined ? [] : [[name, value]];
    });
    if (fields.length === 0) return c.redirect('/', 303);
    c.var.page.hasSecretAddress = true;
    return c.html(googleCallbackPage(looksOf(c), fields));
  });
  app.post(CALLBACK_PATH, (c) => {
    // The sign-in under way went with its session, so it has to be started again.
    if (!openSession(c)) {
      log({ event: 'google_sign_in_failed', target: null, reason: 'session' });
      return showSignIn(c, { kind: 'google' }, 422);
    }
    return google === undefined ? c.redirect('/', 303) : finishSignIn(c, google);
  });

  app.use('*', async (c: AdminContext, next) => {
    if (!openSession(c)) return c.redirect(SIGN_IN_PATH, 303);
    await next();
    return undefined;
  });

  app.post('/sign-out', (c) => {
    sessions.delete(c.var.sessionId);
    cookies.clearSessionId(c);
    log({ event: 'admin_logout', ip: ipOf(c) });
    return c.redirect(SIGN_IN_PATH, 303);
  });
  app.get('/', (c) => {
    const snapshot = registry.current();
    const clients = new Map(snapshot.endpoints.map(({ key }) => [key, registry.liveGrants(key)]));
    const isGoogleSetUp = google !== undefined;
    if (isGoogleSetUp && snapshot.accounts.some(({ signInNeeded }) => signInNeeded)) {
      c.var.page.hasGoogleButton = true;
    }
    const seenNames = new Map(
      [...snapshot.mailAccounts].map(([key, account]) => [key, deps.seenLabels.of(account)]),
    );
    const view = { snapshot, clients, now: deps.clock(), google: isGoogleSetUp, seenNames };
    return show(c, (ctx) => overviewPage(ctx, view));
  });

  app.post('/endpoints/:key/access/:accountKey', (c) =>
    changeLevel(
      c,
      { endpointKey: c.req.param('key'), accountKey: c.req.param('accountKey') },
      parseLevel(c.var.form.level),
    ),
  );
  app.post('/accounts/:key/limit', (c) => {
    const level = parseLevel(c.var.form.level);
    // An account always has a limit: 'none' is not one.
    const to = level === null ? undefined : level;
    return changeLevel(c, { endpointKey: null, accountKey: c.req.param('key') }, to);
  });

  // Before the routes with a key.
  app.get('/accounts/new', (c) => openAccount(c, null));
  app.post('/accounts/new', (c) => saveAccount(c, null));
  app.get('/accounts/:key', (c) => openAccount(c, c.req.param('key')));
  app.post('/accounts/:key', (c) => saveAccount(c, c.req.param('key')));
  /** From the overview, so with what is saved; the page of the account posts its form instead. */
  app.post('/accounts/:key/sign-in', (c) => {
    const key = c.req.param('key');
    const saved = registry.current().accounts.find((row) => row.key === key);
    if (saved === undefined) return missing(c);
    // Its page says why there is no way to Google.
    if (google === undefined || saved.auth !== 'google') return c.redirect(accountPath(key), 303);
    return goToGoogle(c, google, {
      accountKey: key,
      values: valuesOf(saved),
      account: normalizeAccount({ ...saved, filter: 'keep' }),
      revision: accountRevision(saved),
    });
  });
  app.post('/accounts/:key/test', async (c) => {
    const key = c.req.param('key');
    // The credential of this very object, tried with its own servers; the result is only stored if
    // the account still has that connection.
    const account = registry.current().mailAccounts.get(key);
    if (account === undefined) return missing(c);
    const outcome = await testSaved(deps.tester, account, deps.credentialFor);
    if (signedOut(c)) return c.redirect(SIGN_IN_PATH, 303);
    if (!registry.current().mailAccounts.has(key)) return missing(c);
    const back = accountPath(key);
    // Says nothing about the connection, so no result is stored: the account is marked (D83).
    if (outcome.result === 'login_required') return c.redirect(back, 303);

    const t = textsOf(c);
    const isFromGoogle = outcome.result === 'unreachable' && outcome.server === 'google';
    const why = isFromGoogle && google === undefined ? t.googleNotSet : whyNot(t, outcome, account);
    c.var.session.flash =
      why === undefined
        ? { tone: 'ok', text: t.tTestOk(account.name) }
        : { tone: 'bad', text: t.tTestBad(account.name, why) };
    // 'limited' says nothing about this credential: no login was tried.
    if (outcome.result !== 'limited') {
      const test = testRecord(outcome, deps.clock());
      if (registry.setTest(key, account.connectionKey, test)) {
        logChange('account_tested', key, ['test']);
      } else {
        c.var.session.flash = { tone: 'bad', text: t.tTestMoved(account.name) };
      }
    }
    return c.redirect(back, 303);
  });
  /**
   * For the filter editor, apart from its page, which must not wait for a mail server (D117). It is a
   * GET that logs in to one, so another site must not be able to start it: a browser says where a
   * request comes from.
   */
  app.get('/accounts/:key/labels', async (c) => {
    const { origin = adminUrl.origin, 'sec-fetch-site': site = 'same-origin' } = c.req.header();
    if (origin !== adminUrl.origin || site !== 'same-origin') return c.body(null, 403);
    const account = registry.current().mailAccounts.get(c.req.param('key'));
    if (account === undefined) return missing(c);
    const labels = await deps.labelsOf(account);
    if (signedOut(c)) return c.redirect(SIGN_IN_PATH, 303);
    const { connectionKey } = account;
    if (labels === null) c.var.session.labels.delete(account.key);
    else c.var.session.labels.set(account.key, { connectionKey, names: labels });
    return c.json({ labels });
  });
  /**
   * What the page says about a filter that is being typed. The warnings about labels need their names,
   * which the route above has left in the session.
   */
  app.post('/filter/preview', (c) => {
    const { filter = '{}', account: key = '', kind } = c.var.form;
    const read = readFilter(filter);
    if (read.kind !== 'typed') return c.text('The filter is not valid.', 400);
    const account = registry.current().mailAccounts.get(key);
    const isGmail = account?.provider === 'gmail';
    const gmail = kind === undefined ? isGmail : kind === 'gmail';
    const listed = c.var.session.labels.get(key);
    // The account form can switch to another kind of server, whose names nobody knows yet.
    const isCurrent = listed?.connectionKey === account?.connectionKey && gmail === isGmail;
    const known = isCurrent ? (listed?.names ?? null) : null;
    return c.json(filterNotes(textsOf(c), gmail, read.draft, known));
  });
  app.post('/accounts/:key/delete', (c) => {
    const key = c.req.param('key');
    const account = registry.current().accounts.find((row) => row.key === key);
    if (account === undefined || !registry.deleteAccount(key)) return missing(c);
    c.var.session.held.clear();
    c.var.session.flash = { text: textsOf(c).tDeletedAccount(account.name) };
    logChange('account_deleted', key, []);
    return c.redirect('/', 303);
  });

  app.get('/endpoints/new', (c) => showEndpoint(c, null));
  app.post('/endpoints/new', (c) => saveEndpoint(c, null));
  app.get('/endpoints/:key', (c) => showEndpoint(c, c.req.param('key')));
  app.post('/endpoints/:key', (c) => saveEndpoint(c, c.req.param('key')));
  app.post('/endpoints/:key/delete', (c) => {
    const endpoint = storedEndpoint(c.req.param('key'));
    if (endpoint === undefined) return missing(c);
    // Read first: deleting signs them out.
    const clients = signedIn(registry.liveGrants(endpoint.key));
    if (!registry.deleteEndpoint(endpoint.key)) return missing(c);
    c.var.session.flash = { text: textsOf(c).tDeletedEndpoint(endpoint.name, clients) };
    logChange('endpoint_deleted', endpoint.key, []);
    return c.redirect('/', 303);
  });

  app.post('/undo', (c) => {
    const { session } = c.var;
    const undo = session.undo;
    const t = textsOf(c);
    const refused = (): Response => {
      session.flash = { tone: 'bad', text: t.tUndoRefused };
      return c.redirect('/', 303);
    };
    // A token of an older message must not use up the newer change.
    if (undo === null || undo.token !== c.var.form.token) return refused();
    session.undo = null;
    // Only the value this change left there is taken back.
    if (levelOf(registry.current(), undo) !== undo.to) return refused();
    if (!writeLevel(registry, undo, undo.from)) return refused();
    session.flash = describeChange(t, registry, undo, undo.to);
    logLevel('undone', undo);
    return c.redirect('/', 303);
  });

  app.post('/clients/:grantId/revoke', (c) => {
    const grantId = c.req.param('grantId');
    // Only a sign-in of an endpoint that is there.
    for (const endpoint of registry.current().endpoints) {
      const grant = registry.liveGrants(endpoint.key).find(({ id }) => id === grantId);
      if (grant === undefined) continue;
      deps.tokens.revokeGrant(grant.id);
      c.var.session.flash = {
        text: textsOf(c).tRevoked(clientName(grant.clientId), endpoint.path),
      };
      logChange('client_revoked', endpoint.key, []);
      return c.redirect(localPath(c.var.form.back, adminUrl.origin), 303);
    }
    return missing(c);
  });

  app.notFound(missing);
  // As in the public app: the message or the stack may carry a request value, so only the class.
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    deps.logError({ event: 'http_error', error: errorClass(err) });
    return c.text('Internal error', 500);
  });
  return app;
}
