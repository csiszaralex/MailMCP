# MailMCP: 7. fázis (Google bejelentkezés) implementációs terv

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Gmail-fiókok az admin felületen Google bejelentkezéssel is csatolhatók, és ha a Google megszünteti a hozzáférést, egy gombbal újra be lehet lépni.

**Architecture:** A refresh token a jelszó titkosított mezőjébe kerül, saját kötéssel, az `auth` oszlop mondja meg, melyik (3-as séma). Az IMAP pool, az SMTP küldő és a kapcsolatteszt egy aszinkron `CredentialLookup`-ból kap jelszót vagy access tokent; a tokent a `GoogleTokens` frissíti és tartja memóriában. A belépés szerveroldali OAuth code flow az admin alkalmazásban.

**Tech Stack:** a meglévő: Node 26, TypeScript, Hono 5, zod 4, imapflow 2.15.1, nodemailer 11.1.0, vitest 5, GreenMail 2.1.15. Új függőség nincs.

**Spec:** [`docs/superpowers/specs/2026-12-27-google-sign-in-design.md`](../specs/2026-12-27-google-sign-in-design.md) (D76-D90), a háttér az [admin specifikáció](../specs/2026-12-26-admin-design.md).

---

## Global Constraints

Az [5. fázis tervének](2026-12-26-phase-5-admin.md) Global Constraints része érvényes (nincs új függőség, `any` tilos, `unknown` csak a `src/boundary.ts`-ben, `.js` importok, injektált óra, angol kód, titok sehova nem kerül, a megvalósító nem commitol, AI attribution soha). Ezen felül:

- **Ág:** `phase-7-google-sign-in`, egy PR.
- **Pontos értékek:** access token réginek számít lejárat előtt 5 perccel; Google kérés legfeljebb 10 s, válasz legfeljebb 64 KB, átirányítás követése tilos; függő belépés 10 perc; jogosultságok: `openid email https://mail.google.com/`; címek: `https://accounts.google.com/o/oauth2/v2/auth`, `https://oauth2.googleapis.com/token`; átirányítási cím: `<MAILMCP_ADMIN_URL>/google/callback`.
- **Titok ezen felül:** refresh és access token, `code`, `state`, PKCE ellenőrző, kliens titka.
- Élő Google-hívás nincs tesztben. A Google végpontját injektált `fetch` helyettesíti.
- A jelszavas fiókok viselkedése és minden eszközszöveg (`tests/unit/tool-texts.test.ts`) változatlan.

## Review Focus

1. **Élő adatbázis jelszavai:** a 2-es sémában titkosított jelszavaknak az emelés után is meg kell nyílniuk, tehát a jelszó kötése (AAD) egy bájtot sem változhat. Teszt: Task 1, rögzített, a régi kóddal készült értékkel.
2. **Visszavonás, amíg van memóriában token:** a következő hívás `login_required`, nem „Check the app password” és nem `send_failed`. Teszt: Task 3.
3. **Újrabelépés futó kérések alatt:** a régi token késve érkező `invalid_grant` hibája nem jelölheti meg az éppen újra belépett fiókot. Teszt: Task 1 és Task 3.
4. **Két lap:** ha ugyanabban a munkamenetben két belépés indul, csak az utóbbi fejezhető be, és az első visszatérése nem menthet a másik fiókba. Teszt: Task 4.
5. **Újra kiosztott cím vagy mezők:** a mentés azzal az adattal történik, amelyet a belépés előtt ellenőrzött a szerver, és a mentés pillanatában újra ellenőrzi (foglalt név, törölt vagy módosított fiók). Teszt: Task 4.

---

## Fájlszerkezet

