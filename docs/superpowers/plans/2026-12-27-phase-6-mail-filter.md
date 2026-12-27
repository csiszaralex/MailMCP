# MailMCP: 6. fázis (levélszűrő) implementációs terv

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A tulajdonos fiókonként és végpontonként megadhatja, melyik leveleket éri el az AI, és a szűrő minden eszközön él.

**Architecture:** A szabály tiszta modul (`src/filter/rule.ts`). A levélréteg végpontonként és fiókonként egy `Visibility` objektummal épül fel: ez dönt minden konkrét levélről a friss adatain, a tartalmat olvasó vagy módosító mappazáron belül. A keresést egy külön SQLite fájlban tartott, csak számokból álló jegyzék (`FilterIndex`) szűkíti, és a megmutatott levelek itt is átmennek a `Visibility`-n.

**Tech Stack:** a meglévő: Node 26, TypeScript, Hono 5, zod 4, imapflow 2.15.1, `node:sqlite`, vitest 5, GreenMail 2.1.15. Új függőség nincs.

**Spec:** [`docs/superpowers/specs/2026-12-27-mail-filter-design.md`](../specs/2026-12-27-mail-filter-design.md) (D91-D122), a háttér az [admin specifikáció](../specs/2026-12-26-admin-design.md).

---

## Global Constraints

Az [5. fázis tervének](2026-12-26-phase-5-admin.md) Global Constraints része érvényes (nincs új függőség, `any` tilos, `unknown` csak a `src/boundary.ts`-ben, `.js` importok, injektált óra, angol kód, titok sehova nem kerül, a megvalósító nem commitol, AI attribution soha). Ezen felül:

- **Ág:** `feat/mail-filter`, egy PR. Az ág közben nem élesíthető: a 2. feladat után a szűrő már menthető, de csak a 4. után teljes.
- **Hiba esetén zárva:** bármilyen kétség (olvashatatlan szabály, hiányzó adat, nem ismert érkezési idő dátumfeltételnél) elrejt, soha nem mutat.
- **Pontos értékek:** felenként legfeljebb 20 feltétel, egy szint csoport, érték legfeljebb 500 karakter, 1-9999 nap (N × 24 óra); jegyzék adag 500 levél; várakozás a jegyzékre legfeljebb 5 s; `instructions`-ben a szabály legfeljebb 500 karakter; `own_drafts` sor legfeljebb 365 napos.
- **Napló és hiba:** szabály, cím, tárgy, címkenév soha. Új hibakódok: `hidden_by_filter`, `filter_preparing`, `filter_broken`.
- Az eszközök leírása és bemeneti sémája nem változik (`tests/unit/tool-texts.test.ts`), szűrő nélküli fiók viselkedése sem.
- Tesztben csak kitalált címek (`example.com`, `example.org`).

## Review Focus

1. **Zárolás:** egy keresés, amely a jegyzékre vár, miközben mappazárat tart, holtpontba kerülne az építővel. A várakozás mindig zár nélkül történik. Teszt: Task 4, egyidejű építés és keresés.
2. **Szűrő elvesztése mentéskor:** a szint Nincs-re állítása, a visszavonás gomb, a Google-belépésen átmenő mentés, a sikertelen kapcsolatteszt utáni „mentés mégis” és egy régi, szűrőmező nélküli űrlap sem törölheti a szűrőt. Teszt: Task 2 és Task 6.
3. **Változás keresés közben:** ha a levél címkéje a jegyzék szerinti döntés és a megmutatás között változik, a levél nem jelenhet meg, és a lapozás nem akadhat el üres lapokon. Teszt: Task 4.
4. **Régi pillanatkép:** a szűrő mentése előtt indult kérés a régi szabállyal fejeződik be, de a jegyzéke nem keveredhet az újéval. Teszt: Task 4.
5. **Összetett szűrő sok címkével:** egy `*` minta több tucat címkére illhet. A keresés ettől nem lehet percekig tartó, és nem hagyhat ki címkét. Teszt: Task 4.

---

## Fájlszerkezet

