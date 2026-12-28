# MailMCP: levélszűrő (6. fázis)

Dátum: 2026-12-27
Állapot: az irány jóváhagyva (2026-12-27)

Kiegészíti a [fő specifikációt](2026-11-22-mailmcp-design.md), az [admin specifikációt](2026-12-26-admin-design.md) és a [Google specifikációt](2026-12-27-google-sign-in-design.md). A döntések számozása D91-től folytatódik.

## Cél

A tulajdonos fiókonként és végpontonként megadhassa, melyik leveleket éri el az AI. Az első valódi használat: egy projekt végpontja a személyes fiókból csak a `+` jeles tesztcímekre érkezett leveleket lássa.

Kudarc lenne:

- ha egy rejtett levél tartalma bármelyik eszközön át kijutna, vagy próbálgatással kitalálható lenne;
- ha egy hiba, egy átnevezett címke vagy egy félkész állapot csendben többet mutatna a beállítottnál;
- ha az AI azt állítaná, hogy egy levél nem létezik, pedig csak a szűrő rejti el.

## Nem része

- Szűrés a levél szövegére: ahhoz minden levelet le kellene tölteni.
- Annak bizonyítása, hogy ki írta a levelet. A feladó hamisítható, a szűrő azt korlátozza, mit lát az AI.
- A látható levélben idézett szöveg kitakarása. Ha egy látható válasz idéz egy rejtett levelet, az idézet látszik.
- A címkék és mappák nevének elrejtése. A `list_labels` mindet mutatja.
- Szűrő a küldésre (kinek írhat az AI).

## Megközelítések

A nehéz rész a keresés: a levelezőszerver nem ismeri a `*` jelet, és a Gmail csak egész szavakra keres (lásd „Mért tények”).

| Út | Mit jelent | Döntés |
| --- | --- | --- |
| **Állandó jegyzék számokból** | A szerver egyszer végignézi a fejléceket, és levelenként csak számokat jegyez meg. Utána csak az új leveleket nézi meg | **Ezt választjuk.** A keresés gyors, a lapozás pontos, és levéladat nem kerül a lemezre. A Dovecot `virtual` pluginja ugyanígy működik |
| A Gmail előszűr, a szerver ellenőriz | Nem kell tárolni semmit | Elvetve: a `valaki+` jellegű mintát a Gmail nem találja meg, az egész szóra szűkítés pedig a postafiók felét adja vissza |
| Jegyzék csak a memóriában | Ugyanaz, lemez nélkül | Elvetve: minden újraindítás és deploy után kb. egy percig nem lenne keresés |
| A fejlécek másolata a lemezen | A szűrő módosítása után sem kellene újra végignézni a postafiókot | Elvetve: a feladók, címzettek és tárgyak másolata a szerveren lenne, egy ritka, egyperces várakozás megspórolásáért |

## Döntések

### A szűrő

| # | Döntés | Indok |
| --- | --- | --- |
| D91 | Szűrő két helyen adható meg: a fiókon (minden végponton él, a `/mcp`-n is) és egy végponton belül egy fiókra. Egy levél akkor látszik, ha mindkettő átengedi. Végponton csak szűkíteni lehet | A fiók szűrője biztos határ, amelyet egy új végpont sem kerülhet meg |
| D92 | Egy szűrő két fele: „csak az látszódjon” (`show`) és „rejtve maradjon” (`hide`). A levél átmegy, ha a `show` üres vagy illik rá, és a `hide` üres vagy nem illik rá. Mindkét fél és/vagy lista, egy szint csoporttal, felenként legfeljebb 20 feltétellel | A jóváhagyott prototípus modellje |
| D93 | Mezők: feladó; címzett vagy másolat (To és Cc); tárgy; címke (Gmail) vagy mappa (más szerver): tartalmazza, nem tartalmazza, egyezik, nem egyezik. Melléklet: van, nincs. Dátum: N napnál régebbi vagy újabb (1 és 9999 között, N × 24 óra), a levelezőszerver érkezési ideje szerint. Több érték vesszővel válaszható el: elég egy, a tagadó viszonyoknál egyik sem illhet. Kivétel az „egyezik” és „nem egyezik” címkénél és mappánál: ott az érték egyetlen név. A `*` bármennyi karakter, a kis- és nagybetű nem számít, az összehasonlítás NFC alakon megy. Egy érték legfeljebb 500 karakter | Az érkezési időt a feladó nem tudja beállítani, a Date fejlécet igen. Címke nevében lehet vessző |
| D94 | A feladónál és a címzettnél csak az e-mail-cím számít, a megjelenő név nem. Melléklet az, amit a `get_message` mellékletként felsorol | A nevet bárki szabadon írhatja; a két helynek ugyanazt kell mondania |
| D95 | A végpont szűrője megmarad, ha a szint Nincs-re változik, és visszakapcsoláskor újra él. Csak a szűrő törlése, a fiók vagy a végpont törlése szünteti meg | Különben egy ki- és visszakapcsolás csendben szűrő nélkül adná vissza a fiókot |