| Fájl | Felelősség |
| --- | --- |
| `src/google/oauth.ts` (új) | A Google két végpontja: engedélykérő URL, code beváltása, frissítés, hibák osztályozása. Állapota nincs |
| `src/google/tokens.ts` (új) | Access tokenek memóriában, közös frissítés, `login_required` |
| `src/mail/credentials.ts` (új) | `CredentialLookup` a `Registry`-ből és a `GoogleTokens`-ből |
| `src/imap/login-errors.ts` (új) | `isCredentialRejection` a `pool.ts`-ből, hogy a `client.ts` is használhassa |
| `src/admin/google-sign-in.ts` (új) | A munkamenet függő belépése és a visszatérés utáni piszkozat |
| `src/admin/pages/google-callback.ts` (új) | Az önálló továbbküldő oldal |
| `src/store/{schema,config-store,secret-box,startup}.ts` | 3-as séma, `auth`, `sign_in_needed`, `mailmcp-v2.sqlite` |
| `src/config/{types,registry,snapshot,runtime,load}.ts` | Belépési mód, titok, állapot, két új változó |
| `src/imap/{client,pool}.ts`, `src/smtp/sender.ts`, `src/mail/connection-test.ts` | Token a jelszó helyett, egy ismétlés, hiba továbbadása |
| `src/admin/{app,account-form,security,session,log}.ts`, `pages/*`, `texts/*`, `static/*` | Útvonalak és felület |

---

### Task 1: Belépési mód a tárolóban és a `Registry`-ben (D77, D78, D83)

**Files:** Modify `src/store/schema.ts`, `src/store/config-store.ts`, `src/store/secret-box.ts`, `src/store/startup.ts`, `src/store/backup.ts` (csak komment, ha a verziót említi), `src/config/types.ts`, `src/config/registry.ts`, `src/config/snapshot.ts`, `src/config/load.ts`, `src/main.ts`, `src/admin/app.ts` (csak az új aláírások); Test: `tests/unit/{schema,config-store,secret-box,startup,backup,registry,snapshot}.test.ts` és a közös fixture-ök.

**Interfaces (Produces):**

```ts
// config/types.ts
export type AuthMethod = 'password' | 'google';
// Account kap egy mezőt: auth: AuthMethod
/** What the server logs in with: an app password, or a Google refresh token. */
export interface Secret { auth: AuthMethod; value: string }
// config/registry.ts
saveAccount(key: string | null, input: AccountInput, secret: Secret | undefined, test: TestRecord | null, basedOn: string | undefined): Result<string>
checkAccount(key: string | null, input: AccountInput, newSecret: AuthMethod | undefined, basedOn: string | undefined): Record<string, FieldError>
readonly secretFor: (account: Account) => Secret            // a passwordFor helyett
isSignInNeeded(account: Account): boolean
markSignInNeeded(account: Account): boolean
// store/config-store.ts: AccountRow: sealedPassword -> sealedSecret, új: signInNeeded: boolean
// store/secret-box.ts: sealPassword/openPassword -> sealSecret/openSecret, a kötés része az auth
```

- A 3-as séma két oszlopa: `auth TEXT NOT NULL DEFAULT 'password' CHECK (auth IN ('password', 'google'))`, `sign_in_needed INTEGER NOT NULL DEFAULT 0 CHECK (sign_in_needed IN (0, 1))`. A `VERSION_1` és a `VERSION_1_TO_2` szövege nem változik, a `password` oszlop neve marad.
- AAD: jelszónál a mostani, változatlan; Google tokennél ugyanazok a mezők `'mailmcp-google-token'` első elemmel.
- `openDatabase`: 1-es és 2-es sémát is emel, írási zár alatt, `mailmcp-v1.sqlite`, illetve `mailmcp-v2.sqlite` félretétellel. Lezárt importnál (`import_done`) az `accounts.yaml`-t 2-es sémánál sem olvassa. A `keepPreviousBackup` csak 0-s és 1-es sémánál fut, mert a 2-es emelése megőrzi a fiókokat.
- `isSignInNeeded` és `markSignInNeeded` csak akkor vonatkozik a fiókra, ha a tárolt sor `connectionKey`-e azonos a kapott objektuméval; különben `false`, és nem ír. Új titok mentése nullázza az állapotot, más mező mentése nem. Az `accountRevision` nem tartalmazza.
- `google` csak `gmail` típusnál menthető, különben `{ password: 'password_again' }`. Ha a típus Google-módú fióknál megváltozik, új titok kell.