| Fájl | Felelősség |
| --- | --- |
| `src/filter/rule.ts` (új) | A szabály sémája, összehasonlítása, részleges kiértékelése, angol mondata. IMAP és tároló nélkül |
| `src/filter/labels.ts` (új) | A címkék egységes neve (D119), a szabály címkefeltételeinek feloldása egy címkelistán, megszűnt nevek |
| `src/filter/index-store.ts` (új) | A `filter-index.sqlite` fájl: megnyitás, újrakezdés sérülésnél, sorok |
| `src/filter/index-builder.ts` (új) | Építés adagokban, új levelek felvétele, állapot százalékkal, egy fiókon egyszerre egy |
| `src/mail/visibility.ts` (új) | Egy végpont egy fiókjának döntése konkrét levelekről, a saját piszkozatok kivételével |
| `src/store/own-drafts.ts` (új) | Az `own_drafts` tábla |
| `src/store/{schema,config-store,startup}.ts` | 4-es séma, szűrők, `mailmcp-v3.sqlite` |
| `src/config/{registry,snapshot,types}.ts` | Szűrők mentése, végpontonként összerakva a pillanatképben |
| `src/mail/{access,imap-provider,imap-writer,stored,thread-locate}.ts`, `src/imap/mailbox-lock.ts` | Érvényesítés, a mappa tényleges neve |
| `src/tools/*`, `src/server.ts`, `src/errors.ts` | Hibakódok, `filter` mező, `filteredAccounts`, `hiddenByFilter` |
| `src/admin/{app,account-form}.ts`, `pages/{filter,account,endpoint,overview}.ts`, `texts/*`, `static/{site,filter}.js`, `static/site.css` | Szerkesztő és állapot |

---

### Task 1: A szabály (D92-D94, D108, D119)

**Files:** Create `src/filter/rule.ts`, `src/filter/labels.ts`, `tests/unit/filter-rule.test.ts`, `tests/unit/filter-labels.test.ts`.

**Interfaces (Produces):**

```ts
// rule.ts
export const MAX_CONDITIONS = 20;            // felenként
export type TextField = 'from' | 'to' | 'subject' | 'label';
export type Condition =
  | { field: TextField; rel: 'has' | 'hasnot' | 'is' | 'isnot'; value: string }
  | { field: 'attach'; rel: 'yes' | 'no' }
  | { field: 'date'; rel: 'older' | 'newer'; days: number };
export interface Group { op: 'and' | 'or'; items: (Condition | { op: 'and' | 'or'; items: Condition[] })[] }
export interface FilterRule { show: Group; hide: Group }
export const filterRuleSchema: z.ZodType<FilterRule>;          // szigorú: ismeretlen mező hiba
export function parseRule(json: string): FilterRule | null;    // null: olvashatatlan
export function isEmptyRule(rule: FilterRule): boolean;
export interface MessageFacts {
  from: string[]; to: string[];                                // csak címek; to = To és Cc
  subject: string; hasAttachment: boolean;
  receivedAt: number | null; labels: string[];                 // egységes nevek
}
export function passes(rule: FilterRule, facts: MessageFacts, now: number): boolean;
/** A levél életében nem változó feltételek igaz/hamis bitjei, felenként a bejárás sorrendjében. */
export interface FixedMasks { show: number; hide: number }
export function fixedMasks(rule: FilterRule, facts: Omit<MessageFacts, 'labels' | 'receivedAt'>): FixedMasks;
export function canEverPass(rule: FilterRule, masks: FixedMasks): boolean;
export function passesIndexed(rule: FilterRule, masks: FixedMasks, receivedAt: number | null, now: number,
  labelHit: (c: Condition) => boolean): boolean;
export function needsAttachments(rule: FilterRule): boolean;
export function hasDate(rule: FilterRule): boolean;
export function labelConditions(rule: FilterRule): Condition[];
/** Ugyanaz a kulcs, ha a jegyzék tartalma ugyanaz lenne; MATCHER_VERSION része. */
export function fixedKey(rule: FilterRule): string;
export function describeRule(rule: FilterRule): string;        // angol mondat az AI-nak
export function hidesNearlyAll(group: Group): boolean;
// labels.ts
export const GMAIL_SYSTEM: ReadonlyMap<string, string>;        // '\\Inbox' -> 'INBOX', ...
export function gmailLabels(raw: Iterable<string>, openedMailbox: { path: string; specialUse?: string }): string[];
export function missingNames(rule: FilterRule, known: readonly string[]): string[];
export function matchesAnyRule(rules: readonly FilterRule[], name: string): boolean;
```

