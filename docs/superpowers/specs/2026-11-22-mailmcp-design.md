# MailMCP: tervezési specifikáció

Dátum: 2026-11-22
Állapot: jóváhagyásra vár

Az 5. fázist (admin felület, fiókok az adatbázisban, saját végpontok, jogosultságok) az [admin specifikáció](2026-12-26-admin-design.md) írja le. A D54 és D75 közötti döntések ott vannak. A 6. fázist (levélszűrő) a [levélszűrő specifikáció](2026-12-27-mail-filter-design.md) írja le, a döntései D91-től számozódnak. A 7. fázist (Google bejelentkezés) a [Google specifikáció](2026-12-27-google-sign-in-design.md) írja le, a döntései D76-tól számozódnak.

## Cél

Egy távoli MCP szerver a VPS-en, amely a Claude Gmail connectorához hasonló képességeket ad, de egyszerre több (legalább 5) postafiókhoz: Gmail, Google Workspace és általános IMAP/SMTP fiókokhoz. Két módon csatolható:

- **claude.ai connectorként**: minden fiók látszik, a keresés egyszerre több fiókban is fut;
- **mappánként `.mcp.json`-nal a Claude Code-ban**: egy mappához pontosan egy fiók tartozik.

## A Claude Gmail connector képességei (a kiindulópont)

Mérés alapja: a connector eszközlistája és paramétersémái egy Claude Code munkamenetben, 2026-11-21-én. Valódi levelet nem olvastunk.

| Terület | Connector eszközök | Részletek |
|---|---|---|
| Keresés | `search_threads` | Gmail keresőszintaxis, lapozás (max. 50 szál laponként), 4 nézet |
| Olvasás | `get_thread`, `get_message` | plain text, HTML, metadata, RAW MIME |
| Melléklet | `download_gmail_attachment` | max. 12 MB |
| Küldés | `send_message`, `reply`, `forward` | HTML, cc/bcc, mellékletek összesen 25 MB, inline képek, aláírás, szálba illesztés |
| Piszkozat | `create_draft`, `update_draft`, `get_draft`, `list_drafts`, `delete_draft` | |
| Címkék | `list_labels`, `create_label`, `update_label`, `delete_label`, `label_*`, `unlabel_*`, `update_message_labels` | olvasott jelzés, archiválás, csillag is címkével |
| Kuka, spam | `trash_*`, `untrash_*`, `mark_*_spam`, `unmark_*_spam` | üzenetre és szálra |

Nincs benne: végleges törlés, szűrők, automatikus válasz, aláírás szerkesztése, kötegelt műveletek, névjegyek. Csak egy fiókot kezel.

## Döntések

| # | Döntés | Indok |
|---|---|---|
| D1 | Minden fiók IMAP és SMTP protokollon érhető el, Gmailnél a Gmail IMAP kiterjesztéseivel (`X-GM-RAW`, `X-GM-THRID`, `X-GM-MSGID`, `X-GM-LABELS`) | Egy kódút, egy szemantika, egy tesztkészlet minden fiókra |
| D2 | A szerver a levelezőszerverekhez fiókonkénti **alkalmazásjelszóval** csatlakozik | Nem kell Google Cloud projekt és fiókonkénti OAuth hozzájárulás. Teljes postafiók hozzáférést ad, a szűkítést a jogosultsági szint végzi (D4). Módosítja: D77 (a Gmail fiók Google bejelentkezéssel is csatolható) |
| D3 | **POP3 nincs** | A POP3 csak letölti a beérkezett leveleket: nincsenek mappák, címkék, jelzők, szálak és szerveroldali keresés. A connector szintjéhez saját levélindex kellene a VPS-en, ami nagyjából megduplázná a projektet. Minden jelenlegi fióknak van IMAP-ja. Ha egyszer csak POP3-as fiók jön, új `MailProvider` adapterként hozzáadható |
| D4 | Fiókonkénti jogosultsági szint: `read`, `draft`, `send` | A `send` szinttel a connectorral azonos működés érhető el, a fontos fiókok pedig korlátozhatók |
| D5 | Egy felhasználó (az első verzióban) | A többfelhasználós mód felhasználókezelést és felhasználónkénti titkokat igényelne, ami megsokszorozza a támadási felületet. A konfig `owner` mezője és a hívásokon végigvitt felhasználói azonosító nyitva hagyja a bővítést. Az `owner` mezőt a D58 megszüntette. |
| D6 | OAuth mindenhol, a mappánkénti Claude Code is OAuth-tal lép be | Egy hitelesítési mechanizmus. A `.mcp.json` titkot nem tartalmaz, commitolható |
| D7 | Nincs levélcache és levélindex | 5 fióknál az IMAP keresés elég gyors; a cache a szűkös RAM-ot és a szinkronhibák esélyét növelné. Kivétel a levélszűrő jegyzéke, amely levéladatot nem tárol (D101, D107) |
| D8 | TypeScript, hivatalos MCP SDK v2, pnpm, vitest | Ugyanez a stack fut a WebFetch projektben, a tooling és a minták újrahasznosíthatók |
| D9 | Kódkommentek angolul, README és dokumentáció magyarul | Alex többi projektjének mintája |
| D10 | Kliensazonosítás **Client ID Metadata Documenttel (CIMD)**, dinamikus kliensregisztráció (DCR) nélkül. Csak az engedélyezett pontos `client_id` URL-ek fogadhatók el (D47): a claude.ai connectoré (`https://claude.ai/oauth/mcp-oauth-client-metadata`) és a Claude Code-é (`https://claude.ai/oauth/claude-code-client-metadata`) | Mindkét Claude kliens CIMD-vel jelentkezik be (lásd „Mért tények”), ezért a DCR tartalék nem kell. Nincs nyilvános regisztrációs végpont és kliensadatbázis, és idegen kliens el sem indíthatja a folyamatot. Mivel a szerver csak erről a két URL-ről tölt le metaadatot, SSRF sem lehetséges. A korábbi originlista (`https://claude.ai`, `https://claude.com`) alatt bárki bármilyen útvonalat megadhatott `client_id`-ként, például egy ott közzétett dokumentumét. A `https://claude.com` kikerült, mert egyik mért kliens sem használja. Ha egy kliens új `client_id`-ra vált, a bejelentkezés `authorize_rejected` eseménnyel áll meg, a naplósor `client` mezője mutatja az új azonosítót (D47), és az kerül a listába. A `client_id` nem hitelesítés: a dokumentum nyilvános, bárki megadhatja, a belépést a jelszó és a TOTP védi (D31). A lista csak a `/authorize`-nál számít, a refresh token a grant saját `client_id`-jához mér (`TokenService.refresh`), ezért egy azonosító törlése a listából a meglévő engedélyezéseket nem vonja vissza; arra a `tokens revoke` való (D36) |
| D11 | Authorization szerver saját megvalósítással; az erőforrásszerver oldalon az MCP SDK segédei | Az SDK v2 csak az erőforrásszerver oldalt adja (lásd „Mért tények”) |

## Architektúra

Egyetlen Node folyamat Docker konténerben, nyilvános HTTPS hostnév mögött, Streamable HTTP MCP transzporttal.

### Végpontok

| Útvonal | Szerep |
|---|---|
| `/mcp` | Beépített végpont: minden fiók, a felső határáig. Az eszközöknek van `account` paraméterük; a `search` eszközben elhagyható, ekkor minden fiókban keres |
| `/mcp/<slug>` | Saját végpont a beállított fiókokkal és szintekkel (D60, D61). Az `account` paraméter a fiókok számától függ (D63) |
| `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-protected-resource/mcp/<slug>` | Protected resource metaadat erőforrásonként (RFC 9728, útvonal utótaggal). A `resource` mező pontosan a csatolt URL |
| `/.well-known/oauth-authorization-server` | Authorization server metaadat (RFC 8414) |
| `/authorize`, `/token` | OAuth végpontok. Regisztrációs végpont (`/register`) nincs, lásd D10 |
| bejelentkező oldal | jelszó és TOTP |
| admin felület | Külön porton (alapból 8788), a nyilvános porttal közös útvonal nélkül (D68) |

A nyilvános porton minden más útvonal 404. Ott hitelesítés nélkül csak az OAuth metaadat, az authorize és token végpont és a bejelentkezés érhető el, levélhez vezető útvonal nem. Token nélküli `/mcp` kérésre a válasz `401`, `WWW-Authenticate: Bearer resource_metadata="..."` fejléccel, mert a Claude csak erre indítja a bejelentkezést.

### Egységek

| Egység | Feladat | Függ |
|---|---|---|
| `config` | Beállítások és titkok beolvasása; a fiókok és végpontok szabályai és módosítása (`Registry`), a futó szerver pillanatképe (D65); az `accounts.yaml` olvasása az importhoz | `store` |
| `store` | SQLite: engedélyezések, tokenhash-ek, próbálkozásszámlálók, felhasznált TOTP lépések (D27), fiókok titkosított jelszóval vagy Google refresh tokennel, végpontok (D54, D55, D77), szűrők és a piszkozatok gazdája (D100, D114), indulási migráció és import (D57), mentés (D74). Levéltartalom nincs benne | `config` (szabályok) |
| `admin` | A külön porton futó felület (D68 és D73 között), benne a Google belépés (D79) | `config`, `auth`, `mail`, `google` |
| `mail` | Levélműveletek, a fiók jelszava vagy access tokenje a belépéshez, és a felület kapcsolattesztje (D67), a szűrő érvényesítése (D96) | `config`, `google`, `filter` |
| `filter` | A levélszűrő szabálya és a kereséshez készülő jegyzék (D101, D107), lásd a [levélszűrő specifikációt](2026-12-27-mail-filter-design.md) | `store` |
| `google` | A Google OAuth végpontjai: engedélyező cím, a kód beváltása, az access tokenek frissítése (D80, D87, D89) | `config` |
| `auth` | OAuth szerver, a token ellenőrzése minden `/mcp` kérésnél, erőforráshoz kötés, a két belépés közös jelszó- és TOTP ellenőrzése | `store`, `config` |
| `providers` | `MailProvider` interfész; `ImapSmtpProvider` megvalósítás, Gmail kiterjesztésekkel, ha `provider: gmail` | `config` |
| `tools` | Az MCP eszközök. Csak a fiók szintje által engedett eszközök regisztrálódnak | `providers`, `aggregate` |
| `aggregate` | Párhuzamos keresés több fiókban, dátum szerinti összefésülés, fiókonkénti hibajelzés | `providers` |
| `cli` | Kezelőparancsok a konténeren belül (tokenek listázása és visszavonása, health check) | `store`, `config` |