### Érvényesítés

| # | Döntés | Indok |
| --- | --- | --- |
| D96 | A szűrőt a levélréteg érvényesíti, nem az eszközök. A levélréteg egy végpont egy fiókjához a szűrővel együtt épül fel, szűrő nélkül csak kifejezetten kérve. Egy teszt minden eszközt végigpróbál szűrt fiókon, és elbukik, ha egy eszközhöz nincs eset | Egy új eszköz írója nem felejtheti ki |
| D97 | Ha az eszköz konkrét levelet, szálat vagy piszkozatot kap, a szerver a levél friss adatait kéri le, és azon dönt, jegyzék nélkül. Minden mappazár, amelyben a szerver egy levél tartalmát olvassa vagy a levelet módosítja, előbb ellenőriz, akkor is, ha ugyanaz a hívás már ellenőrzött egy korábbi zárban. Ha egy piszkozat a küldés és az eltávolítása között válik rejtetté, a levél már elment: a piszkozat a helyén marad, és a válasz figyelmeztet rá | A válasz, a továbbítás és a piszkozat küldése több zárban fut. Így ezek a jegyzék készítése közben is működnek |
| D98 | Szálnál csak a látható levelek jönnek vissza (a legújabb 50 látható), és `hiddenByFilter` adja meg, hány maradt rejtve. A szálra adott írás (címkézés, kuka, spam) csak a látható leveleket érinti, és figyelmeztetésben mondja meg, hány maradt ki. Ha mind rejtett: Gmailnél `hidden_by_filter`, más szervernél `not_found` | Az AI ne módosítson olyat, amit nem láthat. Más szervernél a szál azonosítója egy keresett fejléc, amelyet az AI is összerakhat, és a külön válasz próbálgatásra adna módot |
| D99 | A válasz, a továbbítás, a válaszpiszkozat, a melléklet és a Gmail link is csak látható levélből indulhat. Ha egy link több fiókban kereshető, a `hidden_by_filter` csak akkor a válasz, ha egyik fiókban sem látható, és legalább egyben rejtett | Ugyanaz a határ minden úton |
| D100 | A végpont a saját maga írta piszkozatokat a szűrőtől függetlenül látja és kezeli azonosító alapján, szálban és a `list_drafts`-ban, a jegyzék készítése közben is. A `search` csak a szűrő szerint találja meg őket. Hibás szűrőnél (D108) ezek sem érhetők el. Más végpont csak a szűrője szerint látja. A szerver minden piszkozatnál feljegyzi, melyik végpont írta: Gmailnél az `X-GM-MSGID`-t, máshol a mappát, a `UIDVALIDITY`-t, az UID-ot és a levél `Message-ID`-jét, és ezeknek mind egyezniük kell. Ha a mappát átnevezik, a benne lévő piszkozatokról is a szűrő dönt. **Az a végpont a gazda, amelyik utoljára írta.** A sor a kukába tétel és a visszaállítás után is követi a piszkozatot, küldéskor törlődik. Ha a tulajdonos a levelezőjében átírja a piszkozatot, új levél lesz belőle, és arra már a szűrő dönt | Ha egy szűretlen végpont egy rejtett levél szövegét írná egy piszkozatba, az első író a kivételen át elolvasná. A Gmailben ugyanaz a piszkozat két mappában két UID-dal látszik. A `Message-ID` nélkül mappák átnevezésével egy rejtett levél saját piszkozatnak látszhatna, ha a két mappa `UIDVALIDITY`-je azonos (GreenMailen bizonyítva). A levélbe írt jelölő fejléc a címzetthez is eljutna |
| D119 | A címkék neve mindenhol ugyanaz (felület, jegyzék, friss döntés, `list_accounts`). A Gmail rendszercímkéi: `INBOX`, `SENT`, `DRAFT`, `STARRED`, `IMPORTANT`, `MUTED`, `TRASH`, `SPAM`; a saját címkék a teljes nevükkel. A levél címkéihez a szerver mindig hozzáadja annak a mappának a címkéjét, amelyből olvassa | A Gmail a megnyitott mappa címkéjét kihagyja a levél címkéi közül (mérve). Enélkül egy „Bank” mappára írt azonosítóval egy elrejtett „Bank” címkéjű levél olvasható lenne |
| D120 | A mappa neve a szűrőben, az azonosítókban és a jegyzékben az a név, amelyet a szerver a megnyitás után visszaad, nem az, amelyet a kérés tartalmazott. A `manage_label` neveit is ugyanígy kell egységesíteni az ellenőrzés előtt | Egyes szervereken a `Bank` és az `INBOX.Bank` ugyanaz a mappa, és az imapflow magától kiegészíti a nevet |
| D121 | Más szervernél, ha a szűrőben mappafeltétel van, az összes levelet mutató mappa (`\All`) nem nyitható meg: `not_permitted` | Ott egy rejtett mappa levele más mappanévvel is látszana |
| D122 | Nem Gmail szálnál a szerver a letöltött `Message-ID` és `References` fejlécen pontos egyezést ellenőriz, szűrt fióknál csak teljes, `<…>` alakú azonosítóval keres, és Gmail-fióknál nem fogad el ilyen azonosítót | Az IMAP fejléckeresés részletre is illik, ezért kézzel írt azonosítóval rejtett levelek fejléceit lehetne kitalálni, a válasz idejéből akkor is, ha a szövege azonos |