- Az összehasonlítás a prototípus `fits` és `conditionFits` függvénye (`.superpowers/admin-prototype/filter.js`): NFC, kisbetű, `*`, visszalépés legfeljebb minta × szöveg. Az „egyezik” és „nem egyezik” címke egyetlen név, máshol a vessző választ el; címeknél a szóköz és a pontosvessző is.
- A csoport egyelemű vagy üres is lehet; az üres csoport nem számít. Az üres érték, a csak `*` érték és a `@` és `*` nélküli „egyezik” cím nem menthető.
- `missingNames` csak a `*` nélküli „egyezik” és „nem egyezik” címkéket nézi. A Gmail rendszercímkéi mindig léteznek.
- Ismeretlen `receivedAt` és dátumfeltétel: `passes` és `passesIndexed` hamis.
- `canEverPass` a címke és a dátum feltételeket ismeretlennek veszi (háromértékű logika), és csak akkor hamis, ha semmilyen értékük mellett nem menne át.

- [ ] **Step 1: Bukó tesztek**
  - a prototípus `rules.mjs` minden esete, a futásidő-korláttal (500 karakteres minta 100 000 karakteren 1 s alatt);
  - `valaki+*@example.com` illik a `VALAKI+teszt@example.com`-ra, nem illik a `valaki@example.com`-ra és a `valaki+x@example.com.example.org`-ra;
  - `show` és `hide` üres, illő, nem illő minden párosítása; csoport csoporton belül elutasítva; 21. feltétel elutasítva; ismeretlen kulcs, mező, viszony elutasítva; `parseRule` hibás JSON-ra `null`;
  - dátum határa: pontosan N × 24 óra „újabb”, egy ezredmásodperccel régebbi „régebbi”; `null` érkezési idő nem megy át;
  - **egyezés:** 2000 véletlen (rögzített magú) szabály és levél esetén `passesIndexed` ugyanazt adja, mint `passes`, és ahol `canEverPass` hamis, ott `passes` is;
  - `fixedKey` nem változik, ha csak címke vagy a napok száma más, és változik, ha dátumfeltétel lesz benne vagy egy cím más;
  - `gmailLabels(['\\Important'], INBOX)` = `IMPORTANT`, `INBOX`; saját „Bank” mappából olvasva a „Bank” is benne van; a kukából olvasva `TRASH`;
  - `describeRule`: `Only this mail is visible: recipient is valaki+*@example.com.` és egy kétfelű, csoportos eset.
- [ ] **Step 2:** `pnpm exec vitest run tests/unit/filter-rule.test.ts tests/unit/filter-labels.test.ts`, elvárt: bukik.
- [ ] **Step 3:** Megvalósítás.
- [ ] **Step 4:** `check.sh` zöld.
- [ ] **Step 5:** Commit (kapun át): `feat(filter): add the rule and how it matches mail`

### Task 2: Tárolás és pillanatkép (D91, D95, D100, D110, D114)

**Files:** Create `src/store/own-drafts.ts`, `tests/unit/own-drafts.test.ts`; Modify `src/store/{schema,config-store,startup}.ts`, `src/config/{registry,snapshot}.ts`, `src/admin/app.ts` és `src/admin/account-form.ts` (csak az új aláírások, a meglévő szűrő megtartásával); Test: `tests/unit/{schema,config-store,startup,backup,registry,snapshot}.test.ts` és a fixture-ök.

**Interfaces:**
- Consumes: `parseRule`, `isEmptyRule`, `filterRuleSchema` (Task 1).
- Produces:

```ts
// store/config-store.ts
/** `rule` null: a tárolt szöveg olvashatatlan (D110). */
export interface StoredFilter { json: string; rule: FilterRule | null }
// AccountRow új mezője: filter: StoredFilter | null
// EndpointRow új mezője: filters: ReadonlyMap<string, StoredFilter>   // fiókkulcs szerint, szint nélkül is
// config/registry.ts
/** 'keep': marad, ami tárolva van; null: nincs szűrő. */
export type FilterInput = FilterRule | null | 'keep';
// AccountInput új mezője: filter: FilterInput
// EndpointInput új mezője: filters: ReadonlyMap<string, FilterInput>  // hiányzó kulcs = 'keep'
// config/snapshot.ts
export type AccountFilter =
  | { kind: 'none' } | { kind: 'broken' }
  | { kind: 'rules'; rules: readonly FilterRule[] };           // fiók, majd végpont
// Endpoint új mezője: filters: ReadonlyMap<string, AccountFilter>
// Snapshot új mezője: allFilters: ReadonlyMap<string, AccountFilter>  // a fióké és minden végponté, a manage_label-hez
// store/own-drafts.ts
export class OwnDrafts {
  constructor(db: DatabaseSync, clock: Clock)
  setOwner(accountKey: string, draft: string, endpointKey: string): void   // felülírja az előzőt
  ownerOf(accountKey: string, draft: string): string | null
  hasAny(accountKey: string, endpointKey: string): boolean
  move(accountKey: string, from: string, to: string): void
  remove(accountKey: string, draft: string): void
  prune(before: number): void
}
```