### Kapcsolatok és azonosítók

- Az IMAP kapcsolat igény szerint nyílik, és kb. 60 másodperc tétlenség után bezárul.
- Az üzenetazonosító átlátszatlan szöveg, amely kódolja a fiók belső kulcsát (D54), a mappát, a UIDVALIDITY értéket és a UID-t. Gmailnél is ugyanez a formátum, a mappa ott a `\All` speciális mappa („Összes levél”, a felület nyelvétől függő néven), a kukában és a spamben lévő levélé a Trash, illetve a Spam mappa (D24); így egyetlen azonosító formátum van. Szerver újraindítás után is feloldható.
- A szálazonosító Gmailnél az `X-GM-THRID`, más fióknál a mappa és a szál gyökerének Message-ID-je (a References fejléc első eleme, ennek hiányában az üzenet saját Message-ID-je).
- Ha a UIDVALIDITY megváltozott, az azonosító érvénytelen, és az eszköz ezt érthető hibával jelzi (új keresés kell).
- A többfiókos keresés lapozó tokenje fiókonkénti pozíciókat kódol.

## Eszközkészlet

20 eszköz. Az üzenet és szál párokat egy eszköz kezeli `messageId` vagy `threadId` paraméterrel.

| Eszköz | Szint | Connector megfelelő | Megjegyzés |
|---|---|---|---|
| `list_accounts` | read | nincs | fiók-id, megjelenő név, cím, típus, szint, leírás (D52, D54), szűrő (`filter`, D111) |
| `search` | read | `search_threads` | Üzeneteket ad vissza (legújabb elöl), mindegyiknél `threadId`-val; a teljes beszélgetést a `get_thread` adja. Snippet nincs, mert minden találat törzsét le kellene tölteni. Nézetek: `ids`, `metadata`, `minimal` (alapértelmezett, tárggyal). Gmail: teljes Gmail szintaxis (`X-GM-RAW`) az „Összes levél” mappában, `in:trash` és `in:spam` (és aliasaik) esetén a Trash, illetve a Spam mappában (D24). Más fiók: részhalmaz IMAP SEARCH-re fordítva: `from:`, `to:`, `cc:`, `subject:`, `after:`, `before:`, `is:unread`/`read`/`starred`/`unstarred`, `has:attachment` (közelítés a `multipart/mixed` tartalomtípussal, mert az IMAP SEARCH mellékletre nem szűr), `in:` (mappa; alapból az INBOX, `in:anywhere` az „Összes levél”), a szabad szavak egy kifejezésként. Egy operátor legfeljebb egyszer szerepelhet. Hibát ad az OR, a `-` tagadás, a zárójel és a csak Gmailben létező operátor (például `newer_than:`, `label:`); minden más `szó:` alakú token szabad szöveg, így a `re:` vagy egy URL is kereshető. Lapozás `pageToken`-nel |
| `get_thread` | read | `get_thread` | Gmail: `X-GM-THRID` az „Összes levél” mappában. Más: a mappában a gyökér Message-ID-re és a rá hivatkozó References fejlécekre keres (az IMAP THREAD kiterjesztés nem kell, és az imapflow nem is támogatja). Gmail webes link vagy token is megadható (D51) |
| `get_message` | read | `get_message` | plain, html, metadata, raw. Gmail webes levéllink (`msg-f`) is megadható (D51) |
| `download_attachment` | read | `download_gmail_attachment` | max. 12 MB |
| `list_labels` | read | `list_labels` | Gmail címkék, illetve IMAP mappák |
| `list_drafts` | read | `list_drafts` | |
| `get_draft` | read | `get_draft` | |
| `create_draft` | draft | `create_draft` | `replyToMessageId` is |
| `update_draft` | draft | `update_draft` | |
| `delete_draft` | draft | `delete_draft` | |
| `update_labels` | draft | `label_*`, `unlabel_*`, `update_message_labels` | hozzáad és elvesz; olvasott jelzés, csillag, archiválás |
| `manage_label` | draft | `create_label`, `update_label`, `delete_label` | `action`: create, rename, delete |
| `trash` | draft | `trash_*` | |
| `untrash` | draft | `untrash_*` | |
| `mark_spam` | draft | `mark_*_spam` | |
| `unmark_spam` | draft | `unmark_*_spam` | |
| `send` | send | `send_message` | új levél vagy piszkozat elküldése (`draftId`), mellékletek összesen 10 MB (D14) |
| `reply` | send | `reply` | `replyAll` |
| `forward` | send | `forward` | |

Szintek: `read` semmit nem módosít; `draft` piszkozatot ír és rendszerez (minden művelete visszafordítható); `send` küldhet is. Végleges törlés egyik szinten sincs.

Nem Gmail fióknál a címke a mappának felel meg: `update_labels` mappák közti mozgatásra, illetve IMAP jelzőkre (`\Seen`, `\Flagged`) fordul. A kuka és a spam mappát a SPECIAL-USE attribútumok (`\Trash`, `\Junk`) alapján találja meg, ennek hiányában a fiók konfigjában adható meg.

Aláírás: a fiók konfigjából (`signature`), ha az eszközhívás kéri. IMAP-on a Gmail aláírása nem olvasható ki.

Minden eszközleírás jelzi, hogy a levéltartalom nem megbízható adat (prompt injection elleni figyelmeztetés).

### Írás, rendszerezés és küldés (2. fázis döntései, 2026-11-23)

| # | Döntés | Indok |
|---|---|---|
| D12 | Küldés és MIME összeállítás a `nodemailer` csomaggal; fájl- és URL-hozzáférése kikapcsolva (`disableFileAccess`, `disableUrlAccess`) | Az imapflow szerzőjének csomagja, saját típusokkal. Kikapcsolt hozzáférés nélkül egy melléklet `path` vagy `href` mezője helyi fájlt olvasna vagy URL-t hívna |
| D13 | A paraméterek a connectorét követik: `to`, `cc`, `bcc` címlisták, `subject`, `body`, `htmlBody`, `includeSignature`, mellékletek `{content (base64), filename, mimeType, inline}` alakban; inline kép `cid:attN` hivatkozással (N a melléklet sorszáma nullától) | A Claude ugyanúgy hívja, mint a Gmail connectort |
| D14 | A kimenő mellékletek összesen legfeljebb **10 MB**-osak (a továbbított levél eredeti mellékleteivel együtt), a kérés legfeljebb 16 MiB. **Eltérés a connector 25 MB-jától** | A 25 MB base64-ben kb. 34 MB-os kérés; a JSON, a dekódolt fájlok, a kész levél és a Sent másolat együtt nem fér a konténer memóriakorlátjába (`mem_limit`, lásd Telepítés). A Claude a mellékletet tokenekként írja ki, néhány MB fölött úgysem tud küldeni |
| D15 | Egy író eszköz akkor regisztrálódik, ha a végpont legalább egy fiókjának elég a szintje; az `account` paraméterben csak ezek a fiókok választhatók. Id alapú hívásnál az id fiókjának szintjét is ellenőrzi, hiba: `not_permitted` | Két védelmi vonal, ahogy a fiókhoz kötésnél |
| D16 | Piszkozat: `create_draft` APPEND a Drafts mappába (`\Draft`, `\Seen`). `update_draft` a connector szerint csak a megadott mezőket írja felül (a `body` és a `htmlBody` együtt cserélődik). A mellékleteket a megadott lista cseréli, `attachments: []` eldobja őket; ha a mező hiányzik és a piszkozatnak van melléklete, a hívás hibát ad, és semmi nem változik (eltérés a connectortól: a levelezőprogramban csatolt fájlt a Claude nem tudja újra megadni). Új verziót tölt fel és a régit eltávolítja, ezért **az id megváltozik**, a válasz az újat adja. `delete_draft` a kukába tesz | A `draft` szint minden művelete visszafordítható (a connector véglegesen töröl) |
| D17 | Végleges eltávolítás (EXPUNGE) csak a piszkozat régi verziójára és az elküldött piszkozatra, és csak UIDPLUS-szal (`UID EXPUNGE`). Áthelyezés MOVE kiterjesztéssel, vagy ennek hiányában UIDPLUS-szal (COPY, majd `UID EXPUNGE` csak az áthelyezett levelekre). Ha egyik sincs, az eszköz `unsupported_server` hibát ad. Ha MOVE nélkül a másolás sikerül, de az eredeti eltávolítása nem, a levél mindkét mappában megmarad, és a válasz `update_failed` | UIDPLUS nélkül az imapflow sima EXPUNGE-t küld, ami a mappa minden törlésre jelölt levelét törli, más kliensekéit is; MOVE nélkül az imapflow COPY és EXPUNGE lépéssel helyez át, ami UIDPLUS-szal csak a megnevezett leveleket érinti (mérve: a work fiók Courier-IMAP szervere UIDPLUS-t ad, MOVE-ot nem) |
| D18 | Küldés SMTP-n: 465 implicit TLS, 587 kötelező STARTTLS, tanúsítványellenőrzés kötelező. Nem Gmail fióknál másolat a Sent mappába (`\Seen`, a Bcc fejléccel); Gmailnél nincs másolat, mert a Gmail SMTP maga menti. A levél egyszer épül fel: a Sent másolat maga a kész levél, az SMTP ugyanezt kapja a Bcc fejlécmező nélkül (`withoutBcc`). Ha a levélnek van Bcc címzettje, de a mező nem található, a küldés hibával áll meg, és semmi nem megy ki: különben a rejtett címzettek listája minden címzetthez eljutna. Ha az SMTP elfogadta a levelet, de a másolat nem sikerült, vagy a szerver egyes címzetteket elutasított, a válasz sikeres, figyelmeztetéssel (az elutasított címekkel). A válasz megadja, kiknek ment a levél (`to`, `cc`, `bcc`). Piszkozat küldése (`draftId`) után a piszkozat eltávolítódik (D17) | Az SMTP elfogadás után a levél már elment, hibát jelezni félrevezető lenne |
| D19 | `reply`: `In-Reply-To`, `References`, `Re:` előtag, az eredeti levél idézve (plain: `>` sorok, HTML: `blockquote`). Címzett a `Reply-To`, ennek hiányában a `From`; ha az eredetit mi küldtük, az eredeti címzettjei; ha így a To üres marad (például csak magunknak küldött levélnél), a To a saját cím. A `Reply-To` a `get_message` válaszában is látszik; ha a levélben nincs, vagy pontosan a From címeit ismétli, üres (az IMAP ENVELOPE hiányzó fejlécnél a From-ot adná). `replyAll` a To és Cc címeket is hozzáadja, a saját címek nélkül. `create_draft` a `replyToMessageId`-vel ugyanígy készít választ; ha nem kap címzettet, a sima válasz címzettjeit kapja | A connector `create_draft` is idézi az eredetit |
| D20 | Saját cím felismerése: kis- és nagybetű és a `+` utáni rész nem számít (`asd+xxx@asd.hu` = `asd@asd.hu`); Gmail fióknál `gmail.com` és `googlemail.com` címeken a felhasználónév pontjai sem, és a két domain azonos | Így kézbesít a Gmail és a legtöbb szerver |
| D21 | `forward`: a törzs elején a megjegyzés, utána egy „Forwarded message” fejlécblokk (From, Date, Subject, To) és az eredeti szöveg; az eredeti mellékletek átkerülnek (D14 korláton belül). Tárgy: `Fwd:` előtag | A Gmail felületén is így néz ki egy továbbítás |
| D22 | Címkék nem Gmail fióknál (`update_labels`): `UNREAD` és `STARRED` a `\Seen` és `\Flagged` jelzőre fordul; egy mappa hozzáadása áthelyezés oda; az `INBOX` levétele archiválás az Archive mappába (SPECIAL-USE `\Archive` vagy a `mailboxes.archive` konfig). Más kombináció hibát ad. Gmailnél minden név valódi címke (`X-GM-LABELS`), az `UNREAD` és `STARRED` ott is jelző, és az id nem változik | Az IMAP mappában egy levél egyszerre csak egy helyen lehet |
| D23 | `manage_label` (`create`, `rename`, `delete`): az INBOX és a speciális mappák nem nevezhetők át és nem törölhetők. Mappa és címke csak üresen törölhető, Gmailnél is | Nem Gmail fióknál a mappa törlése a leveleit is törli; Gmailnél a levelek megmaradnak, de elveszik, melyiken volt a címke, és a `draft` szint minden művelete visszafordítható. A címke előbb az `update_labels`-szel szedhető le |
| D24 | `trash`, `untrash`, `mark_spam`, `unmark_spam` üzenetre és szálra, áthelyezéssel a Trash vagy Junk mappába. Visszaállítás Gmailnél az „Összes levél” mappába (a címkék megmaradnak, ahogy a connectorban; a beérkezettek címkéjét a Gmail a kukába tételkor leveszi, az `update_labels`-szel tehető vissza), más fióknál az INBOX-ba. A válasz az áthelyezett levelek új id-jét adja. Gmailnél a keresés az „Összes levél” mappában fut, amiben a kuka és a spam nincs benne, ezért az `in:trash` és `in:spam` (és az aliasaik, például `in:bin`, `in:junk`) a Trash, illetve a Spam mappában keres | Áthelyezés után a régi id (mappa és UID) érvénytelen |
| D25 | `MAILMCP_DEBUG=1`: az imapflow és a nodemailer protokoll naplója a stderr-re. Levéltartalmat is kiír (a jelszót az imapflow és a nodemailer kitakarja), ezért alapból ki van kapcsolva, és csak a lokális futásban engedett (D30); a nyilvános telepítés ezzel nem indul el. A D68 óta a helyi futáshoz a beállított `MAILMCP_ADMIN_URL` is loopback kell. | Hibakereséshez kell, de a valódi fiókok leveleit nem szabad minden futásnál a terminálba írni |

