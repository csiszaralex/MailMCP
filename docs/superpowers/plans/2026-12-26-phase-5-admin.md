# MailMCP: 5. fázis (admin felület, fiókok adatbázisban, végpontok) implementációs terv

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A tulajdonos egy csak WireGuardról elérhető felületen kezeli a fiókokat, a saját végpontokat és a kliensek hozzáférését, és minden módosítás újraindítás nélkül érvényes.

**Architecture:** A fiókok és a végpontok a SQLite-ba kerülnek (séma 2, titkosított jelszavak), az `accounts.yaml` csak az egyszeri import forrása. A futó szerver egy változtathatatlan `Snapshot`-ból dolgozik, amelyet minden mentés után a `Registry` cserél ki; ebből jönnek a nyilvános útvonalak, az OAuth erőforrások és az eszközök fiókjai is. Az admin ugyanabban a folyamatban, külön porton futó Hono alkalmazás, szerveren renderelt HTML-lel.

**Tech Stack:** a 4. fázisé: Node 26, TypeScript 6.0.3, Hono 5, MCP SDK 2.6.0, zod 4, vitest 5, GreenMail. Új függőség nincs.

**Spec:** [`docs/superpowers/specs/2026-12-26-admin-design.md`](../specs/2026-12-26-admin-design.md) (D54-D75), a háttér a [fő specifikáció](../specs/2026-11-22-mailmcp-design.md). A megjelenés mintája a gitignore-olt `.superpowers/admin-prototype/` (`server.mjs`, `site.css`, `site.js`, `texts.mjs`).

---

## Global Constraints

A korábbi tervek Global Constraints része érvényes: függőség csak csomagkezelővel, `any` tilos, `unknown` csak a `src/boundary.ts`-ben, ESM `.js` importok, log csak stderr-re, injektált óra (`Clock`), kód, komment és commit üzenet angolul, dokumentum magyarul. Ezen felül:

- **Commit kapu.** A megvalósító nem commitol. Egy feladat vége: a fő session saját ellenőrzése (`pnpm lint`, `pnpm typecheck`, `pnpm format:check`, `pnpm test`), `git add` a felsorolt fájlokra, összefoglaló, majd Alex jóváhagyása. Csak ezután jön a következő feladat. Review találat a még nem commitolt változásban javul.
- **AI attribution soha, sehol** (commit, PR, issue). Ez minden subagent feladatleírásába bekerül.
- Minden subagent feladatleírásában szerepel: „Verify every factual claim you write into a comment or document against the code, including the claims I make in this message.”
- **Egy ág, egy PR:** `phase-5-admin`. A PR addig nem mehet be, amíg az Infra nem igazolta, hogy a `MAILMCP_DATA_KEY` kint van a konténerben (0. lépés). A key a 11. feladat commitjától kötelező.
- **Infra repo:** csak az Infra session módosítja, üzenetben kapja a kérést. IP-cím és Alex e-mail-címe nem kerül a repóba.
- **Titok** (jelszó, kulcs, token, code, TOTP) nem kerül logba, hibaüzenetbe, HTML-be, commitba. A tesztek kitalált értékekkel dolgoznak (`example.com`, `example.org`).
- **Értékek a specből, pontosan:** megjelenő név legfeljebb 60 karakter, azonosító és slug legfeljebb 32, kapcsolatteszt összesen 20 s, megtartott jelszó 5 perc, 5 visszautasított teszt / 15 perc szerver és felhasználónév szerint, munkamenet 30 perc tétlenség és 12 óra, admin port 8788, mentés naponta és módosítás után 1 percen belül.
- Az 5. fázisban **szűrő nincs**, a felületen sem látszik, és a prototípus szövegei közül a szűrőé kimarad.
- Windows alatt a Node 26 elé: `export PATH="$(cygpath -u "$APPDATA")/fnm/node-versions/v26.13.1/installation:$PATH"`.

## Könyvtár tények (mérve 2026-12-26, Node 26.13.1)

- `node:sqlite` `backup(db, path)` egy WAL módú, nyitott adatbázisról is teljes másolatot ad (Promise). A `PRAGMA user_version` és a `CREATE TABLE` a tranzakcióval együtt visszagördül. BLOB oszlop `Uint8Array`-ként jön vissza.
- `db.prepare('ATTACH DATABASE ? AS copy').run(path)` működik. Az így, `INSERT INTO copy.x SELECT * FROM main.x` utasítással írt új fájl nem tartalmazza a ki nem választott táblák adatait, és az `integrity_check` rendben van.
- MCP SDK 2.6.0: a `createMcpHandler` eredménye `{ fetch, notify, bus, close }`. A `notify.toolsChanged()` csak a nyitott `subscriptions/listen` feliratkozásokhoz jut el. A `close()` a folyamatban lévő modern kéréseket **megszakítja**. A factory ugyanabban az async környezetben fut, mint a `fetch` hívása, tehát az `AsyncLocalStorage` értéke látszik benne.
- A `registerTool` elfogad egy `{ '~standard': … }` objektumot. Ha ennek `validate` része egy `account` mezővel bővített zod objektumé, a `jsonSchema` része pedig a bővítetlené, akkor a `tools/list` kimenete bájtra azonos a mai `z.object` kimenetével, a kezelő mégis megkapja az `account` értékét. A mai `z.object` az ismeretlen mezőt szó nélkül eldobja.
- A `registerTool` `_meta` mezője változatlanul megjelenik a `tools/list` válaszában.
- `node -e "process.getBuiltinModule('node:fs').cpSync(…)"` Windowson is működik, és hiányzó forrásnál hibával áll le.
- nodemailer 11: a `createTransport(options)` objektumának van `verify()` hívása, a visszautasított belépés hibakódja `EAUTH`.
- A `TokenService.issue` visszavont engedélyezésre `invalid_grant` hibát ad, ezért az engedélyezés visszavonása a még be nem váltott code-ot is érvényteleníti (az engedélyezés már a belépéskor létrejön).

## Review Focus

1. **Futó kérés és közben megváltozott kapcsolat:** a régi pillanatképpel futó kérés nem küldheti az új jelszót a régi hostra, és nem nyithat olyan kapcsolatot, amelyet az új kérések kapnak meg. Teszt: Task 3, Task 9.
2. **Régi engedélyezés egy új végponton:** ha egy slughoz (például egy korábban a YAML-ból kivett fiókéhoz) maradt élő engedélyezés, az ugyanilyen címmel létrehozott új végpont nem örökli. Teszt: Task 9.
3. **Elhagyott megtartott jelszó:** ha a tulajdonos egy sikertelen mentés után új űrlapot nyit és üresen hagyja a jelszót, a régi elmentett jelszó marad, nem az imént félretett. Teszt: Task 17.
4. **20 másodperces teszt alatt változó adat:** ha a fiókot közben törölték, vagy a nevét más kapta meg, a mentés hibát ad és nem ír; a teszt eredménye csak ahhoz a kapcsolathoz íródik, amelyet kipróbált. Teszt: Task 9, Task 17.
5. **Olvashatatlan `accounts.yaml`:** a „nincs ilyen fájl” nulla fiókos indulás, de jogosultsági hiba vagy könyvtár a fájl helyén megállítja az indulást, és nem üres szervert ad. Teszt: Task 8.

---

## Fájlszerkezet

| Fájl                                                                                                     | Felelősség                                                               |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `src/config/types.ts`                                                                                    | `Account` (kulcs, azonosító, név, érvényes szint), `PasswordLookup`      |
| `src/config/names.ts` (új)                                                                               | `NAME_PATTERN` (azonosító és slug), `DISPLAY_NAME_MAX_CHARS`, `foldName` |
| `src/config/levels.ts`                                                                                   | `effectiveLevel`                                                         |
| `src/config/runtime.ts`                                                                                  | `parseDataKey`, admin beállítások                                        |
| `src/config/snapshot.ts` (új)                                                                            | `Snapshot`, `Endpoint`, `buildSnapshot`                                  |
| `src/config/registry.ts` (új)                                                                            | Minden módosítás: ellenőrzés, tranzakció, pillanatkép csere, visszavonás |
| `src/store/secret-box.ts` (új)                                                                           | AES-256-GCM, AAD, kulcsellenőrző érték                                   |
| `src/store/schema.ts` (új)                                                                               | A két séma DDL-je, verzióolvasás                                         |
| `src/store/grant-store.ts` (új)                                                                          | Engedélyezések és tokenek (séma 1 és 2, a CLI ezt nyitja)                |
| `src/store/store.ts`                                                                                     | `Store extends GrantStore`: belépési hibák, TOTP lépések                 |
| `src/store/config-store.ts` (új)                                                                         | Fiók, végpont, hozzáférés, `settings` sorok                              |
| `src/store/startup.ts` (új)                                                                              | Félretétel, migráció, import, kulcsellenőrzés                            |
| `src/store/backup.ts` (új)                                                                               | D74 másolat és ütemezés                                                  |
| `src/mail/access.ts` (új)                                                                                | `ToolDeps` egy pillanatképhez                                            |
| `src/mail/connection-test.ts` (új)                                                                       | D67 teszt és korlát                                                      |
| `src/tools/scope.ts`, `src/tools/*-tools.ts`, `src/server.ts`                                            | D63, D64, D75                                                            |
| `src/http/mcp-endpoints.ts` (új), `src/http/app.ts`, `src/http/oauth-routes.ts`, `src/auth/flow.ts`      | Pillanatképből élő nyilvános oldal                                       |
| `src/auth/credentials.ts` (új), `src/auth/limiter.ts`                                                    | Közös jelszó és TOTP ellenőrzés, felületenkénti globális számláló        |
| `src/html.ts` (új)                                                                                       | `html` sablon alapértelmezett escape-eléssel                             |
| `src/admin/app.ts`, `session.ts`, `security.ts`, `forms.ts`, `log.ts` (új)                               | Admin útvonalak, munkamenet, fejlécek                                    |
| `src/admin/texts/{hu,en,index}.ts`, `src/admin/pages/{layout,sign-in,overview,account,endpoint}.ts` (új) | Szövegek és oldalak                                                      |
| `src/admin/static/{site.css,site.js,favicon.svg}` (új)                                                   | Statikus fájlok                                                          |
| `src/main.ts`, `package.json`, `Dockerfile`, `eslint.config.ts`                                          | Bekötés, build másolás, 8788                                             |