### Keresés és jegyzék

| # | Döntés | Indok |
| --- | --- | --- |
| D101 | Jegyzék csak szűrőhöz készül, mappánként. Levelenként: UID, egy szám arról, hogy a feladó, címzett, tárgy és melléklet feltételek közül melyik igaz, és dátumfeltételnél az érkezési idő. Az a levél, amelyet címkétől és dátumtól függetlenül kizár a szűrő, nem kap sort. Mappánként: `UIDVALIDITY` és hogy meddig jutott | Ezek egy levélnél nem változnak, ezért elég egyszer megnézni őket. Cím, tárgy, szöveg nem kerül a lemezre |
| D102 | A címke mindig friss: a szerver a címkék listáján feloldja a mintát, és az „Összes levél” mappában minden illő címkéhez lekéri a levelek UID-jait. A többi Gmail mappában (kuka, spam, piszkozatok) a levelek címkéit kéri le, és az „Összes levél” mappában is, ha egy szűrőben szereplő címke nevére a keresés nem biztosan pontos: más is van benne, mint latin betű, számjegy, `-` és `/` (csak ezekkel mértük pontosnak), vagy egy másik címke csak írásjelben, ékezetben tér el tőle. Ez a teljes postafiókot átnézi, ezért lassú. Más szervernél a mappa neve az egész mappára dönt. A dátumfeltétel a tárolt érkezési időből és a mostani időből számolódik | A címke és a „hány napos” változik, ezért nem tárolható. Ahol a keresés téved, ott a találatok száma szavanként elárulná egy rejtett levél tartalmát, ezért csak a mérten pontos nevekre szabad támaszkodni |
| D103 | Keresésnél a szerver a találatokat elmetszi az átengedett UID-ok halmazával, és csak ez után számol, lapoz és tölt le. Megmutatás előtt minden levelet a friss adatain újra ellenőriz. Ha ez eltér, a keresést egyszer elölről futtatja, és ha az is eltér, hibát ad. A piszkozatok listája jegyzék nélkül, a friss adatokon dől el, és szintén a szűrés után számol | A darabszám és a lapozás semmit sem árul el a rejtett találatokról |
| D104 | A legnagyobb mappa (Gmailnél az „Összes levél”, máshol az INBOX) jegyzéke a szűrő mentésekor és induláskor a háttérben készül, a többié az első használatkor. 500 levelenként halad, és közben elengedi a mappazárat. Egy fiókon egyszerre egy készül. Minden keresés előbb az új leveleket veszi fel | Más hívás legfeljebb egy adagnyit vár |
| D105 | A keresés legfeljebb 5 másodpercet vár a jegyzékre, utána `filter_preparing` a válasz, a készültség százalékával. Félkész jegyzékből nem ad találatot. Ha a jegyzék készítése hibára fut, a keresés azt a hibát adja vissza | A hiányos lista azt sugallná, hogy nincs több levél |
| D106 | A jegyzék újraépül, ha a szűrő, a fiók szervere vagy felhasználóneve, a mappa `UIDVALIDITY`-je vagy az összehasonlítás szabálya (kódbeli verziószám) változik. A szűrő törlésekor a jegyzéke törlődik | |
| D107 | A jegyzék külön fájl a `MAILMCP_DATA_DIR`-ben: `filter-index.sqlite`. A mappa neve, a szerver és a szabály csak kivonatként van benne. A mentésbe nem kerül. Ha sérült vagy más verziójú, a szerver törli és újraépíti; ha nem írható, a szűrt fiók keresése hibát ad, a szerver többi része fut | Bármikor újraépíthető, ezért nem kell menteni és migrálni sem |