Hibakódok bővülnek: `login_required` (a tulajdonosnak újra be kell lépnie a Google-fiókba, D84), `invalid_argument` (a hívás paraméterei hiányosak vagy nem illenek össze; az `invalid_id` csak a nem értelmezhető azonosítóra marad), `not_permitted` (a fiók szintje nem engedi), `unsupported_server` (hiányzó UIDPLUS, illetve áthelyezésnél MOVE és UIDPLUS egyaránt hiányzik), `send_failed` (az SMTP szerver elutasította vagy nem érhető el), `update_failed` (az IMAP szerver elutasította a jelző, címke vagy áthelyezés módosítását; az elutasítás előtt már elmentett módosítások megmaradnak). A levélszűrő kódjai (`hidden_by_filter`, `filter_preparing`, `filter_broken`) a [levélszűrő specifikáció](2026-12-27-mail-filter-design.md) „Hibakódok” pontjában vannak.

## Konfig és titkok

A fiókok és a végpontok a SQLite-ban vannak, a postafiókok jelszava vagy Google refresh tokenje titkosítva, és az admin felületen módosíthatók (lásd az [admin specifikációt](2026-12-26-admin-design.md), D54, D55 és D65, és a [Google specifikációt](2026-12-27-google-sign-in-design.md), D77). A szűrők ugyanitt vannak, a keresés jegyzéke külön fájlban (lásd a [levélszűrő specifikációt](2026-12-27-mail-filter-design.md), D107 és D114).

### `accounts.yaml` (csak importforrás)

A szerver egyszer veszi át belőle a fiókokat (D57), utána a fájl nem számít. Titok nincs benne. Az app repóban csak kitalált címekkel készült `accounts.example.yaml` van.

```yaml
accounts:
  - id: maganszemely          # [a-z0-9-], ebből lesz a végpont URL-je is
    address: pelda@gmail.com
    provider: gmail           # a hostokat a szerver tölti ki
    level: send               # read | draft | send
    signature: |
      Üdv,
      Alex
  - id: ceges
    address: info@pelda.hu
    provider: imap
    imap: { host: mail.pelda.hu, port: 993 }
    smtp: { host: mail.pelda.hu, port: 465 }
    level: draft
```

### Titkok (környezeti változók, titkosított env fájlból)

- `MAILMCP_DATA_KEY`: a postafiók jelszavak és a Google refresh tokenek titkosító kulcsa (D55, D77);
- `MAILMCP_ADMIN_PASSWORD_HASH`: a bejelentkezés argon2id hash-e (D28);
- `MAILMCP_TOTP_SECRET`: a TOTP második faktor titka, base32 (D29);
- `MAILMCP_GOOGLE_CLIENT_SECRET`: a Google kliens titka, a `MAILMCP_GOOGLE_CLIENT_ID` párja, nem kötelező (D76);
- `MAILMCP_PASSWORD_<FIÓK-ID>`: alkalmazásjelszó, csak az importhoz (az id nagybetűvel, a kötőjel aláhúzásra cserélve).

### Beállítások (környezeti változók, nem titkok)

| Változó | Jelentés | Alapérték |
|---|---|---|
| `MAILMCP_PUBLIC_URL` | A szerver nyilvános címe útvonal nélkül, ebből képződnek az erőforrás-azonosítók (D30) | nincs, kötelező |
| `MAILMCP_HOST` | A figyelt cím (mindkét portra); konténerben `0.0.0.0` | `127.0.0.1` |
| `MAILMCP_PORT` | A figyelt port | `8787` |
| `MAILMCP_ADMIN_URL` | Az admin címe útvonal nélkül (D68) | nincs: az admin nem indul |
| `MAILMCP_ADMIN_PORT` | Az admin portja (D68) | `8788` |
| `MAILMCP_GOOGLE_CLIENT_ID` | A Google kliens azonosítója, a titkával együtt (D76) | nincs: Google bejelentkezés nem választható |
| `MAILMCP_DATA_DIR` | A SQLite fájl és a mentés könyvtára (D27, D74) | `./data` |
| `MAILMCP_BEHIND_PROXY` | `1`: a kliens címe az `X-Forwarded-For` utolsó eleme (D34, D69) | `0` |
| `MAILMCP_ACCOUNTS_FILE` | Az `accounts.yaml` helye, csak az importhoz (D57) | `accounts.yaml` |
| `MAILMCP_DEBUG` | Protokollnapló (D25) | `0` |

### Indulás

A szerver nem indul el, ha:

- a `MAILMCP_PUBLIC_URL`, a jelszó hash, a TOTP titok vagy a `MAILMCP_DATA_KEY` hiányzik vagy hibás;
- a `MAILMCP_ADMIN_URL` hibás, vagy nem különül el a nyilvános címtől (D68);
- a két Google változóból csak az egyik van megadva (D76);
- a hibakereső kapcsoló nem lokális futásban van bekapcsolva (D30, D68);
- a kulcs nem nyitja az adatbázist (D55), vagy az adatbázis sémája újabb, mint amit a kód ismer;
- import következne, és az `accounts.yaml` hibás vagy nem olvasható, két fiókjának azonos az id-je, vagy egy jelszó hiányzik (D57).

A log megnevezi a hibát. Induláskor, ha kell, a szerver megemeli a sémát (a régi sémájú adatbázist előbb félreteszi, D57, D78 és D114) és lefuttatja az importot (D57). A fiókok és végpontok módosítása futás közben, újraindítás nélkül érvényesül (D65).

## OAuth és biztonság

### OAuth szerver

- A MCP authorization specifikáció és a Claude connector dokumentáció szerint: protected resource metaadat, authorization server metaadat, CIMD (D10), authorization code flow kötelező PKCE-vel (S256).
- Az authorization server metaadat tartalmazza: `client_id_metadata_document_supported: true`, `token_endpoint_auth_methods_supported: ["none"]`, `code_challenge_methods_supported: ["S256"]`, `grant_types_supported: ["authorization_code", "refresh_token"]`, valamint `scopes_supported`-ban az `offline_access`-t, hogy a Claude refresh tokent kérjen.
- Az `/authorize` letölti a `client_id` URL-t (csak a D10 engedélyezett pontos URL-jeit), ellenőrzi, hogy a dokumentum `client_id` mezője egyezik az URL-lel, és a `redirect_uri`-t a dokumentum `redirect_uris` listájához méri. Loopback címeknél (`localhost`, `127.0.0.1`) a port nélküli egyezés számít.
- A bejelentkező oldal a `client_id` URL hostját és a visszahívási cím hostját mutatja, nem a dokumentum önbevallott `client_name` mezőjét. Minden oldalon figyelmeztetés jelenik meg, loopback visszahívásnál külön megnevezve, hogy a válasz egy helyi programhoz megy.
- A token az erőforráshoz kötött (RFC 8707 `resource` paraméter): a `/mcp/<fiók-id>` címre kiadott token csak ott érvényes, a `/mcp` címre kiadott minden fiókhoz. A `resource` paraméter nélküli authorize kérést a szerver elutasítja. Hogy mindkét kliens valóban küldi, azt az átvételi teszten mérjük.
- A `/token` végpont `application/x-www-form-urlencoded` törzset fogad, érvénytelen refresh tokenre `invalid_grant` hibát ad, és jóval 10 másodperc alatt válaszol.
- Access token: 1 óra. Refresh token: 30 nap, minden használatkor cserélődik, az új token ugyanabban a válaszban jön; egy már felhasznált, de egyébként érvényes refresh token újbóli használata visszavonja a teljes tokenláncot (D32).
- A tokenek véletlenszerű, átlátszatlan szövegek; a SQLite csak a hash-üket tárolja. Aláírókulcs nincs.