---

## 0. lépés: ág és Infra kérés (fő session, kód nélkül)

- [ ] `git switch -c phase-5-admin`, majd a spec és a terv commitja a kapun át: `docs(specs): add the admin interface design and plan`.
- [ ] Kérés az Infra sessionnek (`SendMessage`), a merge előtt teljesítendő:
  1. `MAILMCP_DATA_KEY`: 32 véletlen bájt base64 alakban, közvetlenül a titkosított env fájlba, kiírás nélkül. (A `data-key` parancs még nincs a futó image-ben, ezért pl. `openssl rand -base64 32`.) A kulcsról Alex Bitwardenben tart másolatot, mert a D74 mentés nélküle nem ad jelszót.
  2. `MAILMCP_ADMIN_URL=https://mailmcp.admin.csalex.dev`.
  3. Második útvonal a konténer 8788-as portjára `wg-only` védelemmel. A 8787-es útvonal nem változik.
  4. Visszajelzés: a két változó megvan a futó konténerben (csak a nevük), a jelenlegi image egészséges, az admin hostnév a nyilvános hálózatról nem érhető el (WireGuardról most 502 a helyes válasz).
- [ ] **Kapu:** a visszajelzés nélkül a PR nem mehet be. A fejlesztés közben elindulhat.

---

### Task 1: Állandó eszközszövegek (D75)

**Model:** `sonnet`

**Files:**

- Modify: `src/tools/scope.ts` (`accountIdSchema`), `src/tools/send-tools.ts` (a `send` `account` mezője)
- Create: `tests/unit/tool-texts.test.ts`, `tests/unit/__snapshots__/tool-texts.test.ts.snap`
- Modify: `tests/unit/tools.test.ts` (a „describes every account in the account parameter and in list_accounts” teszt)

**Interfaces:**

- Produces: `accountIdSchema(accounts)` leírása mindig `ACCOUNT_PARAM_DESCRIPTION = 'Account id, as list_accounts lists them.'`; a `send`-é ehhez fűzve: ` Required for a new mail; with draftId it must match the draft's account.`

- [ ] **Step 1: Az egyfiókos végpont rögzítése a kód módosítása előtt.** A `tool-texts.test.ts` egy InMemoryTransport klienssel lekéri a listát, és eszközönként `{ name, title, description, params }` alakra hozza, ahol a `params` a legfelső szintű paraméterek neve és leírása. `it('pins every text of a single-account endpoint')` → `toMatchSnapshot()`. Futtasd a mai kódon, így a pillanatkép a mai szöveg.
- [ ] **Step 2: Bukó tesztek**

```ts
it('pins every text of the shared endpoint', …toMatchSnapshot());
it('keeps every text when level, address, provider or description of an account changes', async () => {
  // both accounts at "send"; then one gets another description, address and provider
  expect(await texts(changed)).toEqual(await texts(original));
});
it('keeps the texts of the tools that remain when a level drops', …) // send → read: the kept tools' texts are equal
```

Az egyfiókos végponton a cím szándékosan része a szövegnek (D53), ezért a második teszt a közös végpontra szól; az egyfiókosra csak a szint és a leírás változását nézi.

- [ ] **Step 3:** `pnpm vitest run tests/unit/tool-texts.test.ts` → a közös végpont tesztje FAIL, az egyfiókos rögzítés PASS.
- [ ] **Step 4:** Implementáció a fenti két szöveggel. Az `enum` marad. Az `accountSummary` csak az `instructions`-ben használt.
- [ ] **Step 5:** `pnpm test:unit` → PASS, és az egyfiókos rész a pillanatképben **nem változott**.
- [ ] **Step 6: Stage.** Javasolt üzenet: `feat(tools): keep tool texts independent of the account settings`

---

### Task 2: Belső kulcs az AI azonosító mellett (D54)

**Model:** `opus`

**Files:**

- Modify: `src/config/types.ts`, `src/config/load.ts`, `src/config/schema.ts` (az `owner` opcionális és figyelmen kívül marad, hogy az éles YAML importálható legyen)
- Modify: `src/ids.ts` (csak kommentek: a ref `account` mezője kulcs), `src/mail/imap-provider.ts`, `src/mail/imap-writer.ts`, `src/mail/message-parts.ts`, `src/mail/ref-checks.ts`, `src/aggregate/search.ts`, `src/tools/{scope,read-tools,write-tools,send-tools,gmail-lookup}.ts`, `src/main.ts`, `src/log.ts` (komment)
- Create: `tests/unit/account-fixture.ts`; Modify: minden teszt és script, amely `Account`-ot épít (`tests/unit/{addresses,compose,gmail-provider,gmail-writer,imap-client,imap-provider,imap-writer,levels,smtp-sender}.test.ts`, `tests/unit/auth-fixture.ts`, `tests/integration/greenmail-client.ts`, `scripts/attachment-memory-server.ts`, ahol a fordító jelzi)

**Interfaces:**

```ts
export interface Account {
  /** Internal key: never changes, never shown. Message, thread and cursor ids carry it (D54). */
  key: string;
  /** Changes whenever the connection or the password changes (Task 3). */
  connectionKey: string;
  /** The id the AI uses; the owner can change it. */
  id: string;
  /** Display name. */
  name: string;
  address: string;
  username: string;
  provider: Provider;
  /** The level in force where this object is used: the limit, or the endpoint's effective level. */
  level: AccessLevel;
  askBeforeSend: boolean;
  signature: string | undefined;
  description: string | undefined;
  imap: ServerAddress;
  smtp: ServerAddress;
  mailboxes: MailboxOverrides;
}
// tests/unit/account-fixture.ts
export function testAccount(overrides?: Partial<Account>): Account; // key, id, name: 'a'
```

- `loadConfig`: `key = connectionKey = id = name = entry.id`, `askBeforeSend: true` (D57). Az `owner` az `Account`-ból és a `Config`-ból eltűnik.
- `ToolDeps.providerFor(accountKey)`, `writerFor(accountKey)`; a `ScopeHelpers`: `byKey(key): Account`, `byId(id): Account`. A `LogRecord.account` a kulcs.

**A szétválasztás szabálya:** ami azonosítóba kerül, összehasonlít, térképkulcs vagy `Deps` paraméter: `key`. Ami a modellnek vagy a hibaüzenetben megy ki (`MessageSummary.account`, `errors[].account`, `list_accounts`, `MailError` szövegek): `id`. A `pool.ts`, `client.ts`, `smtp/sender.ts` kulcsait a Task 3 rendezi, itt `account.key`-re váltanak.

- [ ] **Step 1: Bukó tesztek**, olyan fiókkal, amelynek `key: 'k1'`, `id: 'office'`:
  - `ids.test.ts` nem változik (a formátum marad, `v: 1`).
  - `imap-provider.test.ts`: `it('puts the key into ids and the AI id into the account field')` → `decodeMessageId(m.id).account === 'k1'`, `m.account === 'office'`; ugyanez szál- és piszkozatazonosítóra.
  - `imap-writer.test.ts`: `it('gives new message ids the key')` (`createDraft`, `move`, küldött másolat).
  - `aggregate.test.ts`: `it('keeps the cursor by key and names a failed account by its id')`.
  - `tools.test.ts`: `it('still reads a message id issued before a rename')`: ugyanaz a kulcs, `id: 'old'` → `'new'`, a régi azonosító működik; `it('never sends an id to another account that took over the old AI id')`: `k1` átnevezve, `k2` megkapja a régi nevet, a régi azonosító a `k1` fiókot éri el.
  - `tools.test.ts`: `it('does not show the key when an id belongs to an account outside the endpoint')` → a szöveg `This id belongs to an account that is not available on this endpoint.`, benne nincs `k9`. A két meglévő, a fiókot megnevező elvárás (`write-tools.test.ts`) ehhez igazodik.
  - `ref-checks`: az `invalid_argument` szövege `This id does not belong to account "office".`
  - `config.test.ts`: `it('accepts a file with or without owner')`.
- [ ] **Step 2:** `pnpm test:unit` → FAIL.
- [ ] **Step 3:** Implementáció. A végén `grep -rn "account\.id\|\.id)" src` minden találatát nézd át a szabály szerint, és a listát tedd a jelentésbe.
- [ ] **Step 4:** `pnpm lint && pnpm typecheck && pnpm test` → PASS (az integrációs tesztek is), a Task 1 pillanatképei változatlanok.
- [ ] **Step 5: Stage.** Javasolt üzenet: `refactor(config): separate the internal account key from the AI id`

---

### Task 3: Kapcsolatok a `connectionKey` szerint, lezárás (D66)

**Model:** `opus`

**Files:**

- Modify: `src/config/types.ts` (`PasswordLookup`), `src/config/load.ts`, `src/imap/pool.ts`, `src/imap/client.ts`, `src/smtp/sender.ts`, `src/main.ts`, `src/imap/mailboxes.ts` (D58 szöveg)
- Test: `tests/unit/{pool,imap-client,smtp-sender,mailboxes,config}.test.ts`

**Interfaces:**

- Produces: `type PasswordLookup = (account: Account) => string`; `ImapPool.retire(connectionKey: string): void`; `export function isCredentialRejection(err: Error): boolean` a `pool.ts`-ből.
- A pool mindkét térképe (`#entries`, `#loginBlockedUntil`) `account.connectionKey` szerint. A `retire` törli a várakozást, és a kapcsolatot azonnal vagy az utolsó futó művelet után zárja (`logoutEntry`).

