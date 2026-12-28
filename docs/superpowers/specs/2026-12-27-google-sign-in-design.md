# MailMCP: Google bejelentkezés (7. fázis)

Dátum: 2026-12-27
Állapot: az irány jóváhagyva (2026-12-27)

Kiegészíti a [fő specifikációt](2026-11-22-mailmcp-design.md) és az [admin specifikációt](2026-12-26-admin-design.md), a döntések számozása onnan folytatódik (D76-tól). A levélszűrő (6. fázis) elé kerül.

## Cél

A Google-fiókok (sima Gmail) alkalmazásjelszó helyett Google bejelentkezéssel is csatolhatók legyenek az admin felületen, és ha a Google érvényteleníti a hozzáférést, a tulajdonos egy gombbal újra be tudjon lépni, a fiók beállításainak elvesztése nélkül.

Kudarc lenne, ha egy token bárhol olvashatóvá válna (oldal, napló, hiba), ha a szerver egy másik Google-fiók leveleit kötné be a kiválasztott helyett, vagy ha egy lejárt hozzáférés érthetetlen hibaként jelenne meg.

## Nem része

- Más szolgáltató OAuth-ja (Microsoft). A nem Google fiókok jelszóval maradnak.
- A Gmail API. A levelezés IMAP-on és SMTP-n marad.
- Az app Google általi ellenőrzése (verification).
- Értesítés a lejárt hozzáférésről a felületen és a Claude hibaüzenetén kívül.

## Megközelítések

| Út | Mit jelent | Döntés |
| --- | --- | --- |
| **Saját OAuth kliens a szerverben, IMAP és SMTP XOAUTH2-vel** | Két HTTPS kérés a Google-höz (code beváltása, token frissítése). Az imapflow és a nodemailer kész access tokent kap | **Ezt választjuk.** A levélműveletek nem változnak, csak a belépés: a jelszó helyett egy aszinkron, jelszót vagy access tokent adó forrás kell a pool, az SMTP küldő és a kapcsolatteszt alá. Új függőség nem kell |
| A nodemailer beépített tokenfrissítése | Csak az SMTP-t fedi le, az IMAP-nak ugyanúgy kellene saját kód, és két helyen élne a refresh token | Elvetve |
| Gmail API | Szűkebb jogosultság is kérhető lenne, de a teljes levélréteget kétszer kellene megírni | Elvetve |

## Google Cloud (a tulajdonos beállítása)