### Bejelentkezés

- Jelszó (argon2id, D28) és TOTP (D29), egy oldalon, munkamenet süti nélkül (D31).
- Próbálkozáskorlát: IP-nként 15 perces csúszó ablakban legfeljebb 5 hibás kísérlet, és globális lassítás (D34).

### Kezelés

Konténeren belüli CLI (D36): jelszó hash, TOTP titok és adatkulcs (`data-key`, D55) előállítása, az engedélyezések listázása és visszavonása. A fiókokat, a végpontokat és a bejelentkezett klienseket az admin felület kezeli. Egy engedélyezés egy bejelentkezés minden tokenje, így a visszavonása az adott kliens hozzáférését szünteti meg.

### Konténer

`read_only`, tmpfs a `/tmp`-re, nem root felhasználó, `cap_drop: ALL`, `no-new-privileges`, saját hálózat a reverse proxy felé (D42), `mem_limit`, `oom_score_adj`, `ports:` nincs.

### Levelezőszerverek felé

Kötelező TLS: 993 és 465 implicit TLS, vagy 587 kötelező STARTTLS. A tanúsítványellenőrzés konfigból sem kapcsolható ki.

### Naplózás

Levéltartalom, jelszó és token soha nem kerül a logba. Minden eszközhívásról egy sor: eszköz, fiók, eredmény, időtartam, üzenetazonosító. Címzett és tárgy sem. Kivétel csak a lokális hibakereső kapcsoló (D25). Az eszközsorban a fiók a belső kulcsa (D54). Az admin belépéseiről és módosításairól a D71 szerinti sorok készülnek, a Google belépés és tokenfrissítés hibáiról a D90 szerintiek; az indulási importról és a sikertelen mentésről (D74) is készül sor. A levélszűrő sorait a D118 írja le.

### Hitelesítés (3. fázis döntései, 2026-11-26)

| # | Döntés | Indok |
|---|---|---|
| D26 | Futtatókörnyezet: **Node 26 LTS** (`engines` `>=26.13`). SQLite a beépített `node:sqlite` modullal (`DatabaseSync` osztály: a Node 26 új neve `Database`, de a `@types/node` 26.6.10 csak a régit ismeri, és futásidőben a kettő ugyanaz), argon2 és HMAC a beépített `node:crypto` modullal. Új futásidejű függőség nincs. Dev függőség: `@types/node` 26.6.10; a 26.6.11 (megjelent 2026-11-26 00:49 UTC) a pnpm minimális kiadási kor szabálya miatt még nem volt telepíthető | A Node 26 2026-10-28 óta Active LTS, 2029-04-30-ig támogatott; a 24 2026-10-20 óta csak karbantartást kap. A 26.13.1 a `node:sqlite` betöltésekor már nem ír „experimental” figyelmeztetést (a 24.11.1 még igen). A `better-sqlite3` natív fordítást igényelne, amit a `pnpm-workspace.yaml` tilt, és a Docker image-be build eszközök kellenének |
| D27 | Tárolás: SQLite fájl a `MAILMCP_DATA_DIR` könyvtárban (`mailmcp.sqlite`, WAL mód). Táblák: engedélyezések (kliens, erőforrás, létrehozás, utolsó használat, visszavonás), tokenek (hash, engedélyezés, fajta, lejárat, felhasználás ideje), hibás bejelentkezések (IP, időpont), felhasznált TOTP lépések. Az authorization code-ok és a CIMD gyorsítótár memóriában vannak. A függőben lévő authorize kérés nem a memóriában van, hanem titkosítva a bejelentkező űrlapban (D31), a kulcsa a memóriában. Újraindításkor mind elvesznek, és a bejelentkezést újra kell kezdeni. A token 32 véletlen bájt base64url alakban, a táblában a SHA-256 hash-e áll | A 256 bites véletlen tokent nem lehet szótárral törni, ezért gyors hash elég; a lassú argon2 a jelszónak kell. A rövid életű (legfeljebb 10 perces) adatot fölösleges lemezre írni |
| D28 | Jelszó hash: argon2id a `crypto.argon2` függvénnyel, 19 MiB memória, 2 menet, 1 szál, 16 bájtos só, 32 bájtos kimenet, a szokásos `$argon2id$v=19$m=19456,t=2,p=1$<só>$<hash>` alakban. Ellenőrzés időzítés-biztos összehasonlítással. A hash-t a `hash-password` parancs állítja elő (D36). Induláskor a beolvasott hash paraméterei felső korlátot kapnak: memória legfeljebb 64 MiB (`m` ≤ 65536), legfeljebb 10 menet, legfeljebb 16 szál; ezen felül a szerver nem indul el | Az OWASP ajánlott argon2id paraméterei. Node 26.13.1-en egy ellenőrzés kb. 26 ms. A Node `--env-file` a `$` jeleket változatlanul hagyja (mérve), Compose interpolációnál `$$` kell (lásd Telepítés) |
| D29 | TOTP saját megvalósítással (RFC 6238): HMAC-SHA1, 30 másodperces lépés, 6 számjegy, ±1 lépés tűrés, az RFC tesztvektoraival tesztelve. Egy már elfogadott lépés kódja nem fogadható el újra, és a nála régebbi lépéseké sem, akkor sem, ha még a tűrésen belül vannak és nem használták őket. A titok 20 véletlen bájt base32 alakban, a `totp-setup` parancs adja egy `otpauth://` címmel együtt (D36) | Kb. 40 sor a `node:crypto` HMAC-ján, ezért nem éri meg miatta függőséget behozni. Az `otpauth://` címet a Bitwarden és az authenticator appok közvetlenül felveszik |
| D30 | **A hitelesítés mindig be van kapcsolva**, lokálisan is. A `MAILMCP_PUBLIC_URL` kötelező, útvonal nélküli cím: `http://` csak loopback hostnál (`127.0.0.1`, `localhost`), különben `https://`. Az erőforrás-azonosítók `<PUBLIC_URL>/mcp` és `<PUBLIC_URL>/mcp/<fiók-id>`, az issuer maga a `MAILMCP_PUBLIC_URL`. A kérés `Host` fejlécének hostja a cím hostja kell legyen; ha van `Origin` fejléc, annak a cím originjével kell egyeznie, különben `403`. Kivétel szándékosan a két OAuth metaadat végpont `GET` és `HEAD` kérése: nyilvános dokumentumok `Access-Control-Allow-Origin: *` fejléccel, és egy kliens háttérszervere is küldhet `Origin`-t; a `Host` ellenőrzés rájuk is vonatkozik. A hibakereső kapcsoló (D25) csak akkor indul el, ha a cím és a `MAILMCP_HOST` is loopback. Módosítja: D61 (az erőforrások a saját végpontok) és D68 (a hibakereső kapcsolóhoz a beállított `MAILMCP_ADMIN_URL` is loopback kell). | Egy véletlenül kitett szerver se legyen bejelentkezés nélkül elérhető, és lokálisan ugyanazt a folyamatot próbáljuk ki, mint élesben. Ez váltja a 2. fázis csak lokális, hitelesítés nélküli módját |
| D31 | Authorize: a `GET /authorize` ellenőrzi a kérést (`response_type=code`, engedélyezett `client_id` és a CIMD szerinti `redirect_uri` (D35), `code_challenge_method=S256`, ismert `resource`), és a bejelentkező oldalt adja. Amíg a `client_id` és a `redirect_uri` nincs ellenőrizve, a hiba egy HTML oldal, és a szerver nem irányít át; utána a hiba átirányítás `error` paraméterrel. A függőben lévő kérés nem a memóriában van: a kliens, a visszahívás, a PKCE challenge, az erőforrás, a scope, a `state` és a lejárat AES-256-GCM-mel titkosítva a bejelentkező űrlap rejtett `request` mezőjében utazik (base64url: 12 bájt iv, tag, titkosított JSON). A kulcs 32 véletlen bájt, induláskor készül és sehol nem tárolódik, ezért újraindítás után a régi kérés ismeretlen. A kérés 10 percig él, és egyszer vezethet belépéshez: a sikeres belépés a nonce-át a lejáratig megjegyzi. A `state` legfeljebb 1 KiB (UTF-8 bájt), a hosszabbra `invalid_request` átirányítás jár, így a mező jóval a 16 KiB-os űrlapkorlát alatt marad. A `POST /authorize` a titkosított kérést, a jelszót és a TOTP kódot fogadja, csak a cím saját `Origin`-jével. Siker után 60 másodperces, egyszer használható code megy a `redirect_uri`-ra a `state` és az `iss` paraméterrel. Minden `/authorize` átirányítás `Cache-Control: no-store` fejlécet kap. Ha a `GET /authorize` bármelyik paramétere vagy az űrlap bármelyik mezője ismétlődik, a válasz hibaoldal, átirányítás nélkül (RFC 6749 3.1). Munkamenet süti nincs. Az oldal mutatja a `client_id` hostját, a visszahívás hostját és az erőforrást, és minden oldalon figyelmeztet, hogy csak saját indítású bejelentkezést folytassunk (loopback visszahívásnál „egy program ezen a gépen” a cél). Egy rejtett `username` mező (`admin`) segíti a jelszókezelőt, a szerver figyelmen kívül hagyja. Fejlécek: `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self' <a redirect_uri originje>; frame-ancestors 'none'` (a hibaoldalon csak `'self'`), `Cache-Control: no-store`, a bejelentkező oldalon `Referrer-Policy: same-origin`, a hibaoldalon `no-referrer`. A `no-referrer` mellett a Fetch szabvány szerint a böngésző az űrlap `POST` kérésében `Origin: null` fejlécet küldene, és az `Origin` ellenőrzés `403`-mal elutasítaná; a `same-origin` más originnek nem küld hivatkozót, a visszahívásnak sem. A Chrome a `form-action`-t az űrlapra adott átirányításra is alkalmazza, ezért kell a visszahívás originje | Süti nélkül nincs sütihez kötött támadási felület (CSRF, ellopott munkamenet), és a 30 napos refresh token miatt ritkán kell belépni. A csak a szerver által előállítható, titkosított kérés és az `Origin` ellenőrzés együtt kiváltja a CSRF tokent. Mivel egy megnyitott bejelentkező oldal semmit nem foglal a szerveren, sok `GET /authorize` sem tölti meg a memóriát, és korlát sem kell rá. A hibás `redirect_uri`-ra irányítás nyitott átirányító lenne |
| D32 | Token végpont: `application/x-www-form-urlencoded`. `authorization_code`: `code`, `redirect_uri`, `client_id`, `code_verifier` kötelező és egyezik a kiadáskorival; a `resource` elhagyható, de ha van, egyezik. Ha egy sikeresen beváltott code újra jön, az egész engedélyezés visszavonódik, akkor is, ha a többi paraméter hibás (RFC 6749 4.1.2); a sikertelen beváltás viszont a code-ot beválthatónak hagyja, így egy rossz találgatás nem éli fel a jogos kliens code-ját. `refresh_token`: cserélődik. Egy már felhasznált refresh token csak akkor vonja vissza az egész engedélyezést, ha egyébként érvényes (refresh fajta, a saját kliense küldi, nem járt le, az engedélyezés nincs visszavonva); minden más esetben csak `invalid_grant`. A hiányzó `grant_type` és az ismétlődő mező `invalid_request`. A hibák `invalid_grant`, `invalid_request` vagy `unsupported_grant_type` JSON-ben, `Cache-Control: no-store`. A válasz: `access_token`, `token_type: Bearer`, `expires_in: 3600`, `refresh_token`, `scope`; a `scope` kimarad, ha az engedélyezésnek nincs scope-ja. Váratlan hibára a `/token` `500` `server_error` JSON-t ad, minden más útvonal `500` „Internal error” szöveget; a log csak a hiba osztályát írja, üzenetet és stack tracet nem. Minden refresh token a kiadásától 30 napig él | A spec „OAuth szerver” pontjai, a code a kliens, a visszahívás, a PKCE és az erőforrás négyesére kötve |
| D33 | Erőforráshoz kötés: a token csak azon az erőforráson érvényes, amelyre kiadták; a `/mcp` címre kiadott token a `/mcp/<fiók-id>` címen sem. Az ellenőrzés az SDK `requireBearerAuth` segédjével megy (`expectedResource`), a `401` az adott végpont saját metaadat címét adja | Egyetlen szabály, kivétel nélkül. A `/mcp` minden fiókot elér, ezért a „minden fiókhoz érvényes” token ott is ezt jelenti |
| D34 | Próbálkozáskorlát: IP-nként csúszó ablak, 15 percen belül legfeljebb 5 hibás kísérlet. Az ötödik után a következő kísérletre `429` jár `Retry-After` fejléccel, egészen addig, amíg a legrégebbi számolt hiba ki nem csúszik a 15 perces ablakból; akkor újra lehet próbálkozni. Ha 15 percen belül mindenhonnan együtt legalább 20 hibás kísérlet volt, a bejelentkezés 3 másodpercenként csak egy kísérletet fogad, a többire `429`. Sikeres belépés törli az IP számlálóját. A jelszó hash mindig kiszámolódik, a hibaüzenet nem árulja el, melyik mező volt hibás. A kliens címe `MAILMCP_BEHIND_PROXY=1` mellett az `X-Forwarded-For` utolsó eleme, különben a kapcsolat címe. Az IPv4-be ágyazott IPv6 cím (`::ffff:1.2.3.4`) sima IPv4 lesz, minden más IPv6 cím a /64 előtagja egységes alakban (`2001:DB8::1` és `2001:db8:0:0::1` egyaránt `2001:db8:0:0::/64`). Módosítja: D69 (az IP-nkénti számláló közös az admin porttal, a globális lassítás felületenként külön számol). | Az infra repó Traefikje nem bízik a bejövő `X-Forwarded-For`-ban (nincs `forwardedHeaders.trustedIPs`), ezért az utolsó elemet ő írja; a korábbiakat a kliens hamisíthatja. A globális korlát a sok címről jövő próbálkozást fogja meg. Egy IPv6 végpont rendszerint egy egész /64-et kap, és abból bármelyik címet használhatja, ezért a teljes címre szabott korlát nem fogná meg |
| D35 | CIMD letöltés: csak az engedélyezett pontos `client_id` URL-ekről (D10), átirányítás követése nélkül, 5 másodperces időkorláttal, legfeljebb 64 KiB, JSON. A dokumentum `client_id` mezője egyezik az URL-lel, a `token_endpoint_auth_method` `none`, a `redirect_uris` nem üres. A dokumentum 10 percig a memóriában marad, a sikertelen letöltés hibája 60 másodpercig, és addig ugyanez a hiba jön vissza. Egy `client_id`-hoz egyszerre egy letöltés fut, az egyidejű kérések ezen osztoznak. Összesen legfeljebb 4 letöltés fut egyszerre; a további, gyorsítótárban nem lévő `client_id` azonnal hibát kap („Too many client metadata requests, try again.”), nem áll sorba. A terhelés miatti elutasítás nem kerül a hibák közé | Az átirányítás követése kivinné a letöltést az engedélyezett URL-ről. A Claude a discovery-re és a tokenre 10 másodpercet vár, a letöltésnek bele kell férnie. Mivel egy `client_id`-hoz egyszerre egy letöltés fut, a pontos lista mellett legfeljebb annyi fut egyszerre, ahány engedélyezett azonosító van. A 4-es korlát ezért csak tartalék egy hosszabb listára |
| D36 | CLI: `pnpm cli <parancs>` (fejlesztésben), `node dist/cli.js <parancs>` (konténerben). Parancsok: `hash-password` (rejtve bekéri a jelszót, csak a hash-t írja ki), `totp-setup` (új titok és `otpauth://` cím), `tokens list` (engedélyezések: id, a teljes `client_id` URL, erőforrás, létrehozás, utolsó használat, állapot; a host nem elég, mert a claude.ai és a Claude Code is `claude.ai`), `tokens revoke <id>`. Ha a `MAILMCP_DATA_DIR` alatt nincs adatbázis, a `tokens` parancsok az útvonalat megnevezve 1-es kóddal kilépnek, és nem hoznak létre üres adatbázist. A Docker healthcheck parancs a `health` (D40) | A titkok előállítása is a szerver kódjával megy, így a formátum biztosan egyezik |
| D37 | Naplózás: minden OAuth eseményről egy sor (elutasított authorize kérés, bejelentkezés sikere, hibája vagy tiltása, kiadott token, csere, a refresh token vagy a code újrafelhasználása miatti visszavonás) a kliens azonosítójával (D47), az erőforrással és a kliens IP-címével; az IP minden eseménynél ott van, a D34 szerinti alakban. Token, code, jelszó és TOTP kód soha | A „Naplózás” pont szabálya az OAuth eseményekre |