- 4-es séma, új lépésként a `STEPS` végén: `accounts.filter TEXT`; `endpoint_filters (endpoint_key, account_key, rule TEXT NOT NULL, PRIMARY KEY (endpoint_key, account_key))` mindkét kulcson `ON DELETE CASCADE`; `own_drafts (account_key REFERENCES accounts ON DELETE CASCADE, draft TEXT, endpoint_key TEXT, at INTEGER, PRIMARY KEY (account_key, draft))`. Az `endpoint_key` itt nem hivatkozás, mert a `/mcp` nincs a táblában; végpont törlésekor a `Registry` törli a sorait.
- A szint és a szűrő külön él: a `setAccess(…, null)` és az `updateEndpoint` nem törli az `endpoint_filters` sorát, csak a `null` szűrő. Az üres szabály `null`-ként mentődik.
- Az `accountRevision` és az `endpointRevision` a szűrő JSON-ját is tartalmazza. A `changed` mezőneve `filter`, végpontnál is. A szűrő módosítása nem kér új jelszót.
- Az `OwnDrafts` közvetlenül az adatbázisba ír, nem a `Registry`-n át: nem változtat pillanatképet, és nem indít mentést. A 365 napos ritkítás a `main.ts` órás takarításában fut.

- [ ] **Step 1: Bukó tesztek**
  - `schema`, `startup`: 3-asból emelt és üresből létrehozott séma azonos; fiók, végpont, engedély megmarad; `mailmcp-v3.sqlite` létrejön; 5-öst elutasít; félbemaradt emelés után 3-as; `mailmcp-v2.sqlite` útja változatlan;
  - `registry`: szűrő mentése, törlése, `keep`; **szint Nincs-re, majd vissza: a szűrő él**; `setAccess` és visszavonása nem bántja; fiók, illetve végpont törlése törli; régi `revision` `stale`, ha közben a szűrő változott; olvashatatlan tárolt JSON: `kind: 'broken'` a végponton, a `/mcp`-n is, ha a fióké, és `keep`-pel mentve változatlan marad;
  - `snapshot`: fiók és végpont szűrője sorrendben; a `/mcp`-n csak a fióké; `allFilters` olyan végpont szűrőjét is tartalmazza, ahol a szint Nincs;
  - `own-drafts`: utolsó író a gazda, áthelyezés, törlés, ritkítás, két fiók azonos azonosítóval;
  - `backup`: a szűrők a mentésben.
- [ ] **Step 2:** az érintett tesztfájlok futtatása, elvárt: bukik. **Step 3:** Megvalósítás. **Step 4:** `check.sh` zöld.
- [ ] **Step 5:** Commit: `feat(store): keep mail filters and who wrote a draft`

### Task 3: Érvényesítés konkrét leveleken (D96-D100, D109, D112, D119-D122)

A biztonság magja: `opus` készíti, és külön `opus` nézi át.

**Files:** Create `src/mail/visibility.ts`, `tests/unit/visibility.test.ts`, `tests/unit/filter-boundary.test.ts`; Modify `src/errors.ts`, `src/imap/mailbox-lock.ts`, `src/mail/{access,imap-provider,imap-writer,stored,thread-locate,types,write-types}.ts`, `src/tools/gmail-lookup.ts`, `src/http/{app,mcp-endpoints}.ts`, `src/main.ts`; Test: a meglévő levélréteg-tesztek, `tests/integration/filter.int.test.ts`.

**Interfaces:**
- Consumes: Task 1 és Task 2 típusai.
- Produces:

```ts
// mail/visibility.ts
export interface Checked { visible: number[]; hidden: number[] }
export interface Visibility {
  readonly filter: AccountFilter;
  /** filter_broken, ha a szabály olvashatatlan vagy megszűnt nevet említ (D108). */
  assertUsable(client: ImapClient): Promise<void>;
  /** A megnyitott mappa leveleiről dönt, friss adatokon; a hívó tartja a mappazárat. */
  check(client: ImapClient, mailbox: OpenMailbox, uids: number[], opts: { ownDrafts: boolean }): Promise<Checked>;
  /** hidden_by_filter vagy not_found, ha a levél nem látható. */
  assertVisible(client: ImapClient, mailbox: OpenMailbox, uid: number): Promise<void>;
  /** not_permitted, ha a név valamelyik szűrőre illik, vagy ilyen név szülője (D109). */
  assertFreeName(client: ImapClient, name: string): Promise<void>;
}
export const unfiltered: Visibility;
// imap/mailbox-lock.ts: fn kapja: OpenMailbox { path: string; uidValidity: string; specialUse?: string }
//   path a client.mailbox.path, tehát a szerver által megnyitott név (D120)
// mail/access.ts
mailAccess(...): (snapshot: Snapshot, endpoint: Endpoint) => ToolDeps
// ImapMailProvider és ImapMailWriter konstruktora kötelező `visibility: Visibility` paramétert kap
// ThreadPage új mezője: hiddenByFilter: number
```