### Hiba esetén zárva

| # | Döntés | Indok |
| --- | --- | --- |
| D108 | Ha egy „egyezik” vagy „nem egyezik” feltétel `*` nélküli címkéje vagy mappája nem létezik, a végpont nem éri el a fiók leveleit: minden levélhez nyúló eszköz `filter_broken` hibát ad, amíg a tulajdonos ki nem javítja. A fiók szűrőjénél ez minden végpontra igaz. Mintánál (`*`, tartalmazza) nincs ilyen ellenőrzés, ott a felület figyelmeztet, ha egy címke sem illik rá | Egy átnevezett címke különben csendben láthatóvá tenné, amit eddig rejtett. Egy mintánál az üres találat lehet szándékos is |
| D109 | A `manage_label` nem hozhat létre, nem nevezhet át és nem törölhet olyan címkét, amelyre a fiók bármelyik szűrője illik (bármelyik végponté), sem olyat, amelynek ilyen alcímkéje van, és nem adhat olyan új nevet, amely illik egy szűrőre: `not_permitted`. Az `update_labels` nem tehet fel olyan címkét, amely nem létezik, de egy szűrőre illik. A tiltás minden végponton él. Szűrt fióknál a törlés megtagadása nem írja ki a levelek számát. Létező címkét látható levélre tenni és levenni szabad | Az átnevezéssel, vagy egy eltűnt címke üres újbóli létrehozásával az AI maga bővíthetné, mit lát |
| D110 | Ha a tárolt szűrő nem olvasható vagy ismeretlen mező van benne, az `filter_broken`, soha nem „nincs szűrő” | |

### Mit tud róla az AI