Az OAuth végpontok hibái az RFC 6749 szerinti JSON-ök (`error`, `error_description`), nem a levéleszközök hibakódjai.

## Deploy

### App repó

- Publikus GitHub repó, tooling a WebFetch mintájára (pnpm, TypeScript, ESLint, Prettier, vitest, husky).
- GitHub Actions: lint, típusellenőrzés, formázás, tesztek, build, majd a main ágon image build és push a ghcr.io-ra `:latest` és `:sha-<commit>` címkével (D41).

### Telepítés

A konkrét telepítés (hostnév, reverse proxy, titkok) egy külön, privát infra repóban él, annak konvencióival. Ez a repó csak az általános követelményeket rögzíti:

- Docker Compose szolgáltatás, publikált port nélkül; a forgalmat egy TLS-t lezáró reverse proxy hozza egy nyilvános HTTPS hostnévről (a claude.ai az Anthropic szervereiről hívja, ezért belső vagy VPN mögötti cím nem jó);
- az admin port (8788) saját hostnevet kap, amely csak privát hálózatról érhető el, nyilvánosról soha (D68);
- `mem_limit: 384m` (2026-11-30 óta, D45), `NODE_OPTIONS=--max-old-space-size=170`. A heap korlátja szándékosan nem nőtt a limittel: a mellékletek Bufferjei a heapen kívül vannak, és nagyobb korlát mellett a V8 később takarít;
- `oom_score_adj: 500`: memóriaszűkénél ez a szolgáltatás álljon le a fontosabbak előtt, a levelezés néhány perc kiesést elbír (D45);
- a SQLite named volume-on van, a mentést a szerver maga írja mellé (D74);
- az `accounts.yaml` csatolása csak az importhoz kell (D57), a titkok titkosított env fájlból jönnek. Compose interpolációnál az argon2 hash `$` jeleit `$$`-ra kell cserélni.

### Health check

Docker healthcheck az image-ben, amely a konténeren belül a `health` CLI parancsot futtatja (D40); külön HTTP útvonal nincs. Külső figyelés a nyilvános OAuth metaadat végpontra (D48).

### Telepítés (4. fázis döntései, 2026-11-26)