- [ ] **Step 1: Bukó tesztek**
  - `secret-box`: a `main` ág kódjával előállított rögzített érték (kitalált kulcs és jelszó, hexben a tesztben) megnyílik; jelszóként lezárt érték `google` kötéssel nem nyílik, és fordítva.
  - `schema`: 2-esből emelt és üresből létrehozott 3-as séma azonos (`schemaOf`), oszlopsorrenddel együtt; a meglévő sorok `auth = 'password'`, `sign_in_needed = 0`.
  - `startup`: 2-es adatbázis emelése megőrzi a fiókokat, végpontokat, engedélyezéseket, és `mailmcp-v2.sqlite` a régi tartalommal létrejön; lezárt import mellett hibás `accounts.yaml` nem akadály; a meglévő mentés a helyén marad; félbemaradt emelés után az adatbázis 2-es; 1-esből egy lépésben 3-as; 3-asnál nincs másolat; 4-est elutasít.
  - `backup`: `google` fiók és a `sign_in_needed` a mentésben; 2-es sémájú mentésből indul a szerver.
  - `registry`: Google titok mentése és `secretFor`; `imap` típusnál elutasítva; jelölés, törlődés új titokkal, megmaradás névváltoztatásnál; **régi fiókobjektum jelölése nem hat az új titokra**; `accountRevision` nem változik a jelöléstől.
- [ ] **Step 2:** `pnpm exec vitest run tests/unit/schema.test.ts tests/unit/secret-box.test.ts tests/unit/startup.test.ts tests/unit/registry.test.ts tests/unit/config-store.test.ts tests/unit/backup.test.ts`, elvárt: bukik.
- [ ] **Step 3:** Megvalósítás. A hívók ezen a ponton mindenhol `{ auth: 'password', value }` titkot adnak, viselkedés nem változik.
- [ ] **Step 4:** `check.sh`, elvárt: minden zöld.
- [ ] **Step 5:** Commit (kapun át): `feat(store): keep how an account signs in`

### Task 2: A Google kliens (D76, D80, D82, D88, D89)

**Files:** Create `src/google/oauth.ts`, `tests/unit/google-oauth.test.ts`; Modify `src/config/runtime.ts`, `src/auth/cimd.ts` és egy közös modul a méretkorlátos válaszolvasáshoz (`readLimitedText`, a hibát a hívó adja), `.env.example`; Test: `tests/unit/runtime.test.ts`.

**Interfaces (Produces):**

```ts
export interface GoogleClient { clientId: string; clientSecret: string }
// RuntimeConfig új mezője: google: GoogleClient | undefined
export type GoogleErrorReason = 'invalid_grant' | 'client' | 'unavailable' | 'invalid_response' | 'no_refresh_token' | 'scope_missing' | 'email_unverified';
export class GoogleError extends Error { readonly reason: GoogleErrorReason }   // az üzenet rögzített szöveg
export interface GoogleAccess { accessToken: string; expiresAt: number }
export interface GoogleSignIn extends GoogleAccess { refreshToken: string; email: string }
export class GoogleOAuth {
  constructor(client: GoogleClient, fetchFn: typeof fetch, clock: Clock)
  authorizationUrl(request: { redirectUri: string; state: string; codeChallenge: string; loginHint: string }): URL
  exchange(request: { code: string; codeVerifier: string; redirectUri: string }): Promise<GoogleSignIn>
  refresh(refreshToken: string): Promise<GoogleAccess>
}
export function sameMailbox(a: string, b: string): boolean
```

- `client`: `invalid_client`, `deleted_client`, `unauthorized_client`. `unavailable`: hálózati hiba, időtúllépés, 429, 5xx. Minden más hibás vagy értelmezhetetlen válasz: `invalid_response`.
- ID token: a payload dekódolása, `iss` a két alak egyike, `aud` a kliens azonosítója, `exp` a jövőben, `email_verified` igaz. Aláírás-ellenőrzés nincs (D89), a komment mondja meg, miért.
- `sameMailbox`: kisbetűsítve; `gmail.com` és `googlemail.com` egy domain, és a helyi részben a pontok nem számítanak. Más domainnél pontos egyezés.

