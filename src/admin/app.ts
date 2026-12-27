import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { CredentialChecker } from '../auth/credentials.js';
import type { Clock, TokenService } from '../auth/tokens.js';
import type { Registry } from '../config/registry.js';
import type { AccessLevel } from '../config/types.js';
import { html } from '../html.js';
import { clientIp } from '../http/client-ip.js';
import type { Fields } from '../http/form-body.js';
import { errorClass, type HttpErrorLogger } from '../log.js';
import { clientName } from './client-names.js';
import { formLimit, formParser, localPath } from './forms.js';
import {
  describeChange,
  levelOf,
  parseLevel,
  writeLevel,
  type LevelTarget,
} from './level-changes.js';
import type { AdminLogger } from './log.js';
import { layout, type Flash, type PageContext } from './pages/layout.js';
import { overviewPage } from './pages/overview.js';
import { signInPage, type SignInError } from './pages/sign-in.js';
import { AdminCookies, requestRules, securityHeaders } from './security.js';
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
  const { adminUrl, log, registry } = deps;
  const cookies = new AdminCookies(adminUrl);
  const sessions = new SessionStore(deps.clock);

  const ipOf = (c: Context): string =>
    clientIp(c.req.header('x-forwarded-for'), deps.remoteAddress(c), deps.behindProxy);

  /** Renders a page in the browser's language and theme. */
  const render = (
    c: Context,
    page: (ctx: PageContext) => string,
    status: ContentfulStatusCode,
    flash: Flash | null,
  ): Response => {
    const language = languageFrom(getCookie(c, 'lang'));
    const { pathname, search } = new URL(c.req.url);
    const ctx: PageContext = {
      t: texts[language],
      language,
      theme: themeFrom(getCookie(c, 'theme')),
      path: `${pathname}${search}`,
      flash,
    };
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

  app.use('*', async (c: AdminContext, next) => {
    const id = cookies.sessionId(c);
    const session = sessions.get(id);
    if (id === undefined || session === undefined) return c.redirect(SIGN_IN_PATH, 303);
    c.set('session', session);
    c.set('sessionId', id);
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
    return show(c, (ctx) => overviewPage(ctx, { snapshot, clients, now: deps.clock() }));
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