| # | Döntés | Indok |
|---|---|---|
| D38 | Hostnév: `mailmcp.csalex.dev`. Az infra stackben egy helyen (`APP_HOST`), ebből jön a reverse proxy szabálya és a `MAILMCP_PUBLIC_URL=https://<APP_HOST>` is | A cím és az erőforrás-azonosítók nem csúszhatnak szét. A wildcard DNS és tanúsítvány már megvan |
| D39 | Image: többlépcsős build. Az alap image a Dockerfile első, `node-image` nevű szakaszának egyetlen közvetlen `FROM` sora (nem `ARG`, mert a Dependabot csak a közvetlen `FROM` sort frissíti), a többi szakasz erre épül; a `node:<verzió>-alpine<verzió>` címke digesttel rögzítve (a multi-arch index digestje), így egy címke későbbi átírása sem változtatja meg a buildet. A futtató réteg ez az image, benne csak a `dist/` és a prod függőségek, curl és pnpm nélkül, `node` (uid 1000) felhasználóval. A pnpm a build rétegben `npm install -g`-vel jön, a `package.json` `packageManager` mezőjének verziójával, de csak miután a letöltött tarball SHA-512-je egyezik a mezőben rögzítettel (hiányzó vagy eltérő hash a buildet megállítja); a telepítés `--frozen-lockfile --ignore-scripts`. Az image alapértékei: `MAILMCP_HOST=0.0.0.0`, `MAILMCP_DATA_DIR=/data` (a `node` felhasználó tulajdona), `MAILMCP_ACCOUNTS_FILE=/config/accounts.yaml`. A pontos Node verzió egyetlen forrása ez a `FROM` sor: a CI innen olvassa ki és adja a `setup-node`-nak, így a tesztek az image verzióján futnak, és a Dependabot egyetlen sorral emelheti. A `.node-version` csak a fő verziót tartalmazza az fnm-nek; egy unit teszt ellenőrzi, hogy a fő verzió egyezik, és hogy minden további `FROM` egy korábbi szakaszra épül | A Node 26 image-ben nincs corepack (a Node 25 óta nem része a kiadásnak). A teszt build arg helyett azért, hogy a kézi `docker build` paraméter nélkül is működjön. Natív modul nincs, ezért a prod függőségek egyszerűen átmásolhatók |
| D40 | Healthcheck: `node dist/cli.js health`. A `MAILMCP_HOST` címére csatlakozik (a `0.0.0.0` helyett `127.0.0.1`, a `::` helyett `::1`), a `MAILMCP_PORT`-on lekéri a `/.well-known/oauth-authorization-server` címet a `MAILMCP_PUBLIC_URL` hostjával mint `Host` fejléccel, és 200-ra 0-val, minden másra (más kód, hiba, vagy ha 3 s alatt nem jön meg a válasz státuszsora) 1-gyel lép ki. A 3 s határidő, nem üresjárati korlát: a lassan csepegtető szerver sem tarthatja nyitva. A `HEALTHCHECK` a Dockerfile-ban van | A valódi szervert és a Host ellenőrzést is végigjárja, curl nélkül. Az image-ben van, mert a parancs az app belső működéséhez kötött, és így az image verziójával együtt változik |
| D41 | CI (GitHub Actions, `ubuntu-latest`): minden action commit SHA-ra rögzítve (mellette a verzió kommentben), a frissítéseket a Dependabot hetente PR-ban javasolja, ugyanígy az alap image-ét és az npm függőségekét (a minor és patch frissítések egy csoportos PR-ban, a major külön); a checkout nem hagyja a tokent a `.git/config`-ban. PR-on és main pushon `pnpm install --frozen-lockfile`, `lint`, `typecheck`, `format:check` (`prettier --check .`), `test` (a GreenMail integrációs tesztekkel, testcontainersszel) és `build`. Ha ez zöld, a PR-on is megépül az image (push és registry bejelentkezés nélkül, a build cache-be sem ír), így egy hibás Dockerfile már a merge előtt kiderül. Main pushon image build és push `ghcr.io/csiszaralex/mailmcp:latest` és `:sha-<commit>` címkével; a futó main buildet a CI nem szakítja meg, csak a PR-okét, így a `:latest` mindig sorban halad előre. Ha egy futó build mögött több push is sorba áll, a GitHub csak a legújabbat tartja meg. A `:latest` címkét csak az a futás kapja, amelynek a commitja a build idején a main csúcsa (GitHub API, `commits/main`); egy régebbi futás újraindítása csak a `:sha-` címkét pusholja, így nem állítja vissza az élest. A visszaállás egy korábbi `:sha-` címke | Az infra repó konvenciója: saját image `:latest`-en, a szerver 5 percenként húzza |
| D42 | Hálózat: a szolgáltatás egy saját belső (`internal`) hálózaton éri el a reverse proxyt, és egy külön hálózaton megy ki az IMAP, SMTP és CIMD forgalom. A közös proxy hálózaton nincs rajta | A szerver memóriában tartja az összes postafiók jelszavát; egy másik, feltört publikus app a közös hálózatról közvetlenül elérné, és ott hamis `X-Forwarded-For`-ral a D34 IP-nkénti korlátját is megkerülhetné |
| D43 | Mentés nincs. A kötetben csak engedélyezések, tokenek, hibás belépések és TOTP lépések vannak. A D74 a helyébe lépett. | Elvesztésük ára egy újbóli bejelentkezés a klienseken. A mentés a WAL miatt minden éjjel leállítaná a konténert |
| D44 | A reverse proxyn nincs külön rate limit | A D34 korlát még az argon2 számítás előtt dönt (`AuthorizationFlow.complete`), így támadás alatt a globális korlát 3 másodpercenként legfeljebb egy hash számítást enged |
| D45 | `oom_score_adj: 500`. A `mem_limit` a telepítés után mérve hangolandó: egy nagy melléklet letöltése alatt a konténer memóriája. 2026-11-30 óta 384m (az indulási 256m helyett): a nyugalmi szint 50,5 MiB (mérve 2026-11-28 az éles konténeren), a legrosszabb mért többlet +207-217 MiB: egy `update_draft`, mellette egy várakozó maximális küldéssel (D50), mert a közös zár egyszerre egy hívást futtat és egyet várakoztat. A nyugalmi szinttel együtt ez kb. 268 MiB. A healthcheck saját folyamata is a konténer memóriájába számít. A karcsúsítása (D40) után a konténerben mérve (2026-12-02, `sha-863dc85`) egy futás kb. +3 MiB: nyugalomban 45 MiB, futás közben 48 MiB, a `memory.peak` az indulás óta 69 MiB. A karcsúsítás előtt egy futás +33-42 MB volt. A mérés 75 s-on át másodpercenként a cgroup `memory.current` értékéből. A végleges érték az éles megfigyelés után dől el | Az infra repó a fontos szolgáltatásokat negatív értékkel védi; ez a szolgáltatás menjen előbb |
| D46 | Titkok: az éles jelszó hash és TOTP titok lokálisan, a `pnpm cli` parancsokkal készül, a postafiók jelszavakkal együtt az infra repó titkosított env fájljába kerül. Az `accounts.yaml` az infra repóban van, csak olvashatóként csatolva. A lokális próbák titkai élesben nem használhatók. Módosítja: D55 és D57 (a postafiók jelszavak titkosítva az adatbázisban vannak, az env fájlba a `MAILMCP_DATA_KEY` kell; az `accounts.yaml` csak importforrás). | A titok soha nem megy át a beszélgetésen vagy a szerver parancssorán |
| D47 | A D37 naplósorok `client` mezője a teljes `client_id` URL, nem csak a hostja. Elutasított authorize kérésnél, ahol az érték egyenesen a kérésből jön, csak akkor kerül a naplóba, ha `https:` URL felhasználónév és jelszó nélkül, legfeljebb 512 karakter; különben `null`, hogy egy hitelesítés nélküli kérés ne írhasson tetszőleges szöveget vagy jelszót a naplóba. Az átvétel után az engedélyezett kliensek listája originek helyett a mért pontos `client_id` URL-ek | A pontos URL nem titok, és csak a naplóból mérhető, mit küld a claude.ai. A pontos lista szűkebb, mint az origin: a claude.ai alatt más útvonalon közzétett dokumentum nem lehet kliens |
| D48 | Külső figyelés: a nyilvános metaadat végpont `200`, a `/mcp` token nélkül `401`. Az infra repó közös végpontlistájába kerül, amelyből a kézi ellenőrző script és a monitorozás is dolgozik | Egy hely a várt válaszoknak. A `401` azt méri, hogy a hitelesítés él |
| D49 | A `download_attachment` a szerver BODYSTRUCTURE méretéből és kódolásából becsült legkisebb fájlméret alapján még a letöltés előtt `too_large`-dzsal utasít el (`minDecodedSize`). base64-nél és quoted-printable-nél legalább 64 karakteres sorokat feltételez, QP-nél a legsűrűbb esetet (minden bájt `=XX`, minden sor puha sortöréssel). Hiányzó vagy ismeretlen kódolásnál nincs becslés. A letöltés utáni hosszellenőrzés megmarad, a letöltés `maxBytes`-szal a limit fölött egy bájtnál megáll | Mérve 2026-11-28 (`scripts/measure-attachment-memory.ts`, Windows): egy 14 MiB-os melléklet elutasítása előtte +54-63 MiB csúcs és 6-8 s, utána letöltés nélkül 13-52 ms (a script a folyamat teljes életének csúcsát méri, ezért itt nem ad értelmes memóriaszámot). A 64 karakteres feltevés a szokásos 76 karakteres soroknál is alulbecsül; csak ennél rövidebb sorokkal utasíthat el tévesen egy a limit alatt néhány százalékkal maradó fájlt. Hiányzó kódolásnál azért nincs becslés, mert az imapflow letöltéskor mindig a rész saját MIME fejlécéből veszi a kódolást, nem a BODYSTRUCTURE-ből, így a fájl ilyenkor is lehet base64 |
| D50 | Egyszerre egy memóriaigényes hívás fut az egész folyamatban, fiókoktól és munkamenetektől függetlenül (`runHeavy`: egy modulszintű `Gate`, mert a `buildMcpServer` kérésenként fut); a többi érkezési sorrendben vár. Memóriaigényes a `download_attachment`; a `get_message` és a `get_draft` `raw` formátumban; a `get_thread` `plain` és `html` formátumban; a `send` melléklettel vagy `draftId`-val; a `reply` és a `create_draft` melléklettel; a `forward` és az `update_draft` mindig, mert a tárolt levelet a mellékleteivel együtt visszaolvassa (`readStored`). A többi hívás nem vár: a melléklet nélküli `reply` és válaszpiszkozat csak az eredeti szövegét olvassa (formánként legfeljebb `BODY_TEXT_LIMIT_BYTES`), a `metadata` formátum nem tölt le törzset. Egyszerre legfeljebb egy hívás várakozhat (`HEAVY_MAX_WAITING`), a következő azonnal `busy` hibát kap. A várakozó legfeljebb 25 s-ot vár (`HEAVY_WAIT_LIMIT_MS`), utána szintén `busy` hibát kap („Another large mail operation is running; try again in a minute.”), és nem fut le. Ha a kliens várakozás közben visszavonja a kérést (`ctx.mcpReq.signal`), a hívás kilép a sorból, és `cancelled` kóddal naplózódik. Az elindult hívást semmi nem szakítja meg. A zár a levélműveletet és az eszköz saját másolatait fedi; a kérés argumentumainak beolvasását előtte és az SDK sorosítását utána nem | Mérve 2026-11-30 (`pnpm exec tsx scripts/measure-attachment-memory.ts`, alapértékekkel, Windows, Node 26.13.1, `--max-old-space-size=170`, két futás, peak-base): egy 11,5 MiB-os letöltés +123-134 MiB, egy küldés 10 MiB-nál 1 KiB-tal kisebb melléklettel +134-160 MiB, egy 9,9 MiB-os melléklet továbbítása +126-127 MiB. Azóta a levél küldéskor egyszer épül fel, nem kétszer (az SMTP-hez és a Sent másolathoz külön); utána mérve (2026-11-30, ugyanígy, `--scenarios send,forward,send-two-accounts,update-draft`) a küldés négy futással +115-120 MiB (előtte két futással +160-161 MiB), a továbbítás hat futással +125-139 MiB (előtte +125-130 MiB, nem változott), két fiókon a küldés +176-183 MiB (előtte +173-183 MiB, nem változott: a második kérés várakozó argumentuma a meghatározó). Egy 9,9 MiB-os mellékletű piszkozat mellékletének cseréje egy 10 MiB-nál 1 KiB-tal kisebbre (`update-draft`, hat futás) +175-189 MiB. Ennek a csúcsát a kérés argumentuma adja: egy már lecserélt piszkozat id-jával, amikor a tárolt levél le sem töltődik és `not_found` a válasz, ugyanez a hívás már +67-94 MiB. Ha közben egy másik fiók 10 MiB-nál 1 KiB-tal kisebb mellékletű küldése vár a zárra (`update-draft-queued`, 2026-12-02, öt futás), +207-217 MiB: a zár és az egy várakozó (`HEAVY_MAX_WAITING`) mellett ez a legrosszabb mért eset. Ezért a régi mellékletek dekódolása az `update_draft`-ban megmaradt: egy kísérleti változat, amely csak megszámolta őket, a csúcsot mérhetően nem csökkentette (+165-206 MiB). Két fiókon egyszerre a közös zárral letöltés +125-135, küldés +166-172, továbbítás +136-139 MiB; ugyanez zár nélkül (a `runHeavy` a feladatot azonnal futtatva, `--scenarios two-accounts,send-two-accounts,forward-two-accounts`, két futás) +178-181, +182-199, +161-202 MiB. Küldésnél a második kérés 13,3 MiB-os base64 argumentuma várakozás közben is a memóriában van, ezért marad többlet. Egy eseti mérő scripttel (nincs a repóban) 2026-11-28 és 2026-11-30 között mérve: `get_thread` 50 levéllel, levelenként 2,1 MiB szöveggel +153 MiB (heap +117 MiB), `update_draft` 10 MiB-os melléklettel +167 MiB, két fiókon egyszerre zár nélkül +239 MiB. A levágott szöveg leválasztása után (`renderText`) a repó scriptjével mérve (2026-12-01, `--scenarios thread,thread-two-accounts,raw`) a `get_thread` ugyanígy három futással +51-62 MiB, két fiókon egyszerre két futással +60-63 MiB, a `get_message` `raw` 4,8 MiB-os levélen három futással +29-34 MiB. Egy fiókon belül az IMAP mailbox zár eddig is sorba állította őket. A 25 s jóval az MCP SDK kliens 60 s-os alapértelmezett kérésidőkorlátja (`DEFAULT_REQUEST_TIMEOUT_MSEC`) alatt van. Ha egyezne vele, egy hívás akkor is elindulhatna, amikor a kliens már hibát jelzett, és egy küldés úgy menne ki, hogy a modell sikertelennek hiszi, majd újra elküldi. A claude.ai és a Claude Code saját időkorlátja nincs mérve. A várakozók száma azért korlátos, mert mindegyik a memóriában tartja a már beolvasott argumentumait (küldésnél egy várakozó kb. +60 MiB: egy küldés +115-120, két fiókon egyszerre +176-183 MiB). Ára: egy beakadt IMAP szerver a zárat a socket időkorlátjáig (`SOCKET_TIMEOUT_MS`, 120 s) is foghatja, és addig a többi fiók memóriaigényes hívásai is `busy` választ kapnak, a zár előtt viszont egy beakadás csak a saját fiókját érintette. Ezt vállaljuk, mert fiókonkénti zár mellett két fiók hívásai egymásra rakódnak (zár nélkül mérve +161-202 MiB) |
| D51 | A `get_thread` `threadId`-ja és a `get_message` `messageId`-ja a saját azonosítón kívül azt is elfogadja, amit a Gmail webes felülete mutat: a teljes linket (`https://mail.google.com/mail/u/0/#inbox/<token>`, bármely nézettel), a link utolsó szakaszát (a tokent) és a régebbi linkek 16 jegyű hex azonosítóját. A token 40-es számrendszerű szám a mássalhangzó-ábécén (`BCDFGHJKLMNPQRSTVWXZbcdfghjklmnpqrstvwxz`); base64-ként kiírva és dekódolva `f:<decimális>` vagy `thread-f:<decimális>` (szál, ez az `X-GM-THRID`), illetve `msg-f:<decimális>` (levél, `X-GM-MSGID`). A link nem nevez meg fiókot (a `/u/0/` a böngésző bejelentkezési helye), ezért a végpont Gmail fiókjai közül a konfiguráció sorrendjében az első válaszol, amelyiknél megvan; egy hibázó fiók megállítja a hívást, nem lépi át. A `get_thread` levéllinkre a levél szálát adja, a `get_message` szállinkre `invalid_argument`-tel a `get_thread`-re küld. A `-a` alakú tokenekben nincs X-GM azonosító, ezekre `invalid_id` a válasz. Új tool nincs (`parseGmailWebRef`, `gmailThread`, `gmailMessage`). Ha a hívás `account` paramétert is ad: saját azonosító mellett az azonosító fiókját kell megnevezni, Gmail link mellett a keresés csak abban a fiókban fut, nem Gmail fiókra `invalid_argument` a válasz. Figyelmen kívül soha nem marad (D63). | Egy linket a felhasználó a böngészőből másol, a keresést megspórolja. Új tool helyett a meglévő paraméter, mert a modell így magától is a `get_thread`-hez viszi a linket. A saját azonosítóink `eyJ`-vel kezdődnek (base64url JSON), ami se nem token, se nem hex, ezért nincs kétértelműség |
| D52 | Az `accounts.yaml` fiókjainak lehet egy egysoros, legfeljebb 200 karakteres `description` mezője: a tulajdonos szavaival, mire való a fiók. A modell három helyen látja (`accountSummary`: `<id> = <cím> (<Gmail|IMAP>, <szint>): <leírás>`): minden `account` paraméter leírásában az összes választható fiók, a `list_accounts` válaszában (`description`, hiányában `null`), és a szerver `instructions`-ében, amelyet a kliens a beszélgetés elején ad át. Több fiókos végponton az `instructions` azt is kimondja, hogy az azonosítók hordozzák a fiókjukat, a `reply` és a `forward` az eredeti levél fiókjából küld, és ha nem egyértelmű, melyik fiókról van szó, a modell kérdezzen rá, mielőtt egyetlen fiókban keres, piszkozatot ír vagy küld. Módosítja: D75 (az `account` paraméter leírása állandó szöveg, a fiókok az `instructions`-ben és a `list_accounts` válaszában vannak) és D54 (a megjelenő név is látszik, a leírás a felületen szerkeszthető). | A modell a fiók id-jából és címéből nem tudja, melyik fiók mire való, és a `list_accounts` hívását is kihagyhatja. A paraméter leírását és az `instructions`-t külön hívás nélkül is látja. Egy sor, mert a paraméter leírásába kerül. A szigorú séma miatt az éles `accounts.yaml`-ba csak az ezt ismerő image után kerülhet `description` |
| D53 | A `/mcp/<fiók-id>` végponton minden eszköz címe és leírása megnevezi a fiókot (`accountNamer`): a cím végén `(<id>)`, a leírás elején `Mail account: <id> (<cím>).`, és a szerver `title` mezője `MailMCP <id>`. A `/mcp` végponton a szövegek nem változnak, ott az `account` paraméter nevezi meg a fiókot (D52). Fiókonként eltérő engedélyezéshez (kérdezzen vagy engedje) fiókonként külön connector kell. Módosítja: D63 (ez minden egyfiókos végpontra érvényes, a `title` `MailMCP <végpont neve>`). | A Claude eszközönként kezeli az engedélyeket, a claude.ai-ban nincs olyan szabály, amely az `account` paraméter értékétől függ. Több connectornál ugyanaz a húsz eszköz többször szerepel, és az engedélykérésből is látszania kell, melyik fiókról van szó. A tulajdonos leírása nem kerül minden eszközbe, mert hússzor ismétlődne; az az `instructions`-ben van |