- [ ] **Step 1: Bukó tesztek** (`pool.test.ts`):

```ts
it('retire logs out an idle connection at once');
it('retire lets a running operation finish, then logs out'); // logout not called before the fn resolves
it('a new connectionKey is not held back by the old login back-off');
it('retire clears the back-off of the connection');
it('an old account object never shares a connection with the new one'); // same key, other connectionKey → 2 connects
```

`mailboxes.test.ts`: `it('names the folder and not accounts.yaml when a special folder is missing')`.

- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** `pnpm test:unit` → PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(imap): retire a connection when its account changes`

---

### Task 4: Végpont szerinti eszközök: `account` ellenőrzés, nulla fiók, jóváhagyás kérése (D63, D64)

**Model:** `opus`

**Files:**

- Modify: `src/tools/scope.ts`, `src/tools/{read-tools,write-tools,send-tools}.ts`, `src/server.ts`, `src/http/app.ts`
- Test: `tests/unit/{tools,write-tools,send-tools,tool-texts}.test.ts`

**Interfaces:**

```ts
export interface ToolScope {
  accounts: readonly Account[]; // with their effective level
  /** The built-in /mcp: always takes the account parameter and has no title (D63). */
  builtIn: boolean;
  /** Display name of the endpoint, for the server title; unused when builtIn. */
  name: string;
}
/** The account of an endpoint that names it in its texts instead of taking a parameter (D53). */
export function singleAccount(scope: ToolScope): Account | undefined; // !builtIn && accounts.length === 1
```

- `scopeHelpers`: `requestedKey(requested): string | null` (log, sosem dob), `onlyAccount(requested): Account`. Ha `requested` meg van adva, mindig `byId`, egyfiókos végponton is; ha nincs, a `singleAccount`; ha az sincs, `invalid_argument`.
- Az egyfiókos végpont sémája (mérve, lásd „Könyvtár tények”):

```ts
/**
 * The schema of an account-taking tool where the account is implied. The parameter is not listed,
 * so the texts stay as they are, but a client with an older tool list may still send it: it must
 * reach the handler to be checked, not be dropped (D63).
 */
export function withUnlistedAccount<T extends z.ZodRawShape>(fields: T) {
  const listed = z.object(fields);
  const accepted = z.object({ ...fields, account: z.string().optional() });
  return { '~standard': { ...accepted['~standard'], jsonSchema: listed['~standard'].jsonSchema } };
}
```

- Az `accountSummary` a nevet is adja, ha eltér az azonosítótól: `bohem = Bohém Bár, info@example.org (IMAP, draft): …`. A `list_accounts` elemei kapnak egy `name` mezőt.
- `serverInstructions` nulla fióknál: `No mail account is available on this endpoint. The owner can give it access in the MailMCP admin interface.` Ilyenkor a `buildMcpServer` csak a `list_accounts` eszközt regisztrálja.
- `askMeta(accounts): { _meta: { 'anthropic/requiresUserInteraction': true } } | object`: a `send`, `reply`, `forward` kapja, ha a Küldés szintű fiókok bármelyikénél `askBeforeSend`.

- [ ] **Step 1: Bukó tesztek**

```ts
// each account-taking tool: search, list_labels, list_drafts, create_draft, manage_label, send
it.each(TOOLS)('%s on a single-account endpoint refuses a foreign account'); // unknown_account, no provider or writer call
it.each(TOOLS)('%s on a single-account endpoint accepts its own id or none');
it('send with a stale account never leaves from the remaining account'); // writer.send not called
it('takes the account parameter on /mcp with one account');
it('takes the account parameter on an endpoint with two accounts, titled by its name'); // title 'MailMCP Office'
it('offers only list_accounts, empty, without accounts, and says so');
it('marks send, reply and forward when one sending account asks'); // mixed endpoint; no other tool has _meta
it('has no mark when the asking account cannot send here'); // effective level draft
it('refuses by the effective level'); // limit send, endpoint read → send is not listed
```

- [ ] **Step 2:** FAIL. **Step 3:** Implementáció; az `app.ts` a mai két scope-ot az új alakban adja át (`/mcp`: `builtIn: true`; fiókonként `builtIn: false`, `name: account.name`).
- [ ] **Step 4:** `pnpm test:unit` → PASS. A Task 1 egyfiókos pillanatképe **változatlan**, a `tool-texts` a teljes `inputSchema`-t is összeveti egy `z.object`-tel készült változattal.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(tools): check the account on every endpoint and ask before sending`

---

### Task 5: Titkosítás és `data-key` (D55)

**Model:** `opus`

**Files:**

- Create: `src/store/secret-box.ts`, `tests/unit/secret-box.test.ts`
- Modify: `src/config/runtime.ts` (`parseDataKey`, még nem kötelező a `loadRuntime`-ban), `src/cli.ts`, `tests/unit/{runtime,cli}.test.ts`

**Interfaces:**

```ts
export const DATA_KEY_BYTES = 32;
export function newDataKey(): string; // base64
/** What a stored password is bound to; every field is authenticated (D55). */
export type PasswordBinding = Pick<Account, 'key' | 'provider' | 'username' | 'imap' | 'smtp'>;
export class SecretBox {
  constructor(key: Buffer);
  sealPassword(password: string, binding: PasswordBinding): Uint8Array;
  openPassword(sealed: Uint8Array, binding: PasswordBinding): string; // throws MailError 'config_invalid'
  sealCheck(): Uint8Array;
  opensCheck(sealed: Uint8Array): boolean;
}
/** The random iv in hex. A new one per sealing, so it names the connection's current version. */
export function connectionKeyOf(sealed: Uint8Array): string;
```

Formátum: `0x01 | iv (12) | tag (16) | ciphertext`. Az AAD egyértelmű kódolású, tehát mezők nem csúszhatnak egymásba:

```ts
const aad = (b: PasswordBinding) =>
  Buffer.from(
    JSON.stringify([
      'mailmcp-password',
      b.key,
      b.provider,
      b.username,
      b.imap.host,
      b.imap.port,
      b.smtp.host,
      b.smtp.port,
    ]),
  );
const CHECK_AAD = Buffer.from(JSON.stringify(['mailmcp-key-check']));
```

A visszafejtés `authTagLength: 16` beállítással megy, mint a `flow.ts` `open` függvényében. A `connectionKey` azért lehet az iv, mert a D56 minden kapcsolati változásnál új jelszóbeírást, tehát új titkosítást kér.

- `parseDataKey(text): Buffer`: szigorú base64, pontosan 32 bájt (dekódolás, majd visszakódolás egyezik). Hiba: `MAILMCP_DATA_KEY must be 32 bytes in base64. Create one with the data-key command.` Az érték nem jelenik meg.
- CLI: `data-key` → stdout a kulcs, stderr egy sor, hová kerül, és hogy nélküle a mentett jelszavak elvesznek. `USAGE` bővül.

- [ ] **Step 1: Bukó tesztek:** `opens what it sealed`; `seals the same password differently each time`; `it.each` minden kötött mezőre: `refuses a password whose %s changed`; `refuses a flipped byte` (iv, tag, ciphertext); `refuses another key`; `refuses a row moved to another account`; `names no secret in its errors`; `parseDataKey`: 31 bájt, 33 bájt, szemét utótag, url-safe alak elutasítva; `data-key prints a key parseDataKey accepts`.
- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(store): encrypt mailbox passwords with a data key`

---

### Task 6: Séma 2 és a tárolók szétválasztása

**Model:** `opus`

**Files:**

- Create: `src/store/schema.ts`, `src/store/grant-store.ts`, `tests/unit/schema.test.ts`, `tests/unit/store-fixture.ts`
- Modify: `src/store/store.ts`, `src/cli.ts` (`withStore`), `tests/unit/{store,cli}.test.ts`

**Interfaces:**

```ts
// schema.ts
export const SCHEMA_VERSION = 2;
export function openRaw(path: string): DatabaseSync; // mkdir, busy_timeout, WAL, foreign_keys; no schema change
export function schemaVersion(db: DatabaseSync): number;
export function createSchema(db: DatabaseSync): void; // empty file → version 2; call inside a transaction
export function migrateFrom1(db: DatabaseSync): void; // 1 → 2; call inside a transaction
export function inTransaction<T>(db: DatabaseSync, run: () => T): T; // BEGIN IMMEDIATE, COMMIT, ROLLBACK on throw
// grant-store.ts
export class GrantStore {
  constructor(db); /* the grant and token methods of today's Store */
  liveGrants(resource: string, now: number): GrantRow[];
  revokeByResource(resource: string, at: number): number;
  static openExisting(path: string): { grants: GrantStore; close(): void };
}
// store.ts
export class Store extends GrantStore {
  constructor(db); /* login failures, TOTP steps */
}
```

A séma 2 új részei (a mai négy tábla marad):

```sql
ALTER TABLE login_failures ADD COLUMN surface TEXT NOT NULL DEFAULT 'public';
CREATE TABLE accounts (
  key TEXT PRIMARY KEY, position INTEGER NOT NULL,
  id TEXT NOT NULL UNIQUE, name TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL, username TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('gmail', 'imap')),
  imap_host TEXT NOT NULL, imap_port INTEGER NOT NULL,
  smtp_host TEXT NOT NULL, smtp_port INTEGER NOT NULL,
  password BLOB NOT NULL,
  description TEXT, signature TEXT, mailboxes TEXT NOT NULL,
  limit_level TEXT NOT NULL CHECK (limit_level IN ('read', 'draft', 'send')),
  ask_before_send INTEGER NOT NULL CHECK (ask_before_send IN (0, 1)),
  test_result TEXT CHECK (test_result IN ('ok', 'rejected', 'unreachable')), tested_at INTEGER
);
CREATE TABLE endpoints (
  key TEXT PRIMARY KEY, position INTEGER NOT NULL,
  slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL
);
CREATE TABLE endpoint_access (
  endpoint_key TEXT NOT NULL REFERENCES endpoints (key) ON DELETE CASCADE,
  account_key TEXT NOT NULL REFERENCES accounts (key) ON DELETE CASCADE,
  level TEXT NOT NULL CHECK (level IN ('read', 'draft', 'send')),
  PRIMARY KEY (endpoint_key, account_key)
);
CREATE TABLE settings (name TEXT PRIMARY KEY, value BLOB NOT NULL);
```

Élő engedélyezés (D61):

```sql
SELECT g.* FROM grants g WHERE g.resource = ? AND g.revoked_at IS NULL AND EXISTS (
  SELECT 1 FROM tokens t WHERE t.grant_id = g.id AND t.kind = 'refresh'
    AND t.used_at IS NULL AND t.expires_at > ?) ORDER BY g.created_at DESC, g.rowid DESC