| # | Döntés | Indok |
| --- | --- | --- |
| D111 | Az AI látja a szabályt: a szerver `instructions`-ében és a `list_accounts` `filter` mezőjében (szűrő nélkül `null`), angol mondatként, a fiók és a végpont szűrőjét egyben. Az `instructions`-ben legfeljebb 500 karakter, a teljes szöveg a `list_accounts`-ban van. Az eszközök leírása nem változik (D75) | Meg tudja mondani, mit lát és mit nem. A felület kiírja, hogy a szűrő szövegét az AI is olvassa |
| D112 | Konkrét levélnél külön hiba a `not_found` és a `hidden_by_filter`. Az utóbbi csak annyit mond, hogy a tulajdonos szűrője rejti el, azt nem, hogy melyik feltétel | Az AI ne állítsa, hogy nincs ilyen levél |
| D113 | A keresés és a `list_drafts` válasza felsorolja a szűrt fiókokat (`filteredAccounts`), de azt nem mondja meg, hogy volt-e rejtett találat | A rejtett találat jelzésével próbálgatva ki lehetne olvasni a rejtett levelek tartalmát, például egy belépési kódot |

### Tárolás, felület, napló

| # | Döntés | Indok |
| --- | --- | --- |
| D114 | 4-es séma: `accounts.filter` (JSON, vagy `NULL`), `endpoint_filters` (végpont, fiók, JSON) és `own_drafts` (végpont, fiók, a piszkozat azonosítója, idő). Az átállás előtti adatbázis `mailmcp-v3.sqlite` néven félre van téve (D78). Az egy évnél régebbi `own_drafts` sorok törlődnek. A szűrők a mentés részei | A v3-as adatbázisban nincs szűrő, a régi szerver nem is ismeri, és az új verzióban végzett módosítások sincsenek benne. Ezért visszaállás előtt hiába venné le a tulajdonos a szűrt fiókot a végpontról. A régi adatbázis visszamásolása után, még a szerver indítása előtt kell minden bejelentkezést visszavonni, és a szűrt fiókokat a régi felületen elzárni, mielőtt egy kliens újra belép. A lépések a README „Visszaállás a szűrő előtti verzióra” részében vannak |
| D115 | A felület mintája a jóváhagyott prototípus negyedik köre: a fiók és a végpont oldalán „Szűrő hozzáadása”, a két fél, a csoportok, az „Egy mondatban” összefoglaló és a figyelmeztetések. A szerkesztéshez JavaScript kell, nélküle a mondat látszik. A szerver a teljes szűrőt maga ellenőrzi. A `/mcp` sorában és a cellákban ikon jelzi a szűrőt. Csoport húzással lesz: a sor a fogantyújánál egy másikra ejtve csoportot alkot vele, sorok közé ejtve átrendeződik, a csoportból kihúzva kilép, az egysoros csoport megszűnik; billentyűzeten ugyanezt a nyilak tudják. A hiányos sor csak a mentés elutasítása után piros. A vesszővel elválasztott értékeket a szerver rendezi (`a, b, c`), a pontos címkenevet nem. Az „Egy mondatban” tagolt lista, az áttekintő buboréka egysoros marad | |
| D116 | Eltérés a prototípustól: a megszűnt címke szövege azt mondja, hogy a végpont a javításig nem éri el a fiókot; új mondat, hogy a szűrőt az AI is olvassa; a szűrő mellett látszik az állapota: kész, készül (százalék), hibás. Megszűnt címkével is menthető, figyelmeztetéssel | A hibás szűrő zárva tart, ezért a mentése nem veszélyes |
| D117 | A címkeválasztó listáját az admin oldal külön kérésben tölti be. Ha nem elérhető, a név kézzel beírható | A lassú levelezőszerver ne tartsa vissza az oldalt |
| D118 | Napló: `admin_change` a `filter` mezőnévvel, értékek nélkül; `filter_index_ready` (fiók kulcsa, átnézett levelek száma, idő) és `filter_index_failed` (hibaosztály). Az eszközhívás sorában a három új hibakód látszik. Szabály, cím és címkenév soha. Ugyanebben a fázisban kap naplósort a sikertelen Google-belépés három eddig néma esete | A „Naplózás” pont szabálya |
| D123 | A főoldal a fiók neve alatt és a cellákban is jelzi, ha egy szűrő elzárja a fiókot (D108, D110), és a javítandó szűrőre visz. Az eltűnt címkéről abból tud, hogy a szerver a memóriában megjegyzi a fiók utoljára látott címkeneveit: levélhívásnál és a címkeválasztó betöltésekor. Átnevezés vagy újraindítás után ezért csak a következő ilyen kérés után jelez | A főoldal ne várjon a levelezőszerverre. Arról, hogy mi látszik, továbbra is csak a friss lista dönt |