## Tesztelés

TDD: előbb a teszt, aztán a kód.

| Szint | Mit | Eszköz |
|---|---|---|
| Unit | konfig validáció, Gmail szintaxis fordítása IMAP SEARCH-re, azonosító kódolás, jogosultsági szűrés, OAuth (PKCE, visszahívási lista, erőforráshoz kötés, refresh csere, újrafelhasználás), próbálkozáskorlát | vitest |
| Integráció | keresés, olvasás, piszkozat, címke, kuka, küldés valódi IMAP és SMTP szerveren | GreenMail konténer, CI-ban is |
| Gmail kiterjesztések | `X-GM-RAW`, `X-GM-THRID`, `X-GM-LABELS` | unit: rögzített szerverválaszok; élesben: teszt Gmail fiók, kézi átvétel |
| Átvétel | teljes OAuth folyamat mindkét klienssel, fiókhoz kötés, szintek | Claude Code lokálisan, majd claude.ai connector és egy mappánkénti `.mcp.json`. Az MCP Inspector nem jó ide: a `client_id`-ja nincs az engedélyezettek között (D10) |

Tesztlevél csak Alex saját, plusz jeles teszt címére megy (`<cím>+mailmcp-<bármi>@gmail.com`), valódi partnerhez soha. A pontos címet a repó nem tartalmazza.

## Mért tények