```

- A `settings` nevei: `key_check` és `import_done` (Task 7, 8). A `createSchema` és a `migrateFrom1` után a két séma `sqlite_master` tartalma egyezzen: a `login_failures` mindkét úton azonos oszlopsorrendű.
- A futó szerver ebben a feladatban még az 1-es sémán marad: a `Store.open` ma is ismert viselkedése nem változik, a 2-es sémát csak a tesztek (`store-fixture.ts`, `openTestStore(): { db, store }`) és a CLI látja. A `Store` minden mai utasítása mindkét sémán érvényes, a `surface` oszlopot csak a Task 15 kezdi használni. A `Store.open` a Task 11-ben szűnik meg, így a T6-T10 bármelyik commitja telepíthető, és a séma csak a félretétellel együtt emelkedik.
- A CLI az 1-es és a 2-es sémát fogadja el, mást hibával utasít el, és egyiket sem írja át.

- [ ] **Step 1: Bukó tesztek:** `migrates version 1 with its grants and tokens` (a v1 DDL a teszt saját, befagyasztott másolata); `a new database and a migrated one have the same schema`; `rolls back version and tables when the migration throws`; `refuses a newer version`; `tokens list and revoke work on version 1 and leave it at version 1`; `the CLI refuses an empty database file`; `liveGrants leaves out revoked, expired and already rotated grants`; `revokeByResource touches only that resource`; `Store works on a database of either version`.
- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** `pnpm test:unit` → PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(store): add schema 2 for accounts and endpoints`

---

### Task 7: Konfigtároló, érvényes szint és pillanatkép (D60, D65)

**Model:** `opus`

**Files:**

- Create: `src/store/config-store.ts`, `src/config/snapshot.ts`, `src/config/names.ts`, `tests/unit/{config-store,snapshot}.test.ts`
- Modify: `src/config/levels.ts`, `src/config/schema.ts` (a minta a `names.ts`-ből), `src/auth/resources.ts` (`accountMcpPath` → `endpointPath(slug)`), `tests/unit/levels.test.ts`

**Interfaces:**

```ts
export interface AccountRow extends Omit<Account, 'connectionKey' | 'level'> {
  limit: AccessLevel;
  sealedPassword: Uint8Array;
  test: { result: 'ok' | 'rejected' | 'unreachable'; at: number } | null;
}
export interface EndpointRow {
  key: string;
  slug: string;
  name: string;
  access: ReadonlyMap<string, AccessLevel>;
}
export class ConfigStore {
  constructor(db: DatabaseSync);
  accounts(): AccountRow[];
  endpoints(): EndpointRow[]; // by position
  insertAccount(row: AccountRow): void;
  updateAccount(row: AccountRow): void;
  deleteAccount(key: string): boolean;
  insertEndpoint(row: EndpointRow): void;
  updateEndpoint(row: EndpointRow): void;
  deleteEndpoint(key: string): boolean;
  setAccess(endpointKey: string, accountKey: string, level: AccessLevel | null): void;
  setting(name: SettingName): Uint8Array | undefined;
  setSetting(name: SettingName, value: Uint8Array): void;
}
// levels.ts
export function effectiveLevel(limit: AccessLevel, own: AccessLevel | null): AccessLevel | null;
// snapshot.ts
export const BUILT_IN_ENDPOINT_KEY = 'mcp';
export interface Endpoint {
  key: string;
  slug: string | null;
  name: string;
  path: string;
  resource: string;
  accounts: readonly Account[]; // effective level; None left out
  own: ReadonlyMap<string, AccessLevel>; // the endpoint's own settings, for the admin
}
export interface Snapshot {
  accounts: readonly AccountRow[];
  /** The objects the mail layer works with, level = limit; the same object in every map. */
  mailAccounts: ReadonlyMap<string, Account>;
  endpoints: readonly Endpoint[]; // the built-in one first
  byPath: ReadonlyMap<string, Endpoint>;
  byResource: ReadonlyMap<string, Endpoint>;
}
export function buildSnapshot(
  accounts: readonly AccountRow[],
  endpoints: readonly EndpointRow[],
  publicUrl: URL,
): Snapshot;
```

- Az `Account.connectionKey` a `connectionKeyOf(row.sealedPassword)`.
- Az új belső kulcs `randomBytes(8).toString('hex')`; a beépített `mcp` kulcs nem lehet végponté (a generált kulcs 16 karakteres).
- `foldName(name)`: `trim`, `normalize('NFC')`, `toLocaleLowerCase('hu')`; a megjelenő nevek egyedisége eszerint.

- [ ] **Step 1: Bukó tesztek:** `effectiveLevel` mind a 12 kombinációja `it.each`-csel; `round-trips an account and an endpoint`; `deleting an account keeps the endpoints and removes its access`; `the built-in endpoint reaches every account at its limit`; `an endpoint reaches an account at the lower of the two levels and remembers its own`; `an endpoint without accounts is still served`; `resources come from the public URL`.
- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(config): build an immutable snapshot of accounts and endpoints`

---

### Task 8: Indulás: félretétel, migráció, import (D55, D57)

**Model:** `opus`

**Files:**

- Create: `src/store/startup.ts`, `tests/unit/startup.test.ts` (valódi fájlokkal, `mkdtemp` könyvtárban)

**Interfaces:**

```ts
export const V1_COPY_NAME = 'mailmcp-v1.sqlite';
export interface StartupResult {
  db: DatabaseSync;
  imported: number;
  leftoverFile: boolean;
}
export async function openDatabase(options: {
  dataDir: string;
  box: SecretBox;
  accountsFile: string;
  env: Env;
}): Promise<StartupResult>;
export function importRows(
  config: Config,
  box: SecretBox,
): { accounts: AccountRow[]; endpoints: EndpointRow[] };
```

**A sorrend kötött**, mert hibás import után az adatbázisnak 1-es sémájúnak kell maradnia:

```ts
const db = openRaw(storePath(dataDir));
const version = schemaVersion(db);                       // 0, 1 or 2; anything newer throws
const imported = version === 2 && hasSetting(db, 'import_done');
if (version === 2) assertKey(db, box);                   // before anything is written
// 1. everything that can be wrong in the file or the environment fails here, before any write
const config = imported ? undefined : await readConfig(accountsFile, env); // undefined only for ENOENT
// 2. the old database, WAL included, to a temporary name, then renamed
if (version === 1) await setAside(db, dataDir);
// 3. one transaction: schema, key check, rows, marker
inTransaction(db, () => {
  if (schemaVersion(db) !== version) throw new Error('Another process changed the database.');
  if (version === 0) createSchema(db);
  if (version === 1) migrateFrom1(db);
  const store = new ConfigStore(db); // its statements need the tables of version 2
  if (version !== 2) store.setSetting('key_check', box.sealCheck());
  if (config !== undefined) { insertRows(importRows(config, box)); store.setSetting('import_done', …); }
});
```

- `importRows`: a kulcs, az azonosító és a név a YAML `id`; `limit = level`; `askBeforeSend: true`; végpontonként új véletlen kulcs, `slug = name = id`, `access: { [id]: level }`.
- Rossz kulcs: `MAILMCP_DATA_KEY does not match this database. Use the key it was created with.`
- Hiba esetén a `db` bezárul. A `leftoverFile` igaz, ha az import már korábban lezajlott, és a fájl még létezik (csak létezésvizsgálat, olvasás nincs).

- [ ] **Step 1: Bukó tesztek:**

```ts
it('imports accounts, passwords and one endpoint per account');
it('keeps grants valid: the resources of the imported endpoints equal the old ones');
it('a broken file, or a missing password, stops the start and leaves version 1 untouched'); // user_version 1, no v1 copy
it('sets the version 1 database aside with the content of its WAL');
it('rolls everything back when the import fails half-way'); // a throwing SecretBox
it('does not import twice, not even after every account was deleted');
it('starts with zero accounts without a file and still imports it later');
it('stops when the file exists but cannot be read'); // a directory at its place
it('refuses a wrong data key and changes nothing');
it('reports a leftover file without reading it');
```

- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(store): import accounts.yaml once at the first start`

---

### Task 9: `Registry`: módosítások, pillanatkép csere, visszavonás (D56, D59-D61, D65)

**Model:** `opus`

**Files:**

- Create: `src/config/registry.ts`, `tests/unit/registry.test.ts`

**Interfaces:**