- [ ] **Step 1: Bukó tesztek:** az URL minden paramétere (`response_type=code`, `scope`, `access_type=offline`, `prompt=consent`, `code_challenge_method=S256`, `login_hint`); a beváltás és a frissítés kérésének törzse, `redirect: 'error'`, időkorlát; minden hibaok egy-egy válaszból; hiányzó refresh token, hiányzó mail jogosultság (szóközzel elválasztott `scope`), rossz `aud`, `iss`, lejárt `exp`; 64 KB fölötti válasz; a hibaüzenet és a `cause` nem tartalmaz tokent, titkot, `code`-ot; `sameMailbox` párok; `runtime`: mindkét változó, egyik sem, csak az egyik (hiba, amely a hiányzót nevezi meg, értéket nem ír ki).
- [ ] **Step 2:** futtatás, elvárt: bukik. **Step 3:** megvalósítás. **Step 4:** `check.sh` zöld.
- [ ] **Step 5:** Commit: `feat(google): exchange and refresh tokens`

### Task 3: Belépés tokennel az IMAP-on és az SMTP-n (D84, D87, D88)

**Files:** Create `src/google/tokens.ts`, `src/mail/credentials.ts`, `src/imap/login-errors.ts`, `tests/unit/google-tokens.test.ts`, `tests/integration/google.int.test.ts`; Modify `src/config/types.ts`, `src/imap/{client,pool}.ts`, `src/smtp/sender.ts`, `src/mail/connection-test.ts`, `src/errors.ts`, `src/log.ts`, `src/admin/{app,account-form}.ts`, `src/main.ts`; Test: a megfelelő unit tesztek.

**Interfaces (Produces):**

```ts
// config/types.ts, a PasswordLookup helyett
export type Credential = { password: string } | { accessToken: string; /** Just issued, so a refusal is not about its age. */ fresh: boolean };
/** `refused` is the access token the server has just refused: it is not given again. */
export type CredentialLookup = (account: Account, refused?: string) => Promise<Credential>;
// google/tokens.ts
export class GoogleTokens {
  constructor(deps: { oauth: Pick<GoogleOAuth, 'refresh'> | undefined; registry: Pick<Registry, 'secretFor' | 'isSignInNeeded' | 'markSignInNeeded'>; adminUrl: URL | undefined; clock: Clock; log: GoogleLogger })
  accessToken(account: Account, refused?: string): Promise<{ accessToken: string; fresh: boolean }>
  forget(connectionKey: string): void
}
// mail/credentials.ts
export function credentialLookup(registry: Pick<Registry, 'secretFor'>, tokens: GoogleTokens): CredentialLookup
// mail/connection-test.ts
test(account: Account, credential: Credential): Promise<TestOutcome>
// errors.ts: MailErrorCode új tagja: 'login_required'
```

- Hibaszövegek: `login_required`: `Account "<id>" is signed out of Google. The owner has to sign in again on its page in the admin interface (<admin URL>).` (admin URL nélkül a zárójel kimarad). `client` ok és hiányzó változók: `connection_failed`, `Google refused this server's OAuth client for account "<id>". Check MAILMCP_GOOGLE_CLIENT_ID and MAILMCP_GOOGLE_CLIENT_SECRET; if the client was replaced, sign in to the account again.` `unavailable`, `invalid_response`: `connection_failed`, `Could not get a Google access token for account "<id>". Try again later.`
- A pool várakozási szövege Google fióknál a „Check the app password.” helyett: `Google refused a new access token too.`
- Ismétlés a `tlsConnector`-ban és a `tlsSmtpSender`-ben: csak ha a belépést utasították el, a hitelesítő token volt, és nem friss. Legfeljebb egyszer. A kapcsolatteszt útvonala ugyanígy tesz.
- A `MailError` a `PoolEntry`-n változatlanul megy át. Az SMTP küldő a hitelesítőt a `try` előtt kéri el.
- Naplósor sikertelen frissítésnél: `google_token_failed`, a fiók belső kulcsa és a `reason`.
- `main.ts`: a megszűnt kapcsolatkulcsoknál `tokens.forget` is fut.
- Kapcsolatteszt gomb: `login_required` esetén nem ír teszteredményt, az oldal a belépést kéri; ha a Google nem érhető el, `unreachable`.