## Hibakódok

| Kód | Mikor | Mit mond az AI-nak |
| --- | --- | --- |
| `hidden_by_filter` | konkrét levél, szál vagy piszkozat, amelyet a szűrő rejt | A tulajdonos szűrője rejti el ezen a végponton. Az admin felületen módosítható |
| `filter_preparing` | keresés, amíg a jegyzék készül | A szűrő készül (N%), próbáld újra egy perc múlva |
| `filter_broken` | megszűnt címke vagy olvashatatlan szűrő | A fiók szűrőjét a tulajdonosnak javítania kell az admin felületen |

Több fiókos keresésnél ezek a fiók hibájaként jönnek, a többi fiók találatai megmaradnak.

## Ismert korlátok

- Az AI megtudhatja, hogy egy adott azonosítón van rejtett levél, a tartalmát nem.
- Ha a tulajdonos átnevez egy címkét, és a régi néven újat hoz létre, a szerver nem veszi észre.
- Más szervernél (nem Gmail) a mappára épülő szűrő a levél mindenkori mappáját nézi: egy rejtett mappából a kukába tett levél a kukában látszik, ha azt a szűrő nem rejti.
- Ha az AI egy levelet olyan helyre tesz, ahol a szűrő már elrejti, vissza sem tudja hozni. A művelet válasza erre figyelmeztet.
- Szűrőben csak olyan Gmail-címkét érdemes használni, amelyik látszik az IMAP-ban. A többit a szerver nem látja a címkék listáján: pontos névvel a szűrő hibásnak számít, mintával pedig a keresés darabszámába az ilyen címkéjű rejtett levél is bekerül, vagy a keresés hibát ad. **Ez több, mint egy pontatlan szám:** az AI sok kereséssel szavanként kitalálhatja a levél feladóját, tárgyát és szövegét (a záró átnézés bizonyította). A levelet megnyitni ekkor sem tudja.
- A Gmail fiókot Gmail típussal kell felvenni. Más típussal egy levél az INBOX-ban és egy rejtett címkén is ott lehet, ezért a mappára szóló szűrő ilyenkor hibásnak számít (D108), és semmi nem látszik.

## Tesztek

- **Unit:** a prototípus összehasonlító esetei; `show` és `hide` minden kombinációja; két szűrő együtt; érvénytelen és sérült szabály; megszűnt címke; a `manage_label` tiltásai alcímkével és új névvel; szint ki- és visszakapcsolása; az angol mondat; migráció 3-ról 4-re.
- **Határ:** minden eszköz szűrt fiókon, látható, rejtett és nem létező levéllel (D96). Kézzel írt azonosítók: címkemappára, eltérő mappanévre és részleges fejlécre mutató (D119, D120, D122). Eltűnt címke újbóli létrehozása (D109). Két végpont egymás piszkozatán (D100). Külön eset: olyan keresés, amely csak rejtett levélre illik, pontosan ugyanazt a választ adja, mint amelyik semmire.
- **Jegyzék:** új levél, törölt levél, `UIDVALIDITY` váltás, módosított szűrő, megszakadt építés folytatása, sérült fájl, félkész állapotban érkező keresés, lapozás végig ismétlés és kihagyás nélkül.
- **Integráció** (GreenMail): keresés, szál, piszkozat és kuka szűrt fiókon.
- **Kézi átvétel** a tulajdonos Gmail-fiókján, helyben: a tesztcímes szűrő, egy címkés szűrő és a címke átnevezése, a jegyzék építési ideje és memóriája.

## Mért tények

A tulajdonos Gmail-fiókján, 2026-12-27-én, helyi gépről, csak olvasva, eldobható scripttel; csak darabszám és idő került kiírásra.