```ts
export type FieldError = 'invalid' | 'taken' | 'locked' | 'required' | 'password_again';
export type Result<T> =
  { ok: true; value: T; changed: string[] } | { ok: false; errors: Record<string, FieldError> };
export interface AccountInput {
  id: string;
  name: string;
  address: string;
  username: string;
  provider: Provider;
  imap: ServerAddress;
  smtp: ServerAddress;
  description: string | undefined;
  signature: string | undefined;
  limit: AccessLevel;
  askBeforeSend: boolean;
}
export interface EndpointInput {
  slug: string;
  name: string;
  access: ReadonlyMap<string, AccessLevel>;
}

export class Registry {
  constructor(deps: {
    db: DatabaseSync;
    box: SecretBox;
    publicUrl: URL;
    clock: Clock;
    logError: (err: Error) => void;
  });
  current(): Snapshot;
  onChange(listener: (change: { previous: Snapshot; current: Snapshot }) => void): void;
  /** For the IMAP and SMTP layers. Opens the password the account object itself was built with. */
  readonly passwordFor: PasswordLookup;
  checkAccount(
    key: string | null,
    input: AccountInput,
    passwordTyped: boolean,
  ): Record<string, FieldError>;
  saveAccount(
    key: string | null,
    input: AccountInput,
    password: string | undefined,
    test: TestRecord | null,
  ): Result<string>;
  setLimit(key: string, level: AccessLevel): Result<string>;
  deleteAccount(key: string): boolean;
  setTest(key: string, connectionKey: string, test: TestRecord): boolean;
  saveEndpoint(key: string | null, input: EndpointInput): Result<string>;
  setAccess(endpointKey: string, accountKey: string, level: AccessLevel | null): Result<string>;
  deleteEndpoint(key: string): boolean;
  liveGrants(endpointKey: string): GrantRow[];
}
```

**Kötött döntések**

- Minden módosítás egy `inTransaction`: ellenőrzés a friss sorokon, írás, **majd még a tranzakción belül `buildSnapshot`**. A csere a COMMIT után, a figyelők a csere után futnak; egy hibázó figyelő a mentést nem teszi sikertelenné, a hiba osztálya a logba kerül.
- `passwordFor`: `WeakMap<Account, Uint8Array>` a pillanatkép `mailAccounts` objektumaihoz, és a visszafejtés az objektum saját hostjával megy. Így a régi pillanatképpel futó kérés a régi jelszót kapja a régi hosthoz, az új jelszót soha (Review Focus 1).
- D56: `password_again`, ha `address`, `provider`, `username`, valamelyik host vagy port változik, és nincs új jelszó. A felhasználónév üresen a cím. Gmailnél a szerverek `GMAIL_IMAP` és `GMAIL_SMTP`, a beküldött érték nem számít. Csak a változatlan kapcsolat tartja meg a `sealedPassword`-öt, minden új jelszó új iv-vel titkosul.
- Az első felületen felvett fiók beírja az `import_done` jelet (D57).
- Slug (D61):

```ts
// inside the transaction of saveEndpoint
if (old !== undefined && old.slug !== input.slug) {
  if (grants.liveGrants(resourceOf(old.slug), now).length > 0) return fail({ slug: 'locked' });
  grants.revokeByResource(resourceOf(old.slug), now); // signed in, but the code not redeemed yet
}
// A resource that starts to exist must not inherit a grant from an earlier endpoint of this URL.
if (old?.slug !== input.slug) grants.revokeByResource(resourceOf(input.slug), now);
```

A `deleteEndpoint` ugyanígy visszavonja az erőforrás minden engedélyezését. A `/mcp` nem szerkeszthető és nem törölhető.

- [ ] **Step 1: Bukó tesztek:**

```ts
it('a request that kept the old snapshot sees the old account; the next one sees the new');
it.each(CONNECTION_FIELDS)('asks for the password again when %s changes');
it('keeps the saved password when only name, id, signature or limit changes'); // same connectionKey
it('an old account object opens the old password, never the new one');
it('refuses a taken id, a name that differs only in case, and a taken slug');
it('gives a freed id to another account without moving its mail ids'); // keys differ
it('a new account is reachable on /mcp only');
it('raising the limit again gives the endpoints their own level back');
it('locks the slug while a refresh token is live, and moves it afterwards');
it('changing the slug revokes a sign-in whose code was not redeemed yet');
it('deleting an endpoint revokes all grants of its resource and no other');
it('a new endpoint does not inherit a live grant left on its URL');
it('a failing write leaves snapshot and database as they were');
it('a failing listener does not fail the save');
it('setTest ignores the result of a connection that changed meanwhile');
it('saving a deleted account fails and writes nothing');
it('the first account from the interface closes the import');
```

- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(config): change accounts and endpoints at run time`

---

### Task 10: A nyilvános oldal pillanatképből (D61, D62, D65)

**Model:** `opus`

**Files:**

- Create: `src/http/mcp-endpoints.ts`, `src/mail/access.ts`, `tests/unit/{mcp-endpoints,mail-access}.test.ts`
- Modify: `src/http/app.ts`, `src/http/oauth-routes.ts`, `src/auth/flow.ts`, `src/auth/login-page.ts`, `src/auth/resources.ts` (`resourceUrls` megszűnik), `src/main.ts`, `scripts/attachment-memory-server.ts`
- Test: `tests/unit/{auth-fixture,http,flow,oauth-routes,oauth-e2e,resources,login-page}.test.ts`

**Interfaces:**

```ts
// access.ts: one ToolDeps per snapshot, memoized in a WeakMap<Snapshot, ToolDeps>
export function mailAccess(pool: ImapPool, smtp: SmtpSend, log: Logger): (snapshot: Snapshot) => ToolDeps;
// app.ts
export function createApp(options: { publicUrl: URL; current: () => Snapshot; depsFor: (s: Snapshot) => ToolDeps;
  oauth: …; logError: HttpErrorLogger }): { app: Hono; snapshotChanged: () => void };
// flow.ts: replaces AuthorizationFlowDeps.resources
endpointFor: (resource: string) => { key: string; name: string | null } | undefined; // null name: the built-in /mcp
```

- `McpEndpoints`: végpontonként egy kezelő, kulcsa a végpont kulcsa és az erőforrása. A kérés elején **egyszer** olvasott pillanatkép az `AsyncLocalStorage`-ban utazik a factoryig, így a token ellenőrzése közben történt csere nem keveredhet bele.

```ts
serve(path: string, request: Request): Promise<Response> | undefined {
  const snapshot = this.current();
  const endpoint = snapshot.byPath.get(path);
  if (endpoint === undefined) return undefined; // 404 before the token is looked at
  const server = this.serverOf(endpoint);       // gate + handler, created on first use
  return server.run({ endpoint, deps: this.depsFor(snapshot) }, request); // gate, then storage.run(…, handler.fetch)
}
```

- `snapshotChanged()`: a megszűnt vagy új erőforrású végpontok kezelője kikerül a térképből, és csak az utolsó futó kérése után kap `close()`-t, mert a `close()` megszakítaná; a többin `notify.toolsChanged()`.
- `flow.ts`: a `Binding` és a `pendingSchema` kap egy `endpointKey` mezőt. `stillServed(binding)` = `endpointFor(binding.resource)?.key === binding.endpointKey`. `complete`: hamisnál `UNKNOWN_REQUEST` hibaoldal, még a limiter és a jelszó előtt. `redeem`: a többi ellenőrzés után hamisnál `revokeGrant`, majd `invalid_grant`.
- A `LoginView` kap `endpointName: string | null` mezőt, az oldal az erőforrás mellett írja ki, escape-elve.
- A PRM dokumentum kérésenként készül a `byPath`-ból, tartalma a mai.
- A `main.ts` ebben a lépésben még a YAML-ból él: `buildSnapshot(importRows(config, box)…)`, ahol a `box` egy indulásonként véletlen kulcsú `SecretBox`. Így a commit önmagában telepíthető, és még nem kér `MAILMCP_DATA_KEY`-t. A Task 11 cseréli le.

- [ ] **Step 1: Bukó tesztek:**

```ts
it('serves an endpoint created after the start, with its metadata, and 404s a deleted one');
it('a token for /mcp/a stops working when a is deleted, also after a new endpoint takes the slug');
it(
  'a sign-in form opened before the endpoint was replaced gives an error page and creates no grant',
);
it('a code issued before the endpoint was replaced is not redeemed');
it('a code of an endpoint that changed its slug is not redeemed');
it('a request that started before a change answers from its own snapshot'); // change during the gate's await
it('deleting an endpoint does not abort its running call');
it('tells subscribed clients that the tools changed'); // notify spy per remaining handler
it('shows the display name on the sign-in page, escaped'); // name '<b>x</b>'
it('the token of one endpoint is refused on another and on /mcp'); // today's test, on slugs
```

- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** `pnpm lint && pnpm typecheck && pnpm test` → PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(http): serve endpoints from the current snapshot`

---

### Task 11: Átállás az adatbázisra (`main.ts`)

**Model:** `opus`

**Files:**

- Modify: `src/main.ts`, `src/config/runtime.ts` (`dataKey: Buffer`, kötelező), `src/log.ts` (`StartupRecord`), `.env.example` (`MAILMCP_DATA_KEY=`, a parancs nevével), `tests/unit/runtime.test.ts`
- Create: `tests/unit/main.test.ts`

**Bekötés:** `loadRuntime` → `new SecretBox(dataKey)` → `openDatabase` → `Store(db)`, `Registry` → pool és SMTP a `registry.passwordFor`-ral → `mailAccess` → `createApp`. `registry.onChange`: minden olyan `connectionKey`, amely az előző pillanatképben megvan, az újban nincs, `pool.retire`-t kap, majd `snapshotChanged()`. Naplósor: import után a fiókok száma; megmaradt `accounts.yaml` esetén figyelmeztetés; nulla fióknál, hogy nincs fiók.

- [ ] **Step 1: Bukó tesztek.** A `main.test.ts` valódi gyerekfolyamatot indít (`node --import tsx src/main.ts`), ideiglenes könyvtárral, szabad porton, kitalált fiókkal; levelezőszerver nem kell:
  - `it('stops without MAILMCP_DATA_KEY and names it')`: kilépési kód 1, az adatbázis nem jött létre.
  - `it('imports on the first start and serves the same endpoints after a restart without the file')`: mindkét indulásnál a `/mcp/a` tokennélküli kérése 401, a `/mcp/x` 404.
  - `runtime.test.ts`: `requires MAILMCP_DATA_KEY and never quotes it`; `health needs no data key`.