- A `search` ennél a feladatnál szűrt fiókon `filter_preparing` hibát ad; a Task 4 váltja le.
- A `list_drafts` jegyzék nélkül, a friss adatokon dönt a teljes piszkozatmappáról, és a szűrés után számol és lapoz. A saját piszkozat mindig benne van.
- Ellenőrzés kerül minden zárba, amely tartalmat olvas vagy módosít: `getMessage`, `getThread`, `downloadAttachment`, `findGmailMessage`, `#onTarget`, `updateDraft`, `deleteDraft`, `sendDraft`, `#removeDraft`, `forward` (a `readStored` előtt), `#replyContext`. A sorrend: `assertCurrent`, `assertUsable`, `assertVisible`, csak azután adat.
- `getThread`: előbb az összes UID-ot ellenőrzi, csak a láthatóak közül veszi a legújabb 50-et; `olderOmitted` a látható, de kihagyott levelek száma.
- Nem Gmail szál: pontos egyezés a letöltött `Message-ID` és `References` értékein. Gmail-fióknál `kind: 'references'` azonosító: `invalid_id`.
- `\All` mappa nem Gmail-fiókon mappafeltétellel: `not_permitted`, a `search`-ben is.
- Piszkozat írása (`#storeDraft`) után `setOwner`, `deleteDraft`, `trash` és `untrash` után `move`, küldés után `remove`. A Gmail azonosító `X-GM-MSGID` (`emailId`), máshol mappa, `uidValidity` és UID. Nem saját piszkozatnál a `trash` nem hoz létre sort.
- Írás után, ha az eredmény már rejtett, figyelmeztetés: `The message is now hidden by the owner's filter on this endpoint.` Szálnál a kihagyottak: `N message(s) of this conversation are hidden by the owner's filter and were not changed.`
- `gmail-lookup`: több fiók közül a látható találat nyer; különben `hidden_by_filter`, ha bármelyikben rejtett volt.
- `manageLabel`: `assertFreeName` a `name`-re (create, rename, delete) és a `newName`-re, a mappa teljes nevére egységesítve, minden végponton, `allFilters` alapján. Szűrt fióknál a „still holds N messages” hiba szám nélküli. `updateLabels`: nem létező, de szűrőre illő név `not_permitted`.

- [ ] **Step 1: Bukó tesztek**
  - `filter-boundary`: a `MailProvider` és a `MailWriter` minden metódusa és minden regisztrált eszköz egy táblában, látható, rejtett és nem létező levéllel; **a teszt elbukik, ha egy regisztrált eszköznek nincs sora**; rejtett levélnél a hamis IMAP kliens egyetlen törzs-, forrás-, melléklet- vagy módosító hívást sem kap, és a válaszban nincs a rejtett levél tárgya, címe, szövege;
  - kézzel írt azonosítók: Gmailen „Bank” mappára mutató azonosító, ahol a levél címkéi közül hiányzik a „Bank”; `Bank` az `INBOX.Bank` helyett; `r: '@example.org'` részleges fejléc (`not_found`, darabszám nélkül); `ref` azonosító Gmail-fiókon;
  - vegyes szál: olvasás, címkézés, kuka csak a láthatókat érinti; csupa rejtett szál Gmailen `hidden_by_filter`, máshol `not_found`;
  - piszkozat: A írja, A látja; B módosítja, A már nem látja, B igen; kuka és visszaállítás után is a gazdáé; a küldés és az eltávolítás között rejtetté vált piszkozat a helyén marad, figyelmeztetéssel;
  - megszűnt név: minden levéleszköz `filter_broken`, a `list_accounts` és a `list_labels` működik; `manage_label create` a megszűnt névvel, a szülőjével és átnevezés rá mind `not_permitted`, szűretlen végponton is;
  - integráció GreenMailen: szál, piszkozat, kuka, válasz, továbbítás szűrt fiókon.