| Tény | Forrás és mérés módja |
|---|---|
| A `@modelcontextprotocol/server` 2.4.0 auth exportjai: `requireBearerAuth`, `verifyBearerToken`, `bearerAuthChallengeResponse`, `buildOAuthProtectedResourceMetadata`, `getOAuthProtectedResourceMetadataUrl`, `oauthMetadataResponse`, `checkResourceAllowed`, `OAuthError`. Authorize, token vagy regisztrációs végpont megvalósítása nincs benne | `npm pack @modelcontextprotocol/server@2.4.0`, a `dist/*.d.mts` exportjai és az `authorization_endpoint`, `registration_endpoint`, `code_challenge` kulcsok keresése a `dist` fájlokban (2026-11-22) |
| A claude.ai, Desktop, mobil és Cowork visszahívási címe: `https://claude.ai/api/mcp/auth_callback`. Egy régebbi Anthropic cikk szerint később `https://claude.com/api/mcp/auth_callback` is lehet | [Authentication for connectors](https://claude.com/docs/connectors/building/authentication) (2026-11-22) |
| A Claude CIMD-t választ, ha a metaadatban `client_id_metadata_document_supported: true` és `token_endpoint_auth_methods_supported` tartalmazza a `none` értéket; különben DCR-re vált | ugyanott |
| A Claude Code CIMD dokumentuma: `client_id` = `https://claude.ai/oauth/claude-code-client-metadata`, `redirect_uris` = `http://localhost/callback`, `http://127.0.0.1/callback`, `token_endpoint_auth_method` = `none`. A port véletlenszerű, port nélküli egyezés kell | a dokumentum letöltése (2026-11-22, változatlan 2026-11-26) |
| A bejelentkezés csak `401` válaszra indul `WWW-Authenticate: Bearer resource_metadata=...` fejléccel; a metaadat `resource` mezőjének pontosan egyeznie kell a csatolt URL-lel, útvonallal együtt | [Authentication for connectors](https://claude.com/docs/connectors/building/authentication), [Lazy authentication](https://claude.com/docs/connectors/building/lazy-authentication) (2026-11-22) |
| Időkorlátok: discovery és token 10 s, refresh 30 s. A Claude legfeljebb 5 perccel lejárat előtt és `401`-re frissít | [Authentication for connectors](https://claude.com/docs/connectors/building/authentication) (2026-11-22) |
| Az Anthropic kimenő forgalma a `160.79.104.0/21` tartományból jön | ugyanott |
| A GreenMail 2.1.15 képességei: `IMAP4rev1 LITERAL+ UIDPLUS SORT IDLE MOVE SASL-IR AUTH=XOAUTH2 QUOTA`; SPECIAL-USE nincs, alapból csak INBOX van; APPEND után visszaadja az új UID-t és a UIDVALIDITY-t | `greenmail/standalone:2.1.15` konténer, imapflow `capabilities`, `list()`, `append()` (2026-11-23) |
| Az imapflow 2.12.2 `messageDelete` UIDPLUS nélkül sima `EXPUNGE`-t küld (a mappa minden `\Deleted` levelét törli), a `messageMove` MOVE nélkül COPY, `\Deleted` és ugyanez az EXPUNGE | `dist/cjs/commands/expunge.js`, `move.js` (2026-11-23) |
| A nodemailer 10.6.1 ESM csomag saját `.d.ts` típusokkal (a `@types/nodemailer` nem kell); van `disableFileAccess`, `disableUrlAccess`, `keepBcc` | `npm pack nodemailer@10.6.1`, `dist/esm` (2026-11-23) |
| Az MCP SDK 2.4.0 alapból legfeljebb 4 MiB-os kéréstörzset fogad (`DEFAULT_MAX_REQUEST_BODY_SIZE`), a `maxRequestBodySize` opcióval állítható | `dist/index.mjs` (2026-11-23) |
| A Node 26 2026-10-28 óta Active LTS (Lithium), vége 2029-04-30; a Node 24 2026-10-20 óta maintenance. Legfrissebb: 26.13.1 (2026-11-10) | `nodejs.org/dist/index.json`, `nodejs/Release` `schedule.json` (2026-11-26) |
| A `node:sqlite` a 26.13.1 dokumentációjában „1.2 Release candidate”, de a `lib/sqlite.js` már nem hívja az `emitExperimentalWarning`-ot (a 24.11.1 igen). Az osztály neve `Database`, a `DatabaseSync` csak alias (DEP0210). A `crypto.argon2Sync('argon2id', …)` 19 MiB-tal kb. 26 ms | a `v26.13.1` és `v24.11.1` tag `lib/sqlite.js` fájlja, `api/sqlite.json`; `fnm exec --using=26.13.1 node -e …` (2026-11-26) |
| Az SDK `requireBearerAuth` `expectedResource` opciója a verifier által adott `AuthInfo.resource`-szal hasonlít (töredék és egy záró perjel nélkül), és elutasítja a lejárat nélküli tokent. A `buildOAuthProtectedResourceMetadata` localhoston kívül HTTPS issuert követel | `dist/index.d.mts` (2026-11-26) |
| Az infra repó Traefikje nem bízik a bejövő `X-Forwarded-For`-ban (nincs `forwardedHeaders.trustedIPs`), és felülírja | `proxy/docker-compose.yml`, `kaneo/docker-compose.yml` megjegyzése (2026-11-26) |
| A Node `--env-file` a `$` jeleket változatlanul hagyja (az argon2 hash idézőjel nélkül is épen jön át) | `node --env-file` egy `$argon2id$…` értékkel (2026-11-26) |
| A `node:26.13.1-alpine3.24` image-ben nincs corepack, az npm 11.20.0, a `node` felhasználó uid/gid 1000 | `docker run --rm node:26.13.1-alpine3.24 sh -c 'corepack --version; npm --version; id node'` (2026-11-26) |
| A `packageManager` mező `sha512.<hex>` része a npm registryből letöltött pnpm tarball SHA-512-je (a 12.21.0-nál egyezik) | `npm pack pnpm@12.21.0`, `sha512sum` (2026-11-27) |
| Az infra gép tűzfala a konténerek minden kimenő forgalmát átengedi (a forward láncban `iifname "br-*" accept`), az IMAP és SMTP portokhoz nem kell új szabály | az infra repó `host/etc/host-firewall.nft` fájlja (2026-11-26) |
| A 3. fázis kézi próbáján (2026-11-26) a Claude Code lokálisan CIMD-vel (`client_id` hostja `claude.ai`) és `resource` paraméterrel jelentkezett be, a revoke után újra bejelentkezést kért, öt hibás TOTP után a hatodik próbát a korlát elutasította | a szerver naplója (`login_ok`, `token_issued`), `pnpm cli tokens list` és `tokens revoke` |
| A Gmail webes link tokenje a D51 szerint dekódolva `f:` és 19 jegyű decimális szám, amely `X-GM-THRID`-ként pontosan a link szálát találja meg; hexben ugyanez nem talál semmit. A szál egyik levelének `X-GM-MSGID`-jéből képzett `msg-f` token ugyanazt a levelet és szálat adja | a personal fiók All Mail mappájában `search({ threadId })`, majd a `gmailThread` és a `gmailMessage` a valódi `ImapMailProvider`-rel, egy eldobható scripttel; csak darabszám és egyezés került kiírásra (2026-12-02) |
| A claude.ai connector CIMD-vel jelentkezik be, `client_id` = `https://claude.ai/oauth/mcp-oauth-client-metadata`, és küldi a `resource` paramétert (`https://mailmcp.csalex.dev/mcp/personal`). A D10 DCR tartaléka nem kell | az éles szerver naplójának `login_ok` sora, a `client` és `resource` mező (2026-11-28) |
| A Claude Code a nyilvános szerverre is CIMD-vel jelentkezik be, `client_id` = `https://claude.ai/oauth/claude-code-client-metadata` | az éles szerver naplójának `login_ok` sora, a `client` mező (2026-11-28) |
| A pontos `client_id` lista (D10) mellett mindkét kliens újra bejelentkezik: a grantok visszavonása után a claude.ai connector és a Claude Code is új grantot kapott, `authorize_rejected` nélkül. A Claude Code-ba átjövő claude.ai connector (`claude mcp list`: `claude.ai MailMCP`) a claude.ai `client_id`-jával jelentkezik be, nem a Claude Code-éval | `tokens revoke`, `tokens list` és az éles szerver naplójának `login_ok` és `token_issued` sorai, a `client` mező (2026-12-02, `sha-863dc85`) |

A 4. fázis átvételén (2026-11-28) mért eredmények: a claude.ai (hosztolt) kliens a mi szerverünkkel is CIMD-t választ, a pontos `client_id`-je és a `resource` paraméter a fenti táblázatban van. Az eredeti mérési lista: hogy a claude.ai kliens valóban CIMD-t választ-e, mi a pontos `client_id`-je, és hogy küldi-e a `resource` paramétert. A claude.ai csak a 4. fázis nyilvános telepítése után volt kipróbálható, mert az Anthropic szervereiről hívja a szervert.

A 2. fázis kézi próbáján (2026-11-25) mért eredmények: a Gmail SMTP egy példányt ment a Sent mappába, a törölt piszkozat a kukába kerül, a kukából visszaállított levél a címkéit megtartja, a beérkezettek címkéjét nem; a work fiók Courier-IMAP szervere UIDPLUS-t ad, MOVE-ot és SPECIAL-USE-t nem, a Sent mappát név alapján találja meg; az IMAP ENVELOPE a hiányzó Reply-To helyett a From címet adja. Az eredeti mérési lista:

A 2. fázis kézi próbáján mérjük valódi Gmaillel és egy nem Gmail szerverrel: a UIDPLUS és MOVE megléte, hogy a Gmail SMTP valóban menti-e a küldött levelet, hogy a Gmail a Drafts mappából eltávolított piszkozatot törli-e, és hogy a kukából az „Összes levél” mappába áthelyezett levél visszakapja-e a címkéit.

## Feature requestek (nem része az első verziónak)

- **Gmail API adapter** a Gmail fiókokhoz: aláírás kiolvasása, a connectorral azonos címkeazonosítók. Google Cloud projekt és fiókonkénti OAuth hozzájárulás kell hozzá, ahogy a Google bejelentkezéshez.
- **Levélszűrő**: elkészült a 6. fázisban, lásd a [levélszűrő specifikációt](2026-12-27-mail-filter-design.md).
- **XOAUTH2 bejelentkezés IMAP/SMTP-re**: ha egy Workspace admin tiltja az alkalmazásjelszót, vagy a Google szigorít. Gmail típusú fiókoknál elkészült a 7. fázisban, lásd a [Google specifikációt](2026-12-27-google-sign-in-design.md).
- **Több felhasználó**: felhasználókezelés, felhasználónkénti fiókkészlet.
- **POP3 adapter**: csak ha egy fióknak tényleg nincs IMAP-ja (lásd D3).
- **Fiókhoz kötött API token** CI-ból vagy szkriptből való híváshoz.