- [ ] **Step 2:** FAIL. **Step 3:** Implementáció; a `Store.open` és a Task 10 ideiglenes YAML pillanatképe törlődik (a tesztek a `store-fixture.ts`-re váltanak). **Step 4:** `pnpm test` → PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(server)!: keep accounts in the database`, törzs: `The server needs MAILMCP_DATA_KEY. accounts.yaml is read once, at the first start.`

---

### Task 12: Kapcsolat tesztelése (D67)

**Model:** `opus`

**Files:**

- Create: `src/mail/connection-test.ts`, `tests/unit/connection-test.test.ts`

**Interfaces:**

```ts
export type TestOutcome =
  | { result: 'ok' }
  | { result: 'rejected' | 'unreachable'; server: 'imap' | 'smtp' }
  | { result: 'limited' };
export class ConnectionTester {
  constructor(deps: {
    connectImap: (account: Account, password: string) => Promise<Pick<ImapClient, 'logout'>>;
    verifySmtp: (account: Account, password: string) => Promise<void>;
    clock: Clock;
    timeoutMs?: number;
  });
  test(account: Account, password: string): Promise<TestOutcome>;
}
export const TEST_TIMEOUT_MS = 20_000;
```

- Előbb IMAP, és SMTP csak sikeres IMAP után, így egy elírt jelszó egy hibás belépés. A 20 s a kettő együtt. Időtúllépésnél `unreachable`, a később mégis létrejövő IMAP kapcsolat kijelentkezik.
- `rejected`: IMAP-nál `isCredentialRejection`, SMTP-nél `code === 'EAUTH'` és a `responseCode` nem 4xx. Minden más `unreachable`. A szerver szövege nem kerül az eredménybe és a logba.
- Korlát: kulcsa `host + '\n' + username`, mindkét szerverre. A futó tesztek is beleszámítanak, ezért öt párhuzamos teszt mellett a hatodik `limited`. Lejárt bejegyzések minden híváskor törlődnek.
- A `verifySmtp` a `smtpTransportOptions` + `createTransport().verify()`, a végén `close()`.

- [ ] **Step 1: Bukó tesztek:** `ok only when both servers accept`; `does not try SMTP after a refused IMAP login`; `maps a refusal and an outage`; `a temporary refusal is an outage`; `gives up after 20 s in total and logs a late connection out`; `the sixth test after five refusals is limited, and free again after 15 minutes`; `parallel tests count`; `an outage does not count`; `carries no server text`.
- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(mail): test the connection of an account`

---

### Task 13: Mentés (D74)

**Model:** `opus`

**Files:**

- Create: `src/store/backup.ts`, `tests/unit/backup.test.ts`
- Modify: `src/main.ts`, `src/log.ts` (`BackupRecord { event: 'backup_failed'; error: ErrorClass }`)

**Interfaces:**

```ts
export function backupPath(dataDir: string): string; // <dataDir>/backup/mailmcp.sqlite
export function writeBackup(db: DatabaseSync, path: string): void;
export class BackupSchedule {
  constructor(deps: { write: () => void; logError: (err: Error) => void });
  start(): void;
  changed(): void;
  stop(): void;
}
export const BACKUP_DELAY_MS = 30_000;
```

```ts
rmSync(tmp, { force: true });
const copy = new DatabaseSync(tmp); // complete schema 2, so the file is a usable database
try {
  inTransaction(copy, () => {
    createSchema(copy);
  });
} finally {
  copy.close();
}
db.prepare('ATTACH DATABASE ? AS copy').run(tmp);
try {
  inTransaction(db, () => {
    for (const table of ['accounts', 'endpoints', 'endpoint_access', 'settings'])
      db.exec(`INSERT INTO copy.${table} SELECT * FROM main.${table}`);
  });
} finally {
  db.exec('DETACH DATABASE copy');
}
renameSync(tmp, path);
```

- A `start` azonnal ír egyet, majd naponta. A `changed` 30 s múlva ír; ha közben új módosítás jön, az időpont nem tolódik ki. Hiba után egy perc múlva újra próbál, a régi mentés érintetlen marad. A `stop` a függő mentést még kiírja. A `Registry.onChange` hívja a `changed`-et.

- [ ] **Step 1: Bukó tesztek:** `holds accounts, endpoints, access, the import marker and the key check`; `holds no grant, token, login failure or TOTP step, not even as raw bytes` (törölt sorokkal is, a fájl bájtjaiban keresve); `a server starts from it with the key and has no grants` (`openDatabase` a másolaton); `keeps the previous backup when writing fails`; `writes within a minute of a change, and once for a burst` (hamis időzítő); `writes daily`; `writes a pending backup on stop`.
- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(store): write a backup without grants and tokens`

---

### Task 14: Szövegek, sablon, statikus fájlok, build (D70, D72, D73)

**Model:** `sonnet`

**Files:**

- Create: `src/html.ts`, `src/admin/texts/{hu,en,index}.ts`, `src/admin/pages/{layout,sign-in}.ts`, `src/admin/static/{site.css,site.js,favicon.svg}`, `tests/unit/{html,admin-texts,admin-layout}.test.ts`
- Modify: `src/auth/login-page.ts` (a saját `escapeHtml` helyett a közös), `package.json` (`build`), `Dockerfile` (`EXPOSE 8787 8788`), `eslint.config.ts`

**Interfaces:**

```ts
export class SafeHtml {
  readonly text: string;
}
export function html(
  strings: TemplateStringsArray,
  ...values: (SafeHtml | SafeHtml[] | string | number | false | null | undefined)[]
): SafeHtml;
export type Texts = typeof hu;
export const texts: Readonly<Record<Language, Texts>>;
export type Language = 'hu' | 'en';
export function languageFrom(cookie: string | undefined): Language; // default 'hu', whatever the browser asks for
export interface PageContext {
  t: Texts;
  language: Language;
  theme: 'light' | 'dark' | null;
  path: string;
  flash: Flash | null;
}
export function layout(
  ctx: PageContext,
  title: string,
  body: SafeHtml,
  options?: { bare?: boolean },
): string;
```

- A `html` minden szöveget escape-el (`& < > " '`), kivétel csak a `SafeHtml`; nyers szövegből `SafeHtml` csak a `src/html.ts`-ben és az ikonkészlethez készülhet.
- A prototípusból a szűrőn kívül minden átjön. Változik: `style="--accounts:N"` helyett `accounts-N` osztály (1-12 a CSS-ben, afölött `accounts-many` vízszintes görgetéssel); a `filter.js`-ből csak a `toId` és a `suggestId` kerül a `site.js`-be; a `/demo/` útvonal kimarad; a „Küldés előtt mindig kérdezzen” súgója kimondja, hogy csak az eszközlista frissülése után hat, a claude.ai-ban pedig a connector beállítása számít (D64, D65); az egy óránál frissebb használat „az elmúlt órában”; a kapcsolati hiba két oka mellé a `limited` szövege.
- Magyar szövegben gondolatjel nincs. A téma sütit a script írja, a nyelv `POST /language`-gel vált.
- `build`: `tsc -p tsconfig.build.json && node -e "process.getBuiltinModule('node:fs').cpSync('src/admin/static','dist/admin/static',{recursive:true})"`. A Dockerfile build szakasza a teljes `src`-t másolja, más nem kell hozzá.
- ESLint: a `src/admin/static/**/*.js` típusellenőrzés nélküli blokkot kap (`tseslint.configs.disableTypeChecked`) kézzel felsorolt böngésző globálisokkal.

- [ ] **Step 1: Bukó tesztek:** `escapes every interpolated value, also in attributes`; `joins arrays and drops false, null and undefined`; `both languages have the same keys, kinds and argument counts` (rekurzív, függvényeknél `length`); `no Hungarian text has a dash`; `no page has an inline script, style element, style attribute or on… attribute`; `languageFrom is Hungarian without a cookie and for an unknown value`; a `login-page.test.ts` változatlanul zöld.
- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** `pnpm lint && pnpm test:unit && pnpm build && ls dist/admin/static` → PASS, három fájl.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(admin): add texts, layout and static files`

---

### Task 15: Admin port, belépés, munkamenet, védelem (D68-D71)

**Model:** `opus`

**Files:**

- Modify: `src/auth/limiter.ts`, `src/store/store.ts` (felület), `tests/unit/{limiter,store}.test.ts`
- Create: `src/auth/credentials.ts`, `src/admin/{app,session,security,forms,log}.ts`, `tests/unit/{credentials,admin-session,admin-app}.test.ts`, `tests/unit/admin-fixture.ts`
- Modify: `src/auth/flow.ts` (a közös ellenőrzést hívja), `src/config/runtime.ts`, `src/log.ts`, `src/main.ts`, `.env.example`, `tests/unit/runtime.test.ts`

**Interfaces:**

```ts
// store.ts, limiter.ts
export type LoginSurface = 'public' | 'admin';
recordLoginFailure(ip: string, surface: LoginSurface, at: number): void;
countLoginFailures(since: number, by: { ip: string } | { surface: LoginSurface }): number;
export class LoginLimiter { constructor(store: Store, clock: Clock, surface: LoginSurface) } // one instance per surface
// credentials.ts: today's body of AuthorizationFlow.complete, moved
export type CredentialResult = { kind: 'ok' } | { kind: 'failed' } | { kind: 'blocked'; retryAfterSeconds: number };
export class CredentialChecker { constructor(deps: { limiter: LoginLimiter; store: Store; passwordHash: PasswordHash; totpSecret: Buffer; clock: Clock });
  check(input: { ip: string; password: string; totp: string }): CredentialResult }