- [ ] **Step 2:** futtatás, elvárt: bukik. **Step 3:** Megvalósítás. **Step 4:** `check.sh` zöld, a meglévő levélréteg-tesztek állításai változatlanok.
- [ ] **Step 5:** Commit: `feat(mail): keep hidden mail out of every message call`

### Task 4: Jegyzék és keresés (D101-D107, D113)

`opus` készíti.

**Files:** Create `src/filter/index-store.ts`, `src/filter/index-builder.ts`, `tests/unit/filter-index.test.ts`, `tests/unit/filter-search.test.ts`; Modify `src/mail/{access,imap-provider}.ts`, `src/aggregate/search.ts`, `src/main.ts`, `src/log.ts`; Test: `tests/unit/{aggregate,main}.test.ts`, `tests/integration/filter.int.test.ts`.

**Interfaces:**
- Consumes: `fixedMasks`, `canEverPass`, `passesIndexed`, `fixedKey` (Task 1), `Visibility`, `OpenMailbox` (Task 3).
- Produces:

```ts
export type IndexState = { kind: 'ready' } | { kind: 'preparing'; percent: number } | { kind: 'failed' };
export class FilterIndex {
  constructor(deps: { path: string; pool: ImapPool; clock: Clock; log: FilterLogger })
  /** Háttérben indít, ha kell. A legnagyobb mappát egyedül építi. */
  sync(snapshot: Snapshot): void
  state(account: Account, rule: FilterRule): IndexState
  /** Mappazár nélkül hívandó. filter_preparing, ha waitMs alatt nem kész. */
  ready(account: Account, rules: readonly FilterRule[], path: string, waitMs: number): Promise<void>
  /** A hívó zárán belül: felveszi az új leveleket, és visszaadja az átengedett UID-okat. */
  allowed(client: ImapClient, account: Account, rules: readonly FilterRule[], mailbox: OpenMailbox): Promise<ReadonlySet<number>>
  close(): Promise<void>
}
// SearchPage változatlan: total már a szűrt darabszám
```

- Táblák: `indexes (id, account_key, server, rule_key, mailbox, uid_validity, last_uid, done)` és `rows (index_id, uid, show, hide, received_at)`; `server` a gép és a felhasználónév kivonata. A fájl `PRAGMA user_version`-je a jegyzék verziója; eltérés vagy sérülés: a fájl és a `-wal`, `-shm` társa törlődik, és üresen indul. Ha a fájl nem nyitható meg írásra, `state` `failed`, a szűrt keresés `internal` hibát ad, a szerver fut.
- Építés növekvő UID sorrendben, 500-as adagokban, adagonként külön `pool.use` és mappazár, a sorok és a `last_uid` egy tranzakcióban. Megszakadás után a `last_uid`-től folytatódik. `bodyStructure`-t csak melléklet-feltételnél kér, `internalDate`-et csak dátumfeltételnél. A `last_uid + 1:*` tartomány az utolsó levelet is visszaadja, ha nincs új: ezt ki kell szűrni.
- Kapcsolati hiba után 1, 5, majd 15 perc múlva próbálja újra, és a következő keresés is elindítja.
- `sync` törli azokat a jegyzékeket, amelyeket egyetlen fiók vagy végpont szűrője sem használ. Régi pillanatképpel futó kérés a saját `rule_key`-ével dolgozik; ha azt közben törölték, `filter_preparing`.
- Keresés: `ready` zár nélkül (5 s), majd a zárban `assertUsable`, `allowed`, `client.search`, metszet, lapszelet, `visibility.check`. Eltérésnél a zárban egyszer elölről; ha megint eltér, `search_failed`. Ha `allowed` 500-nál több új levelet találna, elengedi, és `filter_preparing`.
- Címkefeltétel Gmailen az „Összes levél” mappában: a feloldott nevekre `X-GM-RAW` `label:"a" OR label:"b"`, 20-as csoportokban, rendszercímkénél `in:` és `is:`. Idézőjelet tartalmazó névnél és a többi Gmail mappában a levelek címkéit kéri le. Más szervernél a mappa neve dönt.

