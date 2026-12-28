import { DISPLAY_NAME_MAX_CHARS, NAME_MAX_CHARS } from '../../config/names.js';
import type { FieldError } from '../../config/registry.js';
import { DESCRIPTION_MAX_CHARS } from '../../config/schema.js';
import { MAX_DAYS, MAX_VALUE_LENGTH } from '../../filter/rule.js';
import type { TestOutcome } from '../../mail/connection-test.js';

const list = (xs: readonly string[]): string =>
  xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} és ${xs.slice(-1).join('')}`;

/** The article before a name; 1 and 5 are read with a vowel (egy, öt). */
const article = (word: string): string => (/^[aeiouáéíóöőúüű15]/i.test(word) ? 'Az' : 'A');

const ago = (minutes: number): string => {
  if (minutes < 1) return 'az imént';
  if (minutes < 60) return `${String(minutes)} perce`;
  if (minutes < 1440) return `${String(Math.round(minutes / 60))} órája`;
  if (minutes < 2880) return 'tegnap';
  return `${String(Math.round(minutes / 1440))} napja`;
};

const name = `Adj meg egy megjelenő nevet, legfeljebb ${String(DISPLAY_NAME_MAX_CHARS)} karakterrel.`;

export const hu = {
  /** By rank: none, read, draft, send. `does` follows the same order. */
  levels: ['Nincs', 'Olvasás', 'Piszkozat', 'Küldés'],
  does: [
    'Nem fér hozzá a fiókhoz',
    'Kereshet és olvashat a levelek között',
    'Piszkozatot is írhat, címkézhet, áthelyezhet, kukába és spambe tehet',
    'Küldhet, válaszolhat és továbbíthat is',
  ],
  ago,
  /** A client's last use is only known to the hour, so nothing finer is claimed. */
  lastUsed: (minutes: number) => `Használva: ${minutes < 60 ? 'az elmúlt órában' : ago(minutes)}`,

  switchLanguage: 'Switch to English',
  theme: 'Sötét téma',
  themeTip: 'Világos vagy sötét téma',
  signOut: 'Kijelentkezés',
  close: 'Üzenet bezárása',
  undo: 'Visszavonás',
  cancel: 'Mégse',
  edit: 'Szerkesztés',

  signIn: 'Bejelentkezés',
  password: 'Jelszó',
  code: 'Ellenőrző kód',
  codeTip: '6 számjegy a hitelesítő alkalmazásból',
  signInFailed: 'Hibás jelszó vagy kód.',
  signInBlocked: (seconds: number) =>
    `Túl sok sikertelen próbálkozás. Próbáld újra ${
      seconds < 60 ? `${String(seconds)} másodperc` : `${String(Math.ceil(seconds / 60))} perc`
    } múlva.`,

  access: 'Hozzáférés',
  addAccount: 'Új fiók',
  newEndpoint: 'Új végpont',
  legend: 'Jelmagyarázat',
  legendHeld: 'Küldésre van állítva, de a fiók felső határa csak Piszkozatot enged',
  accounts: 'Fiókok',
  endpoints: 'Végpontok',
  clients: 'Bejelentkezett kliensek',
  notConnected: 'nincs kapcsolat',
  editAccount: (account: string) => `${account} fiók szerkesztése`,
  editEndpoint: (endpoint: string) => `${endpoint} végpont szerkesztése`,
  limit: 'Fiók felső határa',
  limitRow: 'Egyetlen végpont sem tehet ennél többet a fiókkal. Itt módosíthatod.',
  limitAria: (account: string, level: string) =>
    `${account} fiók felső határa: ${level}. Módosítás`,
  asks: 'küldés előtt kérdez',
  limitMenu: (account: string) => `${account} fiók felső határa`,
  limitMenuLead: 'Ez a fiókra vonatkozik, nem egyetlen végpontra.',
  changesWith: (endpoints: readonly string[]) =>
    `Ezek a végpontok is változnak: ${list(endpoints)}`,
  limitMenuNote:
    'A végpontok megjegyzik a saját beállításukat. Ha újra feljebb viszed a határt, visszakapják.',
  everything: 'Minden fiók',
  everythingHint: 'Beépített végpont. Mindig a fiókok felső határa érvényes rá.',
  everythingAria: (account: string, level: string) =>
    `${account}: ${level}, ugyanaz, mint a fiók felső határa`,
  cellAria: (endpoint: string, account: string, state: string) =>
    `${endpoint}, ${account} fiók: ${state}. Módosítás`,
  noAccess: 'nincs hozzáférés',
  heldState: (now: string, own: string) =>
    `${now}, a beállítás ${own}, de a fiók felső határa nem enged többet`,
  heldOption: (level: string) => `A fiók felső határa most csak ennyit enged: ${level}`,
  menuTitle: (endpoint: string, account: string) => `${endpoint}, ${account} fiók`,
  live: (clients: readonly string[]) =>
    `Bejelentkezve: ${list(clients)}. A módosítás azonnal érvénybe lép.`,
  reachesNothing: 'Egyetlen fiókot sem ér el',
  revoke: 'Kijelentkeztetés',
  revokeAria: (client: string, path: string) => `${client} kijelentkeztetése, ${path}`,
  revokeTitle: (client: string) => `Kijelentkezteted ezt a klienst: ${client}?`,
  revokeText: (path: string) =>
    `Azonnal elveszíti a hozzáférését ehhez a végponthoz: ${path}. Csak új bejelentkezés után használhatja újra.`,
  copyAria: (url: string) => `URL másolása: ${url}`,
  copyTip: 'URL másolása',
  copyUrl: 'URL másolása',
  copyFailed: 'A böngésző nem engedélyezte a másolást. Jelöld ki az URL-t, és másold ki kézzel.',
  emptyTitle: 'Még nincs fiók',
  emptyText: 'Először adj hozzá egy postafiókot. A beépített /mcp végpont azonnal eléri.',
  missingTitle: 'Ez az oldal nem található',
  missingText: 'Lehet, hogy már törölted.',
  back: 'Vissza a hozzáférésekhez',

  nothingSaved: 'A mentés nem sikerült.',
  unsaved: 'Vannak nem mentett változtatások.',
  changedHere: 'Módosítva, nincs mentve',
  save: 'Mentés',
  leaveTitle: 'Elveted a nem mentett változtatásokat?',
  leaveText: 'Ha továbblépsz, elveszik, amit ezen az oldalon módosítottál.',
  leave: 'Elvetés és továbblépés',
  stay: 'Maradok',

  connection: 'Kapcsolat',
  kind: 'Típus',
  gmail: 'Gmail',
  server: 'Más szerver',
  gmailHint: 'Google Workspace-fiókhoz is ezt válaszd.',
  address: 'E-mail-cím',
  addressHint:
    'Erről a címről mennek ki a levelek, és az AI is látja. Ezzel jelentkezünk be, hacsak nem adsz meg külön felhasználónevet.',
  host: (protocol: string) => `${protocol}-szerver`,
  port: 'Port',
  user: 'Felhasználónév',
  userHint: 'Hagyd üresen, ha megegyezik az e-mail-címmel.',
  appPassword: 'Alkalmazásjelszó',
  pwNew:
    'Titkosítva tároljuk, és később nem lehet megnézni. Gmailhez a Google-fiókod Alkalmazásjelszavak oldalán hozhatsz létre egyet.',
  pwKeep: 'Már van elmentett jelszó. Ha üresen hagyod, az marad érvényben.',
  pwAgain: 'Megváltoztak a kapcsolat adatai, ezért írd be újra a jelszót.',
  pwPending:
    'Az imént beírt jelszót a szerver 5 percig megjegyzi. Addig csak akkor kell újra beírnod, ha módosítod a kapcsolat adatait. Itt nem jelenik meg.',
  /** A form that counted on a remembered password, saved after it was forgotten. */
  pwForgotten:
    'Az imént beírt jelszót már nem őrizzük. Írd be újra, vagy hagyd üresen, és a korábban elmentett marad érvényben.',
  /** The same for a new account, which has no saved password. */
  pwForgottenNew: 'Az imént beírt jelszót már nem őrizzük, ezért írd be újra.',
  authMethod: 'Belépés módja',
  authGoogle: 'Google-bejelentkezés',
  authPassword: 'Alkalmazásjelszó',
  authGoogleHint: 'Mentéskor a Google oldalán lépsz be. A jelszavadat a szerver nem látja.',
  googleGo: 'Belépés Google-lel',
  signInAgain: 'Belépés újra',
  signInNeeded: 'Újra be kell lépni',
  signInNeededText:
    'A Google megszüntette a hozzáférést, például jelszóváltás vagy visszavonás miatt. Lépj be újra, a beállítások megmaradnak.',
  googleOther: (got: string, expected: string) =>
    `Másik Google-fiókkal léptél be (${got}). Ehhez a fiókhoz ezzel kell: ${expected}.`,
  googleScope:
    'Nem engedélyezted a levelek elérését. Lépj be újra, és a Google oldalán hagyd bepipálva.',
  googleDenied: 'A Google-belépés megszakadt, semmi nem mentődött.',
  googleExpired: 'A Google-belépés ideje lejárt. Indítsd el újra.',
  googleFailed: 'A Google most nem fogadta el a belépést. Próbáld újra később.',
  googleNoLasting:
    'A Google nem adott tartós hozzáférést, ezért semmi nem mentődött. Lépj be újra.',
  /** Of a stored test result, which does not say which of the two it was. */
  googleNoAnswer: 'A Google vagy a levelezőszerver nem válaszolt.',
  googleClient:
    'A Google elutasította a szerver kliensét. Ellenőrizd a Google Cloudban beállított átirányítási címet és a szerver két Google változóját.',
  googleNotSet:
    'A szerveren nincs beállítva a Google kliens, ezért ez a fiók most nem éri el a leveleket.',
  /** The link to Google's page comes after it. */
  googleRevoke: 'A Google-nél megadott hozzáférés ettől még megmarad. Itt vonhatod vissza:',
  /** On the page that sends the answer of Google on, for a browser without JavaScript. */
  googleContinue: 'Folytatás',
  stTested: (when: string) => `tesztelve: ${when}`,
  stUntested: 'még nincs tesztelve',
  stStale: 'a legutóbbi teszt óta módosult',
  stAsk: 'küldés előtt kérdez',
  stLimit: (level: string) => `Legfeljebb ${level}`,
  stNoPurpose: 'nincs megadva, mire való',
  stFilter: 'van szűrő',
  stNoFilter: 'nincs szűrő',
  stBadFilter: 'a szűrő nem olvasható',
  testOk: (when: string) => `Az olvasás és a küldés is működik. Tesztelve: ${when}.`,
  testNever: 'Még nincs tesztelve.',
  testStale: 'A legutóbbi teszt óta módosult. Mentéskor újra teszteljük.',
  testBad: (why: string, when: string) => `${why} Tesztelve: ${when}.`,
  test: 'Kapcsolat tesztelése',
  /** Why a connection test did not succeed. */
  why: {
    rejected:
      'A levelezőszerver elutasította a bejelentkezést. Ellenőrizd a címet és az alkalmazásjelszót.',
    /** A stored test result does not say which server it was, hence null. */
    unreachable: (host: string | null) =>
      host === null
        ? 'Nem válaszol a levelezőszerver. Ellenőrizd a szerver nevét és a portot.'
        : `Nem válaszol a szerver: ${host}. Ellenőrizd a nevét és a portot.`,
    limited:
      'Ennél a szervernél ezzel a felhasználónévvel túl sok volt az elutasított bejelentkezés, ezért most nem próbálkozunk. Próbáld újra negyed óra múlva.',
  } satisfies Record<Exclude<TestOutcome['result'], 'ok'>, string | object>,
  saveAnyway: 'Mentés mindenképp',
  anywayText:
    'Így is elmentheted. Amíg egy teszt nem sikerül, a fiók mellett a „nincs kapcsolat” jelzés látszik.',

  forAi: 'Amit az AI lát',
  displayName: 'Megjelenő név',
  accountNameHint:
    'Itt ezen a néven látod. Az AI is megkapja, ezért megérti, ha így hivatkozol a fiókra.',
  aiId: 'Azonosító az AI-nak',
  aiIdHint:
    'Ezt a rövid nevet használja az AI, amikor a fiókkal dolgozik. Bármikor módosíthatod, a bejelentkezések megmaradnak.',
  allowed: 'Csak betű, szám és kötőjel lehet benne. Az ékezetes és a nagybetűket átírjuk.',
  purpose: 'Mire való a fiók?',
  purposeHint: 'Egy sor. Segít az AI-nak kiválasztani a megfelelő fiókot.',
  signature: 'Aláírás',
  accessSection: 'Hozzáférés',
  limitLead: 'Egyetlen végpont sem tehet ennél többet a fiókkal.',
  ask: 'Küldés előtt mindig kérdezzen',
  askHint:
    'Az ezt támogató kliensek, például a Claude Code, minden küldés, válasz és továbbítás előtt jóváhagyást kérnek tőled. Csak azután hat, hogy a kliens frissítette az eszközlistát. A claude.ai-ban a connector beállítása számít.',
  del: 'Törlés',
  delAccountText: 'Csak a MailMCP-ből törlődik. A postafiók és a levelek megmaradnak.',
  delAccount: 'Fiók törlése',
  delAccountTitle: (account: string) => `Törlöd ezt a fiókot: ${account}?`,
  delLoses: (endpoints: readonly string[]) =>
    `Ezek a végpontok megmaradnak, de ezt a fiókot már nem érik el: ${list(endpoints)}.`,
  delEmpty: (endpoints: readonly string[]) =>
    `Ezek a végpontok ezután egyetlen fiókot sem érnek el: ${list(endpoints)}. A klienseik bejelentkezve maradnak.`,
  delNoEndpoint: 'Csak a beépített /mcp végpont éri el.',
  delFinal: 'A levelek megmaradnak a szerveren. A törlést nem lehet visszavonni.',
  addWhat: 'Mi történik hozzáadáskor?',
  addTest:
    'Először teszteljük a kapcsolatot. Ha nem sikerül, akkor is dönthetsz a hozzáadás mellett.',
  addMcp: 'A /mcp végpont azonnal eléri,',
  addMcpTail: 'legfeljebb a választott felső határig.',
  addLive: (clients: readonly string[]) => `Ott bejelentkezve: ${list(clients)}.`,
  addOthers: 'A többi végpont csak akkor éri el, ha hozzáférést adsz neki.',
  testAndAdd: 'Tesztelés és hozzáadás',

  url: 'URL',
  slugNewHint: 'Addig módosíthatod, amíg egyetlen kliens sincs bejelentkezve.',
  slugFree: 'Nincs bejelentkezett kliens, ezért módosíthatod.',
  slugLocked:
    'A bejelentkezések ehhez az URL-hez kötődnek. Ha kijelentkezteted a klienseket, módosíthatod.',
  slugMoved:
    'A régi URL megszűnik. Ahol connectorként már beállítottad, ott át kell írnod az újra.',
  reach: 'Elérhető fiókok',
  heldNote: (account: string, level: string) =>
    `${article(account)} ${account} fiók felső határa most csak ennyit enged: ${level}. Ha feljebb viszed a határt, ez a beállítás lép életbe.`,
  accountFilterNote: 'A fiók saját szűrője is érvényes.',
  chooseLevel: 'Válaszd ki minden fióknál, mit tehet vele ez a végpont.',
  create: 'Végpont létrehozása',
  appliesTo: (clients: readonly string[]) =>
    `Mentés után azonnal érvényes, bejelentkezve: ${list(clients)}.`,
  nextTitle: 'Mi a következő lépés?',
  next1:
    'Másold be az URL-t a kliensedbe távoli MCP-szerverként vagy connectorként, majd onnan jelentkezz be.',
  next2:
    'A végpont csak a kiválasztott fiókokat éri el. A később hozzáadott fiókokhoz külön kell hozzáférést adnod.',
  noClients: 'Még nincs. Add meg az URL-t egy kliensben, és onnan jelentkezz be.',
  delEndpointText: 'A fiókok megmaradnak.',
  delEndpoint: 'Végpont törlése',
  delEndpointTitle: (endpoint: string) => `Törlöd ezt a végpontot: ${endpoint}?`,
  delEndpointStops: (path: string) => `Ez az URL azonnal megszűnik: ${path}.`,
  delEndpointOut: (clients: readonly string[]) =>
    `Ezek a kliensek kijelentkeznek: ${list(clients)}.`,
  delEndpointNoOut: 'Nincs bejelentkezett kliens.',
  delEndpointFinal: 'A fiókok megmaradnak. A törlést nem lehet visszavonni.',

  filter: 'Levélszűrő',
  filterAdd: 'Szűrő hozzáadása',
  filterEdit: 'Szűrő szerkesztése',
  filterAccountLead:
    'Minden végponton érvényes, a /mcp végponton is. Egy végpont tovább szűkítheti.',
  filterAiReads: 'Amit ide írsz, azt az AI is olvassa.',
  filterReady: 'A szűrő kész.',
  filterPreparing: (percent: number) =>
    `A szűrő készül (${String(percent)}%). Addig a keresés nem működik ezen a fiókon.`,
  filterFailed:
    'A szűrő nem készült el, ezért a keresés nem működik ezen a fiókon. A szerver újra próbálja.',
  filterUnreadable:
    'A mentett szűrő nem olvasható, ezért ez a fiók itt most nem elérhető. Írd meg újra.',
  /** Under the account on the overview. */
  filterBroken: 'A szűrő hibás',
  filterNeedsGmail:
    'Mappára szóló szűrő ennél a fióknál csak Gmail típussal működik. Amíg nem javítod, a fiók levelei itt nem érhetők el.',
  filterRewrite: 'Szűrő újraírása',
  filterKept: 'A szűrő megmarad, és újra él, ha hozzáférést adsz.',
  filterNoJs: 'A szűrő szerkesztéséhez JavaScript kell.',
  filterNoPreview:
    'Az összefoglaló most nem frissíthető. A szerver a mentéskor is ellenőrzi a szűrőt.',
  /** Before the sentence of a filter on the overview. */
  filterOf: (endpoint: string, account: string) => `${endpoint}, ${account} fiók szűrője`,
  filterOfAccount: (account: string) => `${account} fiók saját szűrője`,
  show: 'Csak az látszódjon, ami megfelel ennek',
  hide: 'Rejtve maradjon, ami megfelel ennek',
  filterStar: 'A * bármennyi karaktert helyettesít: a *@example.com a domain minden címét jelenti.',
  filterValues:
    'Több értéket vesszővel válassz el: elég, ha az egyik illik, a „nem” viszonyoknál pedig egyik sem illhet.',
  filterGroup: 'Ha egy feltételt a fogantyújánál egy másikra húzol, csoport lesz belőlük.',
  filterAddress: 'A feladónál és a címzettnél csak az e-mail-cím számít, a név nem.',
  filterImap:
    'Csak olyan címke használható, amely a Gmail beállításai szerint IMAP-ban is látszik.',
  filterDrafts:
    'Az itt írt piszkozatokat ez a végpont a szűrőtől függetlenül látja. Más végpont csak akkor látja őket, ha ott a szűrők átengedik.',
  filterDraftsAccount:
    'Egy piszkozatot a szűrőtől függetlenül csak az a végpont lát, amelyiken készült. Más végpont csak akkor látja, ha ott a szűrők átengedik.',
  /** Under a condition that hides new mail. */
  newDrafts:
    'Kivéve az itt írt piszkozatokat: azokat ez a végpont így is eléri, csak a keresés nem adja vissza.',
  newDraftsAccount:
    'Kivéve a piszkozatokat azon a végponton, amelyiken készültek: ott így is elérhetők, csak a keresés nem adja vissza.',
  addCondition: 'Feltétel',
  addConditionAria: 'Feltétel hozzáadása',
  removeCondition: 'Feltétel törlése',
  removeGroup: 'Csoport törlése',
  joinAria: 'A sorok között',
  moveCondition:
    'Áthelyezés: húzd, vagy használd a nyilakat (fel és le: mozgatás, jobbra: csoportba, balra: ki a csoportból)',
  summary: 'Egy mondatban',
  preset: 'Az utolsó 7 nap elrejtése a belépési kódok miatt',
  fieldAria: 'Mit vizsgáljon',
  relAria: 'Viszony',
  valueAria: 'Érték',
  daysAria: 'Napok száma',
  days: 'nap',
  fields: {
    from: 'Feladó',
    to: 'Címzett/másolat',
    subject: 'Tárgy',
    attach: 'Melléklet',
    date: 'Dátum',
  },
  labelName: { gmail: 'Címke', server: 'Mappa' },
  rels: {
    is: 'egyezik',
    isnot: 'nem egyezik',
    has: 'tartalmazza',
    hasnot: 'nem tartalmazza',
    yes: 'van',
    no: 'nincs',
    older: 'régebbi, mint',
    newer: 'újabb, mint',
  },
  placeholders: {
    from: 'anna@example.com, *@example.com',
    to: 'me@example.com, *@example.com',
    subject: 'számla, nyugta',
    label: 'Számlák, Munka/Ügyfelek',
  },
  pickLabel: 'Válassz a listából',
  /** Before the name. */
  missingName: 'Hiányzik',
  noList: 'A lista most nem kérdezhető le, ezért írd be a pontos nevet.',
  /** `noun` is one of words.noun, in both. */
  gone: (noun: string) =>
    `Ez a ${noun} már nem létezik. Amíg nem javítod, a fiók levelei itt nem érhetők el.`,
  noMatch: (noun: string) => `Most egyetlen ${noun} sem illik erre.`,
  nearlyAll:
    'Ez szinte minden levelet elrejt, mert elég, ha a tagadó feltételek egyike igaz. Valószínűleg „és” kell közéjük.',
  /** The parts of the sentence that says a filter. */
  words: {
    and: 'és',
    or: 'vagy',
    missing: '?',
    quote: (x: string) => `„${x}”`,
    from: {
      has: (x: string) => `a feladó címében szerepel: ${x}`,
      hasnot: (x: string) => `a feladó címében nem szerepel: ${x}`,
      is: (x: string) => `a feladó ${x}`,
      isnot: (x: string) => `a feladó nem ${x}`,
    },
    to: {
      has: (x: string) => `a címzett/másolat címében szerepel: ${x}`,
      hasnot: (x: string) => `a címzett/másolat címében nem szerepel: ${x}`,
      is: (x: string) => `a címzett/másolat ${x}`,
      isnot: (x: string) => `a címzett/másolat nem ${x}`,
    },
    subject: {
      has: (x: string) => `a tárgyban szerepel: ${x}`,
      hasnot: (x: string) => `a tárgyban nem szerepel: ${x}`,
      is: (x: string) => `a tárgy ${x}`,
      isnot: (x: string) => `a tárgy nem ${x}`,
    },
    labels: {
      gmail: {
        has: (x: string) => `a címke nevében szerepel: ${x}`,
        hasnot: (x: string) => `a címke nevében nem szerepel: ${x}`,
        is: (x: string) => `a címke ${x}`,
        isnot: (x: string) => `a címke nem ${x}`,
      },
      server: {
        has: (x: string) => `a mappa nevében szerepel: ${x}`,
        hasnot: (x: string) => `a mappa nevében nem szerepel: ${x}`,
        is: (x: string) => `a mappa ${x}`,
        isnot: (x: string) => `a mappa nem ${x}`,
      },
    },
    noun: { gmail: 'címke', server: 'mappa' },
    attach: { yes: 'van melléklete', no: 'nincs melléklete' },
    date: {
      older: (days: string) => `${days} napnál régebbi`,
      newer: (days: string) => `${days} napnál újabb`,
    },
    /** Before the lines of a group. */
    group: { and: 'mindegyik igaz:', or: 'legalább az egyik igaz:' },
    /** Before a half: what is shown, what is hidden of that, and what is hidden of everything. */
    only: 'Csak ez látszik:',
    butNot: 'Ebből is rejtve marad:',
    allBut: 'Minden látszik, kivéve:',
    neither: 'Minden levél látszik.',
  },
  eAddrList: 'Írj be egy címet, vagy töröld ezt a sort.',
  eAddrOdd: (x: string) => `Ez nem teljes cím: „${x}”. Írj * jelet oda, ahol bármi állhat.`,
  eAddrDomain: (domain: string) => `A domain minden címéhez ezt írd be: *@${domain}`,
  eOnlyStar: 'A * magában mindenre illik. Írj mellé valamit, vagy töröld ezt a sort.',
  eTextList: 'Adj meg egy értéket, vagy töröld ezt a sort.',
  eDays: `1 és ${String(MAX_DAYS)} közötti napot adj meg.`,
  eLong: `Ez túl hosszú, legfeljebb ${String(MAX_VALUE_LENGTH)} karakter lehet.`,
  eMany: (most: number) => `Ide legfeljebb ${String(most)} feltétel fér.`,
  eBroken: 'A szűrő hibásan érkezett meg. A mentett szűrőt látod.',

  /** Why a save was refused, by FieldError and then by the name Registry gives the field. */
  errors: {
    invalid: {
      name,
      id: `Adj meg egy azonosítót kisbetűkkel, számokkal és kötőjellel, legfeljebb ${String(NAME_MAX_CHARS)} karakterrel.`,
      address: 'Adj meg egy teljes e-mail-címet.',
      username: 'A felhasználónév egyetlen sor legyen.',
      imapHost: 'Add meg az IMAP-szervert.',
      imapPort: '1 és 65535 közötti portot adj meg.',
      smtpHost: 'Add meg az SMTP-szervert.',
      smtpPort: '1 és 65535 közötti portot adj meg.',
      description: `Egy sorban írd le, mire való a fiók, legfeljebb ${String(DESCRIPTION_MAX_CHARS)} karakterrel.`,
      signature: 'Ez az aláírás nem menthető.',
      limit: 'Válassz felső határt.',
      filter: 'Ez a szűrő így nem menthető.',
      slug: `Az URL végén csak kisbetű, szám és kötőjel lehet, legfeljebb ${String(NAME_MAX_CHARS)} karakter.`,
      key: 'Ez már nem létezik. Lehet, hogy törölted.',
      endpointKey: 'Ez a végpont már nem létezik. Lehet, hogy törölted.',
      accountKey: 'Ez a fiók már nem létezik. Lehet, hogy törölted.',
    },
    taken: {
      name: 'Már van ilyen nevű fiók.',
      id: 'Ezt az azonosítót már egy másik fiók használja.',
      slug: 'Ez az URL már foglalt.',
    },
    locked: {
      slug: (clients: readonly string[]) =>
        `Az URL most nem módosítható, mert van bejelentkezett kliens: ${list(clients)}.`,
    },
    required: { password: 'Írd be az alkalmazásjelszót.' },
    password_again: {
      password: 'Megváltoztak a kapcsolat adatai, ezért írd be újra az alkalmazásjelszót.',
    },
    stale: {
      key: 'Közben megváltozott. Az oldal már a mostani adatokat mutatja, ezért végezd el újra a módosítást.',
    },
  } satisfies Record<FieldError, object>,

  tSaved: (what: string) => `Elmentve: ${what}.`,
  tLimitNow: (level: string) => `Az új felső határ: ${level}.`,
  tAdded: (account: string) => `Hozzáadva: ${account}. A /mcp végpont már eléri, a többi még nem.`,
  tAnyway: (account: string) => `Elmentve, de nincs kapcsolat: ${account}.`,
  tEndpointSaved: (endpoint: string, clients: readonly string[]) =>
    `Elmentve: ${endpoint}.${clients.length ? ` ${list(clients)} már így éri el.` : ''}`,
  tMoved: (path: string) => `Az új URL: ${path}. A connectorokban is írd át.`,
  tCreated: (endpoint: string) => `Létrejött: ${endpoint}. Másold be az URL-jét a kliensedbe.`,
  tUndoRefused: 'Nem lehet visszavonni, mert közben megváltozott.',
  tRevoked: (client: string, path: string) => `Kijelentkeztetve: ${client}, ${path}.`,
  tTestOk: (account: string) => `${account}: az olvasás és a küldés is működik.`,
  tTestBad: (account: string, why: string) => `${account}: ${why}`,
  tTestMoved: (account: string) =>
    `${account}: a kapcsolat közben megváltozott, ezért ennek a tesztnek az eredményét nem mentettük el. Teszteld újra.`,
  tLimit: (account: string, level: string, endpoints: number) =>
    `${article(account)} ${account} fiók új felső határa: ${level}. ${String(endpoints)} végpontot érint.`,
  tDeletedAccount: (account: string) => `Törölve: ${account}.`,
  tDeletedEndpoint: (endpoint: string, clients: readonly string[]) =>
    `Törölve: ${endpoint}.${clients.length ? ` Kijelentkeztetve: ${list(clients)}.` : ''}`,
  tAccess: (endpoint: string, account: string, level: string) =>
    `${endpoint}, ${account} fiók. Az új hozzáférés: ${level}.`,
  tHeld: (endpoint: string, account: string, own: string, now: string) =>
    `${endpoint}, ${account} fiók. A beállítás ${own}, de a felső határ csak ennyit enged: ${now}.`,
  tNone: (endpoint: string, account: string) =>
    `${endpoint} már nem éri el ezt a fiókot: ${account}.`,
  tNothing: (endpoint: string) => `${endpoint} már egyetlen fiókot sem ér el.`,
  tApplies: (clients: readonly string[]) => `${list(clients)} számára már érvényes.`,
};