- [ ] **Step 1: Bukó unit tesztek:** gyorsítótár, 5 perces határ, két párhuzamos hívás egy frissítéssel, `refused` tokent nem ad vissza, de ha közben már új token van, nem frissít újra; `invalid_grant` egyszer jelöl és utána nem hívja a Google-t; `unavailable` nem jelöl; a frissítés alatt újra belépett fiókot nem jelöli meg; pool: `login_required` kódja megmarad és nincs utána várakozás; küldő: elutasított régi token után egy új belépés, a levél egyszer megy ki.
- [ ] **Step 2: Bukó integrációs tesztek** GreenMaillel (a jelszó az access token): keresés és küldés Google módú fiókkal; lejárt memóriabeli token után a friss tokennel sikerül; visszavonás (elutasított token és `invalid_grant`): `login_required` a keresésnél és a küldésnél; több fiókos keresésnél a másik fiók találatai megjönnek. Saját próbaszerverrel az IMAP `OAUTHBEARER` és a kétlépéses `XOAUTH2` elutasítás.
- [ ] **Step 3:** megvalósítás. **Step 4:** `check.sh` zöld.
- [ ] **Step 5:** Commit: `feat(mail): sign in to IMAP and SMTP with a Google token`

### Task 4: Belépés és újrabelépés a felületen (D79-D86, D90)

**Files:** Create `src/admin/google-sign-in.ts`, `src/admin/pages/google-callback.ts`, `tests/unit/admin-google.test.ts`; Modify `src/admin/{app,account-form,security,session,log}.ts`, `src/admin/pages/{account,overview,sign-in,parts}.ts`, `src/admin/texts/{hu,en}.ts`, `src/admin/static/{site.css,site.js}`, `src/main.ts`; Test: `admin-account`, `admin-overview`, `admin-app`, `admin-texts`, `admin-fixture`.

**Útvonalak:**

| Útvonal | Mit tesz |
| --- | --- |
| `POST /accounts/new`, `POST /accounts/:key` | Ha az űrlapon `auth=google` és `kind=gmail`: új fióknál, jelszavas fióknál, megváltozott kapcsolatnál vagy a `signin` gombnál a mezők ellenőrzése után 303 a Google-höz. Különben a mostani mentés |
| `POST /accounts/:key/sign-in` | „Belépés újra” a Hozzáférés oldalról, a mentett adatokkal |
| `GET /google/callback` | Munkamenet nélkül is: az önálló oldal, amely a `code`, `state`, `error` értéket `POST`-tal továbbküldi. Paraméterek nélkül 303 a `/` címre |
| `POST /google/callback` | Munkamenettel: `state` ellenőrzése és elhasználása, beváltás, cím és jogosultság (D82), kapcsolatteszt, mentés, 303 a `/` címre. Hiba: piszkozat a munkamenetbe és 303 a fiókoldalra, amely egyszer megmutatja. Munkamenet nélkül a belépő oldal, üzenettel |

- Függő belépés: munkamenetenként egy, 10 perc; tartalma: `state`, PKCE ellenőrző, fiókkulcs, űrlapértékek, revízió. Új belépés a régit felváltja. A `state` összevetése állandó idejű, és a függő belépés az első próbálkozásnál törlődik.
- Mentéskor a `Registry` újra ellenőriz (`saveAccount`, a revízióval). A teszt közben kijelentkezett munkamenet nem ír.
- „Mentés mindenképp” Google módnál nincs: sikertelen tesztnél semmi nem mentődik.
- CSP: a `form-action` a `https://accounts.google.com` címet csak azokon az oldalakon kapja meg, amelyek Google gombot tartalmaznak; ezt az oldalt megjelenítő kód jelzi a `securityHeaders`-nek.
- A továbbküldő oldal nem használja a `layout`-ot, minden értéket escape-el, `history.replaceState`-tel törli a paramétereket, és a `site.js`-től külön, saját kis statikus fájlból küld.
- Google változók nélkül a belépési mód választója nem látszik; egy már Google módú fióknál egy mondat jelzi, hogy a szerveren nincs beállítva a Google kliens, a többi mező menthető.
- Napló: `google_signed_in` művelet sikernél; `google_sign_in_failed` esemény a rögzített okkal (`state`, `denied`, `other_account`, vagy a `GoogleErrorReason`, vagy `test`).

**Magyar szövegek** (az angol ugyanezt mondja):