| Tény | Mérés |
| --- | --- |
| Az „Összes levél” 47 121 levél | `UID SEARCH ALL`, 163 ms |
| A fejlécek lekérése kb. 1,4 ms levelenként | 42 000 levél `ENVELOPE`-ja 2000-es adagokban, 57,1 s |
| A címkék és az érkezési idő lekérése a teljes postafiókra 17,1 s | 47 121 levél, 4000-es adagokban |
| A Gmail nem talál szórészletet | A `+` jeles címekre 154 levél jött, az IMAP `TO`/`CC` és az `X-GM-RAW` `to:` keresés 0-t talált; az egész szóra 24 231 a találat, köztük mind a 154. Tárgyban két 5 betűs szórészletre 0 találat jött 3402 és 209 helyett |
| A teljes domainre és a teljes szóra keresés pontos | 4 domain és 2 szó, egy sem maradt ki |
| A címkére keresés pontos | mind a 47 saját címkén az `X-GM-RAW` `label:"…"` pontosan a címkét viselő leveleket adta, a leglassabb 203 ms (12 ékezetes, 27 többszintű). A nevekben csak latin betű, számjegy, `-` és `/` volt, szóköz és más írásjel nem |
| A rendszercímkékre keresés pontos | `\Inbox`, `\Sent`, `\Starred`, `\Important`, `\Draft`, `\Muted` az „Összes levél” mappában: a keresés (`label:` vagy `in:`, illetve `is:`) mindegyiknél pontosan ugyanazt adta |
| A Gmail a megnyitott címkét kihagyja az `X-GM-LABELS`-ből | az INBOX és 6 saját címke mappájában legfeljebb 100-100 levél, egyiken sem szerepelt a megnyitott mappa címkéje |
| A Gmail fejléckeresése nem illik részletre | egy levél `Message-ID`-je egészben 1 találat, a domainje és egy belső darabja 0 |
| A Gmail tud `CONDSTORE`-t, `QRESYNC`-et nem | a kapcsolat képességei |
| 47 121 UID egy SQLite táblában 472 KiB | próbaadat, `node:sqlite` |
| A jegyzék 47 123 levélre kb. egy perc alatt készül el | két szabály egymás után: címzett szerint 68,8 s, címke, tárgy és dátum szerint 50,6 s; a folyamat memóriája közben legfeljebb 15 MiB-tal nőtt |
| Egy szűrt keresés 0,2-1 s | négy keresés, 20-as oldal: címzett szerinti szabállyal 203-423 ms, címkeszabállyal 495-964 ms, szűrő nélkül 94-263 ms |
| A jegyzék ugyanazt engedi át, mint a friss ellenőrzés | a legújabb 12 000 levélen mindkét szabálynál 0 eltérés |
| Több címke egy keresésben ugyanazt adja, mint külön | a 47 saját címke 20-as csoportokban `OR`-ral, és egy vegyes csoport rendszercímkékkel: mind pontos, legfeljebb 194 ms |

A próba ugyanazon a fiókon, 2026-12-28-án, két próbalevéllel és három próbacímkével. A szűrt helyi szerver válaszait egy szűretlen végpont válaszaival vetettük össze.

| Tény | Mérés |
| --- | --- |
| Az IMAP-ban elrejtett címke a levélen marad | a címke eltűnt a `LIST`-ből, az `X-GM-LABELS`-ben ott maradt |
| A szóközös, aláhúzásos és pontos nevű címkére keresés pontos volt | egy szóközös, és egy aláhúzást és pontot is tartalmazó címke, mindkettő 1 levélen: a keresés azt az egyet adta. Ennyi mérés kevés, ezért az ilyen nevek továbbra is a lassabb, levelenkénti utat kapják |
| Az átnevezett címke elzárja a fiókot, a visszanevezés helyreállítja | átnevezés után a megnyitás és a keresés is `filter_broken`; visszanevezés után mentés és újraindítás nélkül a látható levél megint elérhető, a rejtett `hidden_by_filter` |