// runtime.ts
admin: { url: URL; port: number } | undefined; // MAILMCP_ADMIN_URL, MAILMCP_ADMIN_PORT (8788)
// session.ts
export const SESSION_IDLE_MS = 30 * 60_000; export const SESSION_MAX_MS = 12 * 3_600_000;
export class SessionStore { constructor(clock: Clock); create(): string; get(id: string | undefined): Session | undefined; delete(id: string): void }
export interface Session { flash: Flash | null; undo: Undo | null; held: HeldPassword | null }
// app.ts
export function createAdminApp(deps: AdminDeps): Hono;
```

**Kötött döntések**

- A `LoginLimiter` IP-nkénti száma mindkét felület hibáit nézi, a globális csak a sajátját (a `login_failures.surface` oszlop), a 3 másodperces köz példányonkénti.
- A `flow.complete` sorrendje változatlan: limiter, jelszó (mindig), TOTP, és a lépést csak helyes jelszó foglalja le. A két felület ugyanazt a `Store`-t használja, ezért egy kód csak egyszer jó, bárhol használták.
- `loadRuntime`: az admin URL-re a `parsePublicUrl` szabálya, a hibaüzenetben a saját változónévvel. Azonos admin és nyilvános host, vagy azonos port, megállítja az indulást. Admin URL nélkül az admin port értékét sem nézi.
- Süti: HTTPS-en `__Host-mailmcp_admin`, loopback `http`-n `mailmcp_admin`; `HttpOnly; SameSite=Strict; Path=/`, HTTPS-en `Secure`. 32 véletlen bájt. Belépéskor mindig új azonosító, a régi törlődik.
- Minden kérésre, a statikus fájlokra is: `Host === adminUrl.host`, különben 421 törzs nélkül. `POST`: `Origin === adminUrl.origin`, hiány is 403, a belépésre is; `application/x-www-form-urlencoded`; legfeljebb 64 KiB; ismételt mező 400. `GET`, `HEAD`, `POST` kívül 405.
- A D70 fejlécei minden válaszon, a 303-on és a hibákon is. A CSP pontosan: `default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`.
- Munkamenet nélkül a statikus fájlokon, a `/sign-in`-en és a `/language`-en kívül minden 303 a `/sign-in`-re, `POST` is, végrehajtás nélkül.
- Napló: `AdminAuthRecord { event: 'admin_login_ok' | 'admin_login_failed' | 'admin_login_blocked' | 'admin_logout'; ip }`, `AdminChangeRecord { event: 'admin_change'; action; target: string | null; fields: string[] }`. Érték soha.
- `main.ts`: a második szerver csak `runtime.admin` esetén indul, saját `error` kezelővel; a leállás mindkettőt bezárja. Ha az admin nem tud figyelni, a folyamat kilép.
- A `Undo` és a `HeldPassword` alakját a Task 16 és 17 tölti ki, itt `null`.

- [ ] **Step 1: Bukó tesztek:**

```ts
it('signs in, sets the cookie and opens the overview; signs out and the cookie is dead');
it('the cookie has the __Host- prefix and Secure on https, neither on http loopback');
it.each(ROUTES)('%s without a session changes nothing and goes to sign-in');
it('refuses another Host, also with the right name and another port');
it.each(['missing', 'null', 'https://evil.example', 'the public origin'])(
  'refuses a POST with Origin %s',
);
it('ends a session after 30 idle minutes and after 12 hours of use');
it('a code used on the public sign-in is refused here, and the other way round');
it(
  'five failures here ban the address on the public sign-in too; twenty there do not slow this one',
);
it('every response has the security headers, also redirects and errors');
it('the two apps share no route'); // /mcp, /authorize, /token, /.well-known/* are 404 here; /sign-in, /accounts/new are 404 there
it('logs a sign-in without password and code');
it('does not start without MAILMCP_ADMIN_URL'); // main.test.ts
```

- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** `pnpm test` → PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(admin): sign in on a separate port`

---

### Task 16: Hozzáférés oldal, szintek helyben, visszavonás (D60, D73)

**Model:** `sonnet`

**Files:**

- Create: `src/admin/pages/overview.ts`, `src/admin/client-names.ts`, `tests/unit/admin-overview.test.ts`
- Modify: `src/admin/app.ts`

**Interfaces:**

```ts
export function overviewPage(
  ctx: PageContext,
  view: { snapshot: Snapshot; clients: ReadonlyMap<string, GrantRow[]>; now: number },
): string;
export function clientName(clientId: string): string; // the two ids of cimd.ts → 'Claude', 'Claude Code'; else the host
type Undo = {
  token: string;
  accountKey: string;
  endpointKey: string | null;
  from: AccessLevel | null;
  to: AccessLevel | null;
};
```

- Útvonalak: `GET /`, `POST /endpoints/:key/access/:accountKey` (`level`), `POST /accounts/:key/limit` (`level`), `POST /undo` (`token`), `POST /clients/:grantId/revoke`. Az URL-ek a belső kulcsot viszik, mert egy átnevezés után megnyitva maradt űrlap így nem írhat másik fiókra; a szövegekben a kulcs nem látszik.
- A visszavonás egyszer használható, és csak akkor ír, ha az érték még a `to`. Az `endpointKey: null` a felső határ.
- A `clientName` a `cimd.ts` engedélyezett listájából dolgozik, ott legyen a két azonosító neve, ne még egy másolat.
- A kijelentkeztetés a `TokenService.revokeGrant`, és csak olyan engedélyezésre, amely egy meglévő végponté.

- [ ] **Step 1: Bukó tesztek:** `shows the effective level and marks what the limit holds back`; `the /mcp row follows the limits`; `changing a cell applies to the next MCP call`; `undo restores the level once, and not over a later change`; `an unknown level, account or endpoint answers 404 and changes nothing`; `revoking a client ends its access`; `names the two Claude clients and shows the host of any other`; `says "in the last hour" under an hour`; `without accounts it leads to adding one`; `logs the change without values`; `escapes names, addresses and client ids`.
- [ ] **Step 2:** FAIL. **Step 3:** Implementáció a prototípus `board` függvénye szerint. **Step 4:** PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(admin): add the access overview`

---

### Task 17: Fiókoldalak, jelszó, teszt (D56, D59, D67)

**Model:** `opus`

**Files:**

- Create: `src/admin/pages/account.ts`, `src/admin/held-password.ts`, `tests/unit/admin-account.test.ts`
- Modify: `src/admin/app.ts`, `src/admin/session.ts`, `src/main.ts` (a `ConnectionTester` éles függvényeivel)

**Interfaces:**

```ts
export const HOLD_MS = 5 * 60_000;
export interface HeldPassword {
  id: string;
  accountKey: string | null;
  connection: string;
  password: string;
  outcome: TestOutcome | null;
  expiresAt: number;
}
```

- Útvonalak: `GET` és `POST /accounts/new`, `GET` és `POST /accounts/:key`, `POST /accounts/:key/test`, `POST /accounts/:key/delete`.
- A megtartott jelszó azonosítója rejtett mezőben utazik az újra kirajzolt űrlapon (`held`), így csak az az űrlap használhatja, amelyik kapta (Review Focus 3). Időzítő törli 5 perc múlva, kijelentkezéskor és mentéskor azonnal.

**A mentés döntési sora**

| Helyzet                                                                              | Mi történik                                                                                              |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Beírt jelszó                                                                         | Ezt teszteljük                                                                                           |
| Nincs beírt, a `held` azonosító, a fiók és a kapcsolati adatok egyeznek, nem járt le | A megtartott jelszó; „Mentés mindenképp” gombnál a teszt nem fut újra, a `held.outcome` íródik a fiókhoz |
| Nincs beírt, a kapcsolat változatlan                                                 | Marad a mentett jelszó, teszt nem fut                                                                    |
| Nincs beírt, a kapcsolat változott                                                   | `password_again`                                                                                         |
| Mezőhiba (`checkAccount`)                                                            | 422, teszt nem fut, a beírt jelszó megmarad `held`-ként                                                  |
| Sikertelen teszt „Mentés mindenképp” nélkül                                          | 422, semmi nem íródik, a jelszó `held`                                                                   |

- A teszt után a `saveAccount` újra ellenőriz (Review Focus 4). A `limited` eredmény „Mentés mindenképp” után `rejected`-ként íródik be.
- A `test` gomb a mentett adatokat próbálja, és az eredményt a `setTest(key, connectionKey, …)` írja.
- A `mailboxes` mező nem jelenik meg, de mentéskor megmarad (D58).

- [ ] **Step 1: Bukó tesztek:**

```ts
it('adds an account with limit Read and asking on, tested with the typed password');
it('no response ever contains a password, typed, held or saved'); // every GET and every 422 body, also its length
it('an empty password keeps the saved one');
it.each(CONNECTION_FIELDS)('changing %s without a password is refused');
it('a failed test saves nothing; "Save anyway" saves it as not connected without another login');
it('a held password is not used for another host, account, session or after 5 minutes');
it('a fresh form with an empty password keeps the saved password, not the held one');
it('an account deleted during the test is not created again');
it('a name taken during the test is refused');
it('the test button writes no result for a connection that changed meanwhile');
it('deleting an account keeps its endpoints and their clients');
it('keeps the custom folder names of an imported account');
it('logs the names of the changed fields only');
```

- [ ] **Step 2:** FAIL. **Step 3:** Implementáció a prototípus `accountPage` és `saveAccount` függvénye szerint. **Step 4:** PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(admin): add and edit accounts`

---

### Task 18: Végpontoldalak (D61)

**Model:** `sonnet`

**Files:**

- Create: `src/admin/pages/endpoint.ts`, `tests/unit/admin-endpoint.test.ts`
- Modify: `src/admin/app.ts`