| Kulcs | Szöveg |
| --- | --- |
| `authMethod` | Belépés módja |
| `authGoogle` | Google-bejelentkezés |
| `authPassword` | Alkalmazásjelszó |
| `authGoogleHint` | Mentéskor a Google oldalán lépsz be. A jelszavadat a szerver nem látja. |
| `googleGo` | Belépés Google-lel |
| `signInAgain` | Belépés újra |
| `signInNeeded` | Újra be kell lépni |
| `signInNeededText` | A Google megszüntette a hozzáférést, például jelszóváltás vagy visszavonás miatt. Lépj be újra, a beállítások megmaradnak. |
| `googleOther(got, expected)` | Másik Google-fiókkal léptél be (`got`). Ehhez a fiókhoz ezzel kell: `expected`. |
| `googleScope` | Nem engedélyezted a levelek elérését. Lépj be újra, és a Google oldalán hagyd bepipálva. |
| `googleDenied` | A Google-belépés megszakadt, semmi nem mentődött. |
| `googleExpired` | A Google-belépés ideje lejárt. Indítsd el újra. |
| `googleFailed` | A Google most nem fogadta el a belépést. Próbáld újra később. |
| `googleClient` | A Google elutasította a szerver kliensét. Ellenőrizd a Google Cloudban beállított átirányítási címet és a szerver két Google változóját. |
| `googleNotSet` | A szerveren nincs beállítva a Google kliens, ezért ez a fiók most nem éri el a leveleket. |
| `googleRevoke` | A Google-nél megadott hozzáférés ettől még megmarad. Itt vonhatod vissza: (link a `https://myaccount.google.com/connections` címre) |
| `googleContinue` | Folytatás |

- [ ] **Step 1: Bukó tesztek:** új fiók teljes útja; jelszavas fiók átváltása és vissza; más mező mentése belépés nélkül; „Belépés újra” mindkét oldalról; másik fiók, hiányzó jogosultság, Mégse, lejárt idő, lejárt munkamenet; hibás, kétszer használt és másik munkamenet `state` értéke; **két lap**; közben törölt, módosított fiók és foglalt név; GET nem ír és nem hívja a Google-t; idegen `Origin`; CSP oldalanként; a nyelvváltó `back` mezőjében nincs `code`; egyetlen válasz és naplósor sem tartalmaz tokent, `code`-ot, `state`-et (a továbbküldő oldal kivételével), titkot; törlésnél a `googleRevoke` szöveg.
- [ ] **Step 2:** futtatás, elvárt: bukik. **Step 3:** megvalósítás. **Step 4:** `check.sh` zöld, és fej nélküli Chrome-ban a két oldal világos és sötét módban, 1280 és 390 px szélességen, CSP hiba nélkül.
- [ ] **Step 5:** Commit: `feat(admin): sign in to an account with Google`

### Task 5: Dokumentáció

**Files:** Modify `README.md`, `.env.example`, `docs/superpowers/specs/2026-11-22-mailmcp-design.md`, `docs/superpowers/specs/2026-12-26-admin-design.md`.

- [ ] README: „Fiókok” rész (két belépési mód, újrabelépés), a Google Cloud beállítás lépései (specifikáció „Google Cloud” része, két kliens, publikált állapot, a „nem ellenőrzött app” figyelmeztetés), a két változó, `mailmcp-v2.sqlite`. Fő specifikáció: „Beállítások”, „Konfig és titkok”, hibakódok (`login_required`), „Naplózás”, a „Feature requestek” XOAUTH2 sora; D77 utáni utalások a módosított sorokban. Admin specifikáció: a fázistáblázat sorrendje.
- [ ] `check.sh` zöld. Commit: `docs(spec): describe the Google sign-in`

---

## Lezárás (fő session)

- [ ] Teljes ág átnézése friss `fable` subagenttel, a „Review Focus” pontjaival; konténeres próba a `main` image-éről (2-es sémából 3-asra, visszaállás).
- [ ] **Alex kézi próbája** a `MailMCP local` klienssel: belépés, keresés, küldés a saját `+` jelölésű címre, másik fiók, Mégse, hozzáférés visszavonása és „Belépés újra”. A visszavonás próbája csak addig szabad, amíg élesben nincs Google-lel belépett fiók.
- [ ] Push és PR külön OK-kal. Merge előtt az Infra felveszi a két változót. Az élesítés lépései a specifikációban.