- [ ] **Step 1: Bukó tesztek**
  - építés 1200 levélen: 3 adag, a sorokban csak szám van (a fájl bájtjaiban nincs meg a próbalevelek címe és tárgya), a zár adagok között szabad; megszakítás és folytatás; új levél; törölt levél; `UIDVALIDITY` váltás; módosított, törölt szűrő; két végpont azonos szabállyal egy jegyzék; sérült fájl; nem írható könyvtár;
  - **egyidejűség:** 50 párhuzamos keresés építés közben: nincs holtpont, mind `filter_preparing` vagy teljes eredmény, soha nem részleges;
  - keresés: a lapozás végig pontosan a látható leveleket adja, ismétlés nélkül; `total` a szűrt szám; csak rejtett levélre illő keresés válasza bájtra azonos a semmire sem illőével; a két ellenőrzés között megváltozott címke; két fiók, az egyik készül: a másik találatai megjönnek, és a hiba a fióké;
  - 45 címkére illő minta 3 kérés; ékezetes, többszintű, szóközös, idézőjeles név;
  - `main`: a szűrő mentése építést indít, leállítás megvárja a futó adagot.
- [ ] **Step 2:** futtatás, elvárt: bukik. **Step 3:** Megvalósítás. **Step 4:** `check.sh` zöld.
- [ ] **Step 5 (fő session):** mérés a tulajdonos helyi Gmail-fiókján, csak olvasva, darabszámmal és idővel: a teljes építés ideje és memóriája, egy szűrt keresés ideje, több címke egy kérésben ugyanazt adja-e, mint külön. Az eredmény a specifikáció „Mért tények” részébe kerül.
- [ ] **Step 6:** Commit: `feat(filter): search only the mail a filter lets through`

### Task 5: Mit tud róla az AI (D111-D113)

**Files:** Modify `src/server.ts`, `src/tools/{scope,read-tools}.ts`, `src/http/mcp-endpoints.ts`; Test: `tests/unit/{tools,mcp-endpoints,tool-texts}.test.ts`.

**Interfaces:** Consumes: `describeRule`, `AccountFilter`. Produces: `ToolScope` új mezője `filters: ReadonlyMap<string, AccountFilter>`.

- `list_accounts`: `filter: string | null`, két szabálynál a két mondat egymás után; hibásnál `The owner's filter is broken, so no mail of this account can be read.`
- `instructions`: a szűrt fiók sora után `  Only part of this mailbox is visible here. <mondat>`, a mondat legfeljebb 500 karakter, utána ` (full text in list_accounts)`. Egy záró sor: `Mail hidden by a filter exists but cannot be read here: say so instead of claiming that it does not exist.`
- `search`, `list_drafts`: `filteredAccounts: string[]`, a kérdezett fiókok közül a szűrtek azonosítója, mindig jelen van. `get_thread`: `hiddenByFilter`.

- [ ] **Step 1: Bukó tesztek:** a fenti alakok szűrő nélkül, eggyel, kettővel, hibással; 500 karakternél hosszabb szabály; `filteredAccounts` azonos rejtett találattal és anélkül; az eszközszövegek pillanatképe változatlan.
- [ ] **Step 2:** futtatás, elvárt: bukik. **Step 3:** Megvalósítás. **Step 4:** `check.sh` zöld.
- [ ] **Step 5:** Commit: `feat(tools): tell the model what a filter hides`

### Task 6: Szerkesztő az admin felületen (D115-D118)

**Files:** Create `src/admin/pages/filter.ts`, `src/admin/static/filter.js`, `tests/unit/admin-filter.test.ts`; Modify `src/admin/{app,account-form}.ts`, `src/admin/pages/{account,endpoint,overview,parts}.ts`, `src/admin/texts/{hu,en}.ts`, `src/admin/static/{site.js,site.css}`, `src/main.ts`; Test: `tests/unit/admin-{account,endpoint,overview,google,texts}.test.ts`.

**Interfaces:**
- Consumes: Task 1 (`filterRuleSchema`, `hidesNearlyAll`), Task 2 (`FilterInput`), Task 4 (`FilterIndex.state`).
- Produces: `POST /filter/preview` (a szabály JSON-ja és a fiók kulcsa; válasz `{ sentence, errors, warnings }` a böngésző nyelvén), `GET /accounts/:key/labels` (`{ labels: string[] } | { labels: null }`), mindkettő a munkamenet-ellenőrzés után.