- Útvonalak: `GET` és `POST /endpoints/new`, `GET` és `POST /endpoints/:key`, `POST /endpoints/:key/delete`. A `/mcp` kulcsára (`BUILT_IN_ENDPOINT_KEY`) mindegyik 404.
- A slug mező élő bejelentkezésnél csak olvasható, de a döntés a `saveEndpoint`-é.

- [ ] **Step 1: Bukó tesztek:** `creates an endpoint and shows its public URL`; `refuses a slug change when a client signed in after the form was opened`; `refuses a taken or malformed slug and keeps the rest of the form`; `deleting it signs its clients out`; `an account added later has no access here`; `the built-in endpoint cannot be edited or deleted`; `an account key that does not exist is ignored`.
- [ ] **Step 2:** FAIL. **Step 3:** Implementáció. **Step 4:** PASS.
- [ ] **Step 5: Stage.** Javasolt üzenet: `feat(admin): add and edit endpoints`

---

### Task 19: Integrációs tesztek (GreenMail)

**Model:** `sonnet`

**Files:**

- Create: `tests/integration/admin.int.test.ts`
- Modify: `tests/integration/greenmail-client.ts` (IMAP és SMTP a `ConnectionTester`-hez, TLS nélkül)

- [ ] **Step 1: Tesztek** a valódi `Registry`, pool, `createApp` és `createAdminApp` együttesével:
  - `it('tests a connection with the right and the wrong password')` → `ok`, illetve `{ result: 'rejected', server: 'imap' }`.
  - `it('a change in the interface is seen by the next MCP call')`: szint Olvasásra, a `create_draft` eltűnik; vissza, megjelenik.
  - `it('reads a message by its old id after the account was renamed')`.
  - `it('a corrected password works at once after a refused login')`: rossz jelszó → `connection_failed` és várakozás → javítás → a következő `search` sikeres.
- [ ] **Step 2:** `pnpm vitest run tests/integration/admin.int.test.ts` → PASS. Egy itt talált hiba a saját feladatának moduljában javul, külön egységtesztel.
- [ ] **Step 3: Stage.** Javasolt üzenet: `test(admin): cover live changes against a mail server`

---

### Task 20: Dokumentáció

**Model:** `sonnet`

**Files:**

- Modify: `docs/superpowers/specs/2026-11-22-mailmcp-design.md`, `README.md`, `.env.example`, `accounts.example.yaml`

- **Fő specifikáció:** hivatkozás az admin specre; végponttábla (`/mcp/<slug>`, admin port); „Egységek” (új modulok); `list_accounts` sora (név); „Konfig és titkok”: a YAML csak importforrás, `owner` nélkül, `MAILMCP_DATA_KEY`; „Beállítások”: két új változó; „Indulás”: import, migráció, kulcsellenőrzés, a „futás közbeni újratöltés nincs” mondat törlése; „Kezelés”: `data-key`, felület; „Naplózás”: admin események; „Telepítés”: 8788, a mentés a D74 szerint; D5, D30, D34, D43, D46, D52, D53 sorába rövid utalás arra, melyik D54 utáni döntés módosítja; „Feature requestek”: az XOAUTH2 a 7. fázis, az `owner` említése törlődik. Ahol az admin spec már leírja, hivatkozás kerül oda, nem másolat.
- **README:** első indítás adatkulccsal és YAML nélkül is; az admin URL-je lokálisan (`http://127.0.0.1:8788`); a szintek a felületen; konténer: két port, az admin port soha nem kerülhet nyilvános hostnévre; mentés helye és a visszaállítás lépései (leállított szerver, csere, `-wal` és `-shm` törlése, új bejelentkezés); a „Küldés előtt mindig kérdezzen” korlátja.
- [ ] **Step 1:** Szerkesztés. Minden állítást a kóddal vess össze.
- [ ] **Step 2:** `pnpm format:check`, és `grep -n "accounts.yaml\|owner" README.md docs/superpowers/specs/2026-11-22-mailmcp-design.md`: minden megmaradt találat importról vagy előzményről szól.
- [ ] **Step 3: Stage.** Javasolt üzenet: `docs(specs): describe accounts in the database and the admin interface`

---

## Lezárás (fő session)

- [ ] **Teljes ellenőrzés:** `pnpm lint`, `pnpm typecheck`, `pnpm format:check`, `pnpm test`, `pnpm build`, `docker build -t mailmcp .`; a konténer `--read-only` módban, ideiglenes volume-mal és kitalált értékekkel elindul, a healthcheck zöld, a `/site.css` kiszolgált.
- [ ] **Próba az éles helyzetre:** a `main` image kitalált fiókkal létrehoz egy v1 adatbázist egy bejelentkezéssel, az új image ugyanazon a volume-on elindul, a meglévő refresh token működik, és a `mailmcp-v1.sqlite` visszamásolása után a régi image újra elindul.
- [ ] **Whole-branch review:** friss `fable` subagent a teljes `main...phase-5-admin` diffre, a speckel és ezzel a tervvel. Külön kérés: feladatok közötti eltérések, a terv saját rossz döntései, a „Review Focus” öt pontja, jelszó vagy kulcs bármely válaszban, logban, hibában; a nyilvános porton elérhető admin funkció; bármely út, ahol egy végpont a beállítottnál többet tehet. A találatok a kapun át, külön commitokban javulnak.

### Kézi próba böngészőben (Alex elfogadása)

Lokálisan, `http://127.0.0.1:8788`, magyar és angol nyelven, világos és sötét módban, 1280 és 390 px szélességen:

1. Belépés rossz, majd jó kóddal; kilépés; 30 perc tétlenség után újra belépés kell.
2. Üres rendszer → első fiók. Ékezetes név → javasolt azonosító, a `{` jelre megjegyzés.
3. Rossz jelszó: hiba, semmi nem mentődik; „Mentés mindenképp”: „nincs kapcsolat”; javítás után a jelzés eltűnik.
4. Cella és felső határ állítása helyben, ugrás nélkül; visszavonás; a visszafogott cella szaggatott kerete.
5. Host átírása jelszó nélkül: elutasítva. A sikeres teszt szövege a mező módosításakor eltűnik.
6. Új végpont, URL másolása, Claude Code csatlakoztatása; a slug ettől zárolt; kijelentkeztetés után módosítható.
7. Szint csökkentése: a következő hívás már nem küldhet. Küldés próbája csak a tulajdonos saját `+` jelölésű tesztcímére.
8. Törlés és kijelentkeztetés megerősítő ablaka; elhagyás nem mentett változtatással; nyelv- és témaváltás szerkesztés közben.
9. Billentyűzettel és JavaScript nélkül: belépés, szintállítás, mentés.
10. Konzol: nincs CSP hiba.

### PR

- [ ] Kapu: az Infra visszajelzése (0. lépés) megvan. `git push`, `gh pr create`, `gh pr checks --watch`. Merge csak Alex kérésére: `gh pr merge <n> --rebase --delete-branch`.

## Átállás élesben

Minden Infra lépést az Infra session végez, élő rendszerre íráshoz Alex jóváhagyása kell.

1. **Merge előtt:** a 0. lépés visszajelzése. A `/mcp/personal` szövegei bájtra azonosak maradnak; a közös `/mcp` `account` leírása viszont egyszer megváltozik, ezért ott az „Always allow” beállítások egyszer elveszhetnek (D75).
2. **Merge, deploy.** Napló: import két fiókkal, `backup_failed` nincs. A `/data` kötetben ott a `mailmcp-v1.sqlite` és a `backup/mailmcp.sqlite`.
3. **Ellenőrzés:** a claude.ai és a Claude Code újbóli belépés nélkül működik; a két fiók tesztje sikeres; az admin a nyilvános hálózatról nem érhető el, WireGuardról igen; a nyilvános hostnéven a `/sign-in` 404.
4. **Felületen:** a fiókleírások és a harmadik fiók; a claude.ai-ban „Refresh tools list”.
5. **Infra:** napi mentés a `backup/mailmcp.sqlite` fájlról, majd próba-visszaállítás egy eldobható konténerben a valódi kulccsal: a fiókok láthatók, engedélyezés nincs. Alex ellenőrzi, hogy a kulcs másolata megvan.
6. **Infra, csak az 5. után:** az `accounts.yaml` csatolása és fájlja, a `MAILMCP_PASSWORD_*` titkok és a `mailmcp-v1.sqlite` törlése. A csatolást a fájllal együtt kell kivenni, különben a Docker könyvtárat hozna létre a helyén.

**Visszaállás a 6. lépés előtt:** konténer leáll → a `mailmcp-v1.sqlite` az élő fájl helyére, a régi `-wal` és `-shm` törlődik → a régi image `sha-` címkével elindul → `tokens list`, majd minden aktív sorra `tokens revoke <id>` → a kliensek újra bejelentkeznek. A felületen azóta végzett módosítások elvesznek.

## Self-review

- **Lefedettség:** D54: T2, T7, T9; D55: T5, T8; D56: T9, T17; D57: T8, T9, T11; D58: T2, T3, T17; D59: T9, T17; D60: T7, T16; D61: T6, T9, T18; D62: T10; D63: T4; D64: T4, T14; D65: T7, T9, T10; D66: T3, T11; D67: T12, T17; D68: T15; D69: T6, T15; D70: T14, T15; D71: T15-T18; D72, D73: T14, T16-T18; D74: T13; D75: T1, T4. Beállítások: T11, T15. Átállás és tesztelés: „Lezárás”, „Átállás élesben”, T19.
- **Telepíthetőség:** a T1-T10 commitjai a mai beállításokkal és az 1-es sémával futnak. A T11 az első, amelyhez `MAILMCP_DATA_KEY` kell, és ugyanez emeli a sémát, a félretett másolattal együtt.
- **Típusok:** `connectionKey` (T2, T3, T5, T7), `Snapshot` (T7, T9, T10, T16), `TestOutcome` (T12, T17), `ToolScope` (T4, T10) neve és alakja egyezik.