A beállítás lépései és a Google korlátai a README [„Google-bejelentkezés beállítása”](../../../README.md#google-bejelentkezés-beállítása) részében vannak. A döntés: egy projekt, External közönség, „In production” állapot, ellenőrzés nélkül. Két Web application kliens, hogy a helyi titok ne legyen azonos az élessel:

| Kliens | Átirányítási cím |
| --- | --- |
| `MailMCP prod` | `<éles MAILMCP_ADMIN_URL>/google/callback` |
| `MailMCP local` | `http://127.0.0.1:8788/google/callback` |

Kért jogosultság: `openid`, `email` (melyik fiókkal lépett be) és `https://mail.google.com/` (ezt kéri a Google az IMAP-hoz és az SMTP-hez, szűkebb nincs).

## Döntések

### Tárolás és beállítás

| # | Döntés | Indoklás |
| --- | --- | --- |
| D76 | Két új környezeti változó: `MAILMCP_GOOGLE_CLIENT_ID` és `MAILMCP_GOOGLE_CLIENT_SECRET`. Mindkettő vagy egyik sem: ha csak az egyik van meg, a szerver nem indul el. Nélkülük a „Belépés Google-lel” gomb nem látszik, minden más változatlan. Ha már van Google-lel belépett fiók, de a változók hiányoznak, a szerver elindul, és csak az a fiók ad hibát | Ugyanott vannak, ahol a többi szervertitok. Egy hiányzó változó ne állítsa le a jelszavas fiókokat |
| D77 | Egy fióknak pontosan egy belépési módja van: jelszó vagy Google. Az `accounts` tábla új oszlopa az `auth` (`password` vagy `google`, alapból `password`), ez a 3-as séma. A refresh token a meglévő titkosított mezőbe kerül, a D55 szerinti titkosítással, de a jelszóétól eltérő kötéssel (AAD), így egyik sem nyitható meg a másikként. Google mód csak `gmail` típusú fióknál lehet | Két egyszerre tárolt titoknál nem lenne egyértelmű, melyik él. A mentés (D74) változtatás nélkül viszi |
| D78 | A 3-as séma két új oszlopot ad az `accounts` táblához: `auth` (D77) és `sign_in_needed` (D83). A 2-es séma emelése előtt a szerver `mailmcp-v2.sqlite` néven félreteszi az adatbázist, ugyanúgy, ahogy az 1-est. A fiókok, a bejelentkezések és a végpontok változatlanok maradnak. Egy 2-es sémájú mentés visszaállítható az új verzióval | A régi verzió a 3-as sémával nem indul el, a visszaálláshoz kell a másolat |

### Belépés és újrabelépés

| # | Döntés | Indoklás |
| --- | --- | --- |
| D79 | A fiókoldalon `gmail` típusnál két lehetőség van: „Belépés Google-lel” (alapértelmezett) és alkalmazásjelszó. A gomb elküldi az űrlapot. A szerver ellenőrzi a mezőket, a beírt adatokat a munkamenetben legfeljebb 10 percig megőrzi, és a Google oldalára irányít. Visszatérés után beváltja a kódot, lefuttatja a D67 kapcsolattesztet, és ment. Új és meglévő fióknál ugyanígy működik. Ha a belépés 10 perc alatt nem fejeződik be, a beírt adatok elvesznek | Egy lépés a tulajdonosnak: belép, és a fiók kész |
| D80 | A kérés paraméterei: `state` (véletlen, egyszer használható, a munkamenethez kötött), PKCE (`S256`), `access_type=offline`, `prompt=consent` (különben ismételt belépésnél nem jönne refresh token), `login_hint` a fiók felhasználónevével. Egy munkamenetben egyszerre egy belépés lehet folyamatban: egy új belépés a korábbi helyére lép, és egy hibás vagy régebbi `state` is elhasználja a folyamatban lévőt. Két lapon indított belépésnél ezért előfordulhat, hogy mindkettőt újra kell kezdeni. A Google-től visszaérkező böngésző nem küldi a `SameSite=Strict` sütit, ezért a `GET /google/callback` munkamenet nélkül is elérhető és semmit nem módosít: egy önálló, a közös fejléc és nyelvváltó nélküli oldalt ad, amely a kódot és a `state` értéket saját `POST`-tal küldi tovább (JavaScripttel magától, nélküle egy „Folytatás” gombbal), és az URL-ből törli őket. Ennek az oldalnak a `Referrer-Policy` fejléce `strict-origin`, nem `same-origin` (D70). A váltás csak ennél a `POST`-nál történik | A süti marad `Strict`, és érvényben marad, hogy GET nem változtat semmit (D70). A közös elrendezés a kérés címét az oldalba írná, a kóddal együtt. A `same-origin` a saját szervernek küldött `Referer` fejlécbe a teljes címet tenné, a kóddal; a `no-referrer` mellett viszont a `POST` `Origin: null` fejlécet kapna, és a D70 elutasítaná |
| D81 | A CSP `form-action` értéke `'self'` mellé megkapja a `https://accounts.google.com` címet azokon az oldalakon, amelyeken Google gomb van: a fiókoldalon (akkor is, ha egy hiba válaszaként jelenik meg) és a Hozzáférés oldalon. Az oldal dönti el, nem az útvonal | A böngészők egy része a beküldött űrlap átirányítását is ehhez méri, enélkül letiltaná |
| D82 | A mentés feltétele: a válaszban van refresh token; a megadott jogosultságok között ott a `https://mail.google.com/`; és a Google által visszaadott, ellenőrzött e-mail-cím (`email`, `email_verified`) azonos a fiók felhasználónevével. Az összevetés a kis- és nagybetűt, `gmail.com` és `googlemail.com` címnél a pontokat is figyelmen kívül hagyja. Különben semmi nem mentődik, és az oldal megmondja az okot: másik fiókkal léptél be (mindkét cím látszik), nem engedélyezted a levelek elérését, vagy a Google nem adott tartós hozzáférést (`googleNoLasting`: nincs refresh token) | Több bejelentkezett Google-fióknál könnyű rosszat választani, és a Google a jogosultságokat egyenként is megtagadhatóvá teszi. A Gmail a ponttal és pont nélkül írt címet egy postafióknak veszi |
| D83 | Ha a frissítésre a Google `invalid_grant` hibát ad, a fiók „Újra be kell lépni” állapotba kerül (`sign_in_needed`), a fiókoldalon és a Hozzáférés oldalon „Belépés újra” gombbal. Az állapotot csak ez a hiba állítja be, és csak sikeres belépés vagy jelszóra váltás törli; a kapcsolatteszt eredménye (`test_result`) nem érinti. Csak akkor íródik be, ha a fiók titka azóta nem változott. Amíg fennáll, a szerver nem próbálkozik a halott tokennel. A „Belépés újra” a fiókoldalon ép Google-fióknál is elérhető. A név, a szintek, a végpontok és a bejelentkezett kliensek változatlanok maradnak | Publikált appnál is megszűnhet a hozzáférés: jelszóváltás, visszavonás, hat hónap használat nélkül. A hat hónapig nem használt klienst is törli a Google, az a D88 szerinti kliens hibája. A `test_result` más okból is lehet `rejected`, és egy időtúllépő teszt törölné a jelzést |
| D84 | Az eszközök ilyenkor új hibakódot adnak: `login_required`, a fiók azonosítójával és azzal, hogy a tulajdonosnak az admin felületen (`MAILMCP_ADMIN_URL`) újra be kell lépnie. Az IMAP pool és az SMTP küldő ezt változtatás nélkül adja tovább, nem csomagolja `connection_failed` vagy `send_failed` hibába. Több fiókos keresésnél a többi fiók találatai megérkeznek, ahogy más fiókhibánál is | A modell így meg tudja mondani a tulajdonosnak, mi a teendő, és nem próbálkozik feleslegesen |
| D85 | A mentett kapcsolat (cím, felhasználónév) módosítása új belépést kér, ahogy a jelszónál (D56). Más mező módosításához nem kell. Alkalmazásjelszóra egy jelszó beírásával lehet visszaváltani, ekkor a refresh token törlődik | Ugyanaz a szabály, mint a jelszónál |
| D86 | A szerver nem von vissza tokent a Google-nél. A fiók törlésekor és jelszóra váltáskor a felület megmondja, hol vonható vissza (`https://myaccount.google.com/connections`) | A Google a hozzáférést projektenként kezeli, a kliensektől függetlenül. Egy helyi törlés így az éles belépést is megszüntetné |

### Tokenek használata

| # | Döntés | Indoklás |
| --- | --- | --- |
| D87 | Az access token csak a memóriában van, kapcsolatkulcsonként (D66), és lejárat előtt 5 perccel számít réginek. Egyszerre érkező kérések egyetlen frissítésre várnak. Egy kérés a Google-höz legfeljebb 10 másodperc. Ha a fiók közben megváltozott, a régi token nem kerül az új kapcsolathoz. **Ha a Gmail egy memóriából vett access tokent utasít el** (IMAP vagy SMTP belépésnél), a szerver eldobja, egyszer frissít, és egyszer újra belép. Ha a frissítés `invalid_grant`, a D83 érvényes; ha friss tokennel is elutasítja, `connection_failed` a meglévő várakozással. SMTP-nél csak a belépés ismétlődik, elküldött levél soha. **Kivétel a D67 20 másodperce alól:** egy mentett Google-fiók kapcsolattesztje a legrosszabb esetben kb. 50 másodperc (20 a teszt a memóriából vett tokennel, 10 a frissítés, 20 a teszt az új tokennel) | Az IMAP kapcsolat 60 másodperc tétlenség után bezár, ezért gyakran kell token. A visszavonás a már kiadott access tokent is érvényteleníti, az ismétlés nélkül a szerver a token lejártáig rossz okot írna ki. A teszteknek adott közös határidő több kódot kérne, mint amennyit ez a ritka várakozás megér |
| D88 | Csak az `invalid_grant` jelent újrabelépést. Hálózati hiba, 5xx vagy időtúllépés: `connection_failed`, a fiók állapota nem változik, a következő hívás újra próbálja. A kliens hibája (`invalid_client`, `deleted_client`, `unauthorized_client`): `connection_failed` azzal, hogy a Google kliens beállítása hibás, vagy a kliens cserélődött, és akkor a fiókoldalon újra be kell lépni. Ugyanez a hiba jön, ha a szerveren nincs beállítva kliens (D76). A kapcsolatteszt mindkét esetben, és akkor is, ha a Google nem válaszol, `unreachable` eredményt ment. A mentett eredményből az ok már nem derül ki, ezért a fiókoldal később a Google-t és a levelezőszervert együtt nevezi meg (`googleNoAnswer`) | A kliens hibája minden Google-fiókot egyszerre érint. Egy elírt változó kijavítása után a fiókoknak maguktól kell működniük |
| D89 | A Google címei rögzítettek a kódban (`accounts.google.com`, `oauth2.googleapis.com`), a kérések nem követnek átirányítást, és a válasz mérete korlátozott. Az ID token aláírását a szerver nem ellenőrzi, mert közvetlenül a Google token végpontjáról, TLS-en kapja; a kiadót (`iss`: `https://accounts.google.com` vagy `accounts.google.com`), a címzettet (`aud`) és a lejáratot (`exp`) igen | A Google leírása ezt az esetet megengedi, és így nem kell kulcskezelés |
| D90 | Napló: `admin_change` a `google_signed_in` művelettel és a fiók belső kulcsával; sikertelen belépésnél (`google_sign_in_failed`) és frissítésnél (`google_token_failed`) egy sor a fiók belső kulcsával (új fióknál, és ha nem tudni, melyik fiókról van szó, nincs) és a hiba rögzített nevével. Kód, `state`, token és e-mail-cím soha. A reverse proxy naplójában a visszatérő URL egyszer használható kódja megjelenhet; a kliens titka és a PKCE ellenőrző nélkül nem váltható be | A D71 szabálya |

## Folyamat

1. Fiókoldal → „Belépés Google-lel” → `POST` a szervernek, mezők ellenőrzése.
2. Átirányítás a Google-höz. A nem ellenőrzött app figyelmeztetésénél: Advanced → Go to MailMCP.
3. Google → `GET /google/callback` → saját `POST /google/callback` a sütivel együtt.
4. A szerver ellenőrzi a `state` értéket, beváltja a kódot, ellenőrzi a címet és a jogosultságot (D82).
5. Kapcsolatteszt IMAP-on és SMTP-n az új tokennel. Siker: mentés, vissza a Hozzáférés oldalra. Hiba: semmi nem mentődik, a fiókoldal a beírt adatokkal és az okkal jelenik meg.

Ha a tulajdonos a Google oldalán a Mégse gombot választja, a fiókoldalra kerül vissza a beírt adataival. Ha a 10 perc letelt, a szerver ezt kiírja a Hozzáférés oldalon, és nem ment. Ha a munkamenet lejárt vagy a szerver közben újraindult, a belépő oldal jelenik meg azzal, hogy a Google belépést újra kell kezdeni.

Ha a belépés közben a fiókot másik lapon módosították vagy törölték, a D65 revíziója szerint a mentés elmarad.

## Tesztelés

- **Unit**, hamis Google végponttal: sikeres belépés új és meglévő fiókkal; hibás, újra felhasznált és másik munkamenetből jövő `state`; másik fiók; hiányzó jogosultság; Mégse; lejárt munkamenet; `invalid_grant`, 5xx, időtúllépés és `invalid_client`; párhuzamos kérések egy frissítéssel; közben módosított fiók; oldalon, naplóban és hibában nincs token; a két titok nem cserélhető fel; 2-es sémából emelés és visszaállítás.
- **Integráció**: a GreenMail 2.1.15 IMAP-on és SMTP-n is elfogadja a fiók jelszavát access tokenként, a hibásat elutasítja (mérve 2026-12-27, imapflow 2.15.1, nodemailer 11.1.0). A visszavont, majd frissített token útja is ezen fut. A Google kétlépéses elutasítását (base64 hibaüzenet, üres válasz) és az `OAUTHBEARER` mechanizmust, amelyet az imapflow előnyben részesít, saját próbaszerver fedi le.
- **Kézi próba** a `MailMCP local` klienssel: belépés, keresés, küldés a saját `+` jelölésű címre; hozzáférés visszavonása a Google-fiókban, majd a „Belépés újra”. **A visszavonás próbája csak az élesítés előtt fut**, amíg az éles szerveren nincs Google-lel belépett fiók: a visszavonás a projekt minden kliensére szól (D86), később az éles belépést is megszüntetné.

## Élesítés

1. Az infra session felveszi a két változót a titkosított env fájlba; az értékeket a tulajdonos írja be.
2. Merge, automatikus deploy. Az indulás 3-as sémára emel, a két fiók jelszóval működik tovább.
3. A tulajdonos a felületen átváltja a personal fiókot, és felveszi a Bohém fiókot Google belépéssel.
4. Ha minden működik, a tulajdonos OK-jával törlődik a `mailmcp-v2.sqlite` és a Google-fiókban a régi alkalmazásjelszó. **Ezzel a visszaállás lehetősége megszűnik:** a másolatban a personal fiók a régi alkalmazásjelszóval van.

Visszaállás a 4. lépés előtt: a szerver leáll; az élő `mailmcp.sqlite-wal` és `-shm` törlődik; a `mailmcp-v2.sqlite` az élő fájl helyére kerül; a régi image `sha-` címkével elindul (`accounts.yaml` nem kell hozzá); minden engedélyezést vissza kell vonni, és a klienseknek újra be kell jelentkezniük. Az azóta végzett módosítások, a Bohém fiók is, elvesznek.