- A minta a prototípus (`.superpowers/admin-prototype`: `filter.js`, `site.js`, `texts.mjs`, `site.css`, `filter-hu.png`, `mobile-filter-hu.png`). Az összehasonlítás, a mondat és a figyelmeztetések csak a szerveren élnek, a böngésző az előnézeti kérésből kapja őket; a `static/filter.js` csak a sorokat szerkeszti.
- Az űrlap rejtett mezője `filter` (fiók) és `filter-<fiókkulcs>` (végpont): a szabály JSON-ja, `''` = nincs szűrő, `keep` = marad. **Hiányzó mező = `keep`.** Hibás JSON: `eBroken`, semmi nem mentődik. Hibás feltétel a sora mellett jelenik meg, a beírt szűrő megmarad.
- A Google-belépésen átmenő és a tartott jelszavas mentés viszi magával a szűrőt.
- Olvashatatlan tárolt szűrő: a szerkesztő helyén figyelmeztetés és „Szűrő újraírása” gomb; amíg nem nyúlnak hozzá, `keep`.
- Állapot a szűrő mellett: kész, készül (N%), hibás. A „hibás” a címkelista betöltésekor derül ki.
- Az áttekintő táblázat celláiban és a felső határ sorában szűrőikon, `title` és képernyőolvasó-szöveggel.

**Új vagy a prototípustól eltérő magyar szövegek** (az angol ugyanezt mondja):

| Kulcs | Szöveg |
| --- | --- |
| `filterAiReads` | Amit ide írsz, azt az AI is olvassa. |
| `filterReady` | A szűrő kész. |
| `filterPreparing(p)` | A szűrő készül (`p`%). Addig a keresés nem működik ezen a fiókon. |
| `filterFailed` | A szűrő nem készült el, ezért a keresés nem működik ezen a fiókon. A szerver újra próbálja. |
| `filterUnreadable` | A mentett szűrő nem olvasható, ezért ez a fiók itt most nem elérhető. Írd meg újra. |
| `filterRewrite` | Szűrő újraírása |
| `gone(x)` | Ez a `x` már nem létezik. Amíg nem javítod, a fiók levelei itt nem érhetők el. |
| `noMatch(x)` | Most egyetlen `x` sem illik erre. |
| `filterKept` | A szűrő megmarad, és újra él, ha hozzáférést adsz. |

- [ ] **Step 1: Bukó tesztek:** mentés, módosítás, törlés mindkét oldalon; hiányzó mező, `keep`, hibás JSON, 21 feltétel; szűrő megmarad szint Nincs mellett, visszavonás után, Google-belépés után, sikertelen teszt utáni mentésnél; előnézet nem ír, munkamenet és helyes `Origin` nélkül nem válaszol; címkelista hibánál `null`; minden kiírt érték escape-elt (`"><script>` értékkel); a napló csak a `filter` mezőnevet tartalmazza; a két szótár kulcsai egyeznek; JavaScript nélkül a mondat látszik.
- [ ] **Step 2:** futtatás, elvárt: bukik. **Step 3:** Megvalósítás. **Step 4:** `check.sh` zöld; fej nélküli Chrome-ban a két oldal világos és sötét módban, 1280 és 390 px szélességen, billentyűzettel végigjárva, CSP hiba nélkül.
- [ ] **Step 5:** Commit: `feat(admin): edit mail filters`

### Task 7: Hiányzó Google naplósorok és dokumentáció (D114, D118)

**Files:** Modify `src/admin/app.ts`, `src/admin/log.ts`, `tests/unit/admin-google.test.ts`; `README.md`, a fő és az admin specifikáció.

- [ ] A 7. fázis végső átnézésének M3 pontja (`.superpowers/sdd/2026-12-27-phase-7-google-sign-in/final-review.md`): a három néma sikertelen Google-belépés `google_sign_in_failed` sort ír, okkal, érték nélkül. Teszt mindháromra. Commit: `fix(admin): log every failed Google sign-in`
- [ ] README: a szűrő használata, az ismert korlátok, `filter-index.sqlite` (nem kell menteni), „nem tárol levelet” pontosítása, visszaállás a 6. fázis elé (előbb a szűrt fiókok levétele a végpontokról), állapotsor. Fő specifikáció: hibakódok, `list_accounts`, tárolás, naplózás, a „Feature requestek” sora; admin specifikáció: fázistáblázat, D73 utalása. Commit: `docs(readme): describe the mail filter`

---

## Lezárás (fő session)

- [ ] Teljes ág átnézése friss `fable` subagenttel, a „Review Focus” pontjaival és a feladattal: találjon utat egy rejtett levélhez.
- [ ] Konténeres próba az élő image-ről: 3-as sémából 4-esre, visszaállás, memória a jegyzék építése alatt a `mem_limit`-hez mérve.
- [ ] **Alex kézi próbája** helyben: tesztcímes szűrő, címkés szűrő, a címke átnevezése és visszanevezése, „keress rá” egy rejtett levélre.
- [ ] Push, PR és merge külön OK-kal. Élesítés után a tulajdonos egy projekt végpontján állítja be az első szűrőt, utána mérés: egy tesztlevél látszik, más nem.
