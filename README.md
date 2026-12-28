# MailMCP

Távoli MCP szerver, amelyen keresztül a Claude egyszerre több postafiókot kezel: Gmailt, Google Workspace-t és bármilyen IMAP/SMTP fiókot. A képességei a Claude beépített Gmail connectoráét követik (keresés, olvasás, mellékletek, piszkozatok, címkék, kuka, küldés), csak nem egy, hanem tetszőleges számú fiókra.

> **Állapot:** 6. és 7. fázis: fiókonként és végpontonként [levélszűrő](#levélszűrő) állítható be, a Gmail-fiókok pedig alkalmazásjelszó helyett Google-bejelentkezéssel is csatolhatók. A fiókok, a végpontok és a jogosultságok a szerver saját admin felületén állíthatók. A 4. fázis (Docker image, reverse proxy) élesben átvéve a claude.ai connectorral és a Claude Code-dal (2026-11-28).

## Mire jó

- **claude.ai connectorként** a `/mcp` cím minden fiókot egy helyen ad, és a keresés egyszerre több fiókban is fut.
- **Saját végpontok** (`/mcp/<slug>`): mindegyik csak a hozzárendelt fiókokat éri el. Egyfiókos végponttal egy projektmappa a Claude Code-ban csak a hozzá tartozó postafiókot látja.
- **Jogosultságok** fiókonként és végpontonként: Nincs, Olvasás, Piszkozat, Küldés.
- **Levélszűrő:** megadhatod, melyik leveleket érje el az AI.
- **Admin felület** a fiókok, a végpontok és a bejelentkezett kliensek kezeléséhez.

## Fiókok, végpontok, jogosultságok

Az admin felület csak akkor indul el, ha a `MAILMCP_ADMIN_URL` meg van adva. Ugyanazzal a jelszóval és TOTP kóddal lehet belépni, mint a kliensek bejelentkező oldalán. Minden kód egyszer használható, ezért egy másik belépéshez meg kell várni a következőt.

- **Fiók:** megjelenő név, az AI azonosítója, mire való, aláírás, a kapcsolat adatai, a [belépés módja](#a-fiókok-belépési-módja) és [szűrő](#levélszűrő).
- **Végpont:** név, URL, és fiókonként egy szint és szűrő.

A négy szint:

| Szint     | Mit tehet az AI                                                      |
| --------- | -------------------------------------------------------------------- |
| Nincs     | Nem fér hozzá a fiókhoz                                              |
| Olvasás   | Kereshet és olvashat a levelek között                                |
| Piszkozat | Piszkozatot is írhat, címkézhet, áthelyezhet, kukába és spambe tehet |
| Küldés    | Küldhet, válaszolhat és továbbíthat is                               |

A fióknak **felső határa** van (Olvasás, Piszkozat vagy Küldés), a végpontnak fiókonként saját beállítása. A kettő közül az alacsonyabb érvényes. A beépített `/mcp` minden fiókot a felső határáig ér el. Az új fiók felső határa alapból Olvasás, és a `/mcp` azonnal eléri, a többi végpont csak akkor, ha hozzáférést adsz neki.

A módosítás újraindítás nélkül, a következő kéréstől érvényes. Az új eszközöket a kliens csak az eszközlista frissítése után látja (a claude.ai-ban a connector menüjének „Refresh tools list” pontja).

### A fiókok belépési módja

Egy fióknak egy belépési módja van:

- **Alkalmazásjelszó:** bármelyik fióknál használható. Titkosítva tárolódik, és nem olvasható vissza. Új jelszó mentése előtt a szerver kipróbálja a kapcsolatot, és sikertelen teszt után csak külön gombbal ment.
- **Google-bejelentkezés:** a „Gmail” típusú fiókoknál választható, ha a szerveren [be van állítva](#google-bejelentkezés-beállítása). A Google oldalán lépsz be, a jelszavadat a szerver nem látja. A Google-től kapott hozzáférés titkosítva tárolódik, és nem olvasható vissza.

Belépés Google-lel:

1. Az „Új fiók” oldalon vagy egy meglévő fiók oldalán hagyd a típust „Gmail” értéken, a belépés módjánál pedig válaszd a „Google-bejelentkezés” lehetőséget.
2. Töltsd ki a többi mezőt, és nyomd meg a „Belépés Google-lel” gombot.
3. A Google oldalán azt a fiókot válaszd, amelyiknek a címét beírtad. Másik fiókkal a szerver nem ment.
4. A Google figyelmeztet, hogy az appot nem ellenőrizte. Ez a saját appod, amelyet a beállításkor hoztál létre: **Advanced**, majd **Go to** és az app neve. Csak akkor menj tovább, ha a belépést te indítottad a saját szervered felületén.
5. A levelek elérését hagyd bepipálva.

Visszatérés után a szerver kipróbálja a kapcsolatot, és csak sikeres teszt után ment. A belépésre 10 perced van, utána a beírt adatok elvesznek. Egyszerre csak egy lapon lépj be, különben előfordulhat, hogy mindkettőn újra kell kezdened.

**Újrabelépés.** A Google megszüntetheti a hozzáférést, például jelszóváltás, visszavonás vagy hat hónap használat nélkül. Ilyenkor a fióknál az „Újra be kell lépni” jelzés látszik, és a Claude is ezt a hibát kapja. Nyomd meg a „Belépés újra” gombot a Hozzáférés oldalon vagy a fiók oldalán. A fiók beállításai, a végpontok és a kliensek bejelentkezései megmaradnak.

**Váltás alkalmazásjelszóra.** A fiók oldalán válaszd az „Alkalmazásjelszó” lehetőséget, írj be egy jelszót, és mentsd el.

**Visszavonás.** A fiók törlése és az alkalmazásjelszóra váltás a Google-nél nem vonja vissza a hozzáférést. Ezt a [Google-fiókod kapcsolatainál](https://myaccount.google.com/connections) teheted meg. A visszavonás a Google Cloud projekt minden kliensére szól: ha ugyanazzal a Google-fiókkal egy másik szervereden is beléptél, ott is újra be kell lépned.

### A „Küldés előtt mindig kérdezzen” korlátja

Ez a kapcsoló kérés a kliensnek, nem tiltás a szerveren.

- A jelzés a `send`, `reply` és `forward` eszközre kerül, nem fiókra. Ha a végponton egy Küldés szintű fióknál be van kapcsolva, a kliens a többi fiók küldése előtt is kérdez.
- A Claude Code [dokumentációja szerint](https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool) ilyenkor minden hívás előtt jóváhagyást kér. A claude.ai-ra nincs ilyen leírás, ott a connector beállítása számít.
- Csak azután hat, hogy a kliens frissítette az eszközlistát.

Ha egy fiókból soha nem mehet ki levél, állítsd Küldés alatti szintre.

## Levélszűrő

A szűrővel megadod, melyik leveleket érje el az AI. Az admin felületen a „Szűrő hozzáadása” gombbal veheted fel, a szerkesztéshez JavaScript kell. Két helyen állítható:

- **A fiók oldalán:** minden végponton érvényes, a `/mcp` címen is.
- **A végpont oldalán, egy fióknál:** csak azon a végponton érvényes, és tovább szűkít.

Ha mindkettő be van állítva, egy levélnek mindkettőn át kell mennie. A végpont szűrője a fiók szűrőjét nem lazíthatja. A végpont szűrője akkor is megmarad, ha a szintet „Nincs” értékre állítod.

Egy szűrőnek két fele van:

- **„Csak az látszódjon, ami megfelel ennek”:** ha van benne feltétel, csak az ennek megfelelő levél látszik.
- **„Rejtve maradjon, ami megfelel ennek”:** az ennek megfelelő levél akkor sem látszik, ha az első fél átengedné.

Feltétel adható a feladóra, a címzettre vagy másolatra, a tárgyra, a címkére (Gmail) vagy mappára (más szerver), a mellékletre és a levél korára (a levelezőszerverre érkezés ideje szerint). A feladónál és a címzettnél csak az e-mail-cím számít, a név nem. A `*` bármennyi karaktert jelent, például a `*@example.com` a domain minden címét. A kis- és nagybetű nem számít. Több értéket vesszővel választhatsz el, kivéve a pontos („egyezik”, „nem egyezik”) címke- vagy mappafeltételt, ott az érték egyetlen név.

### Mit tud róla az AI

- **A szabály szövegét olvassa**, a benne szereplő címekkel, tárgyakkal és címkenevekkel együtt.
- Ha egy konkrét levelet, szálat vagy piszkozatot kér, amelyet a szűrő rejt, azt a választ kapja, hogy a szűrő rejti el. Azt nem tudja meg, melyik feltétel. Nem Gmail fióknál a teljesen rejtett szálra „nincs ilyen” a válasz.
- Egy szálnál megtudja, hány levél maradt rejtve, és a szálra adott módosítás csak a látható leveleket érinti.
- A keresés és a piszkozatlista jelzi, hogy a fióknak van szűrője, de azt soha nem, hogy volt-e rejtett találat.
- A `list_labels` minden címke és mappa nevét mutatja. Ha egy látható levél idéz egy rejtettet, az idézet látszik.
- Nem hozhat létre, nem nevezhet át és nem törölhet olyan címkét vagy mappát, amely egy szűrőben szerepel vagy illik rá.
- A szűrő azt korlátozza, mit olvashat az AI. Azt nem, hogy kinek küldhet.

A saját piszkozatait az a végpont, amelyik utoljára írta őket, a szűrőtől függetlenül megnyithatja és a piszkozatlistában látja. A keresés ezeket is csak a szűrő szerint találja meg. Ha a piszkozatot a levelezőprogramodban átírod, új levél lesz belőle, és arról már a szűrő dönt.

### Az első keresés előtt

Új vagy módosított szűrő után a szerver átnézheti a postafiókot, ami egy nagy (kb. 47 ezer leveles) fióknál nagyjából egy perc. Addig a keresés azt válaszolja, hogy a szűrő még készül. A felület a szűrő mellett mutatja, hol tart. A többi mappa (például a kuka) az ott végzett első keresésnél készül el.

### Amire figyelj

- **Pontos névvel megadott címke vagy mappa:** ha átnevezed vagy törlöd, a szűrő hibás lesz, és az AI nem éri el a fiók leveleit, amíg ki nem javítod. Fiókszűrőnél ez minden végpontra igaz, végpontszűrőnél csak arra az egyre.
- Ha egy címkét átnevezel, és a régi néven újat hozol létre, a szerver nem veszi észre.
- **Gmailnél csak olyan címkét használj, amely IMAP-ban is látszik** (a Gmail beállításaiban a címkéknél). Egy rejtett címke pontos névvel hibássá teszi a szűrőt, mintával (`*` vagy „tartalmazza”) pedig a rejtett levelet az AI megnyitni nem tudja, de a keresés találatainak számából szavanként kitalálhatja a tartalmát.
- **Gmail fiókot Gmail típussal vegyél fel.** Más típussal a mappára szóló szűrő hibás lesz, és az AI nem éri el a leveleket.
- Lassú a keresés (nagy fióknál kb. 20 másodperc), ha a szűrőben szereplő Gmail-címke nevében szóköz, írásjel (a `-` és a `/` kivételével), emoji vagy nem latin betű van.
- Nem Gmail szerveren a mappafeltétel azt nézi, hol van most a levél. Egy rejtett mappából a kukába tett levél a kukában látszik, ha azt a szűrő nem rejti.
- Ha az AI egy levelet olyan helyre tesz, ahol a szűrő elrejti, vissza sem tudja hozni. A művelet válasza erre figyelmeztet.
- Az AI megtudhatja, hogy egy adott azonosítón van rejtett levél, a tartalmát nem.
- A feladó hamisítható.

## Csatolás

### claude.ai

A claude.ai [Connectors oldalán](https://claude.ai/customize/connectors) **Add**, majd **Add custom connector**, és az URL:

```text
https://mailmcp.example.com/mcp
```

Az első használatkor a szerver bejelentkező oldala nyílik meg (jelszó és TOTP).

A `/mcp` cím minden fiókot egy connectorban ad, közös engedélyekkel. Ha fiókonként más engedély kell (például a személyes fióknál mindig kérdezzen, a cégesnél a piszkozatot engedje), vegyél fel a felületen egy-egy végpontot, és add hozzá mindegyiket külön connectorként, beszédes névvel, például „MailMCP Personal”. Az engedélyeket a connector oldalán, eszközönként lehet beállítani. Minden connector külön bejelentkezést kér.

Soha ne lépj be olyan bejelentkező oldalon, amelyet nem te nyitottál meg a Claude-ból: egy idegen link a saját programjának kérhet így hozzáférést.

### Claude Code, egy mappához egy fiók

A mappa gyökerében egy `.mcp.json`:

```json
{
  "mcpServers": {
    "mail": {
      "type": "http",
      "url": "https://mailmcp.example.com/mcp/ceges"
    }
  }
}
```

Az URL a felületen felvett végpont címe (itt egy egyetlen fiókot elérő végpont). Ezen a címen a szerver csak a végpont fiókjait mutatja, és a kiadott token máshol nem érvényes. A fájlban nincs titok, nyugodtan commitolható.

## Lokális futtatás

A hitelesítés lokálisan is be van kapcsolva: minden kliens a szerver bejelentkező oldalán lép be.

Node 26.13 vagy újabb kell. fnm-mel a `fnm use` a `.node-version` fájl alapján választja ki.

1. `cp .env.example .env` (ez a fájl gitignore-olt).
2. `pnpm install`
3. `pnpm cli hash-password`: rejtve kétszer bekéri a bejelentkezési jelszót (legalább 12 karakter), és kiírja a hash-t. Ez kerül a `.env` `MAILMCP_ADMIN_PASSWORD_HASH` sorába.
4. `pnpm cli totp-setup`: az első sor a `MAILMCP_TOTP_SECRET` értéke, a második `otpauth://` sort a Bitwarden vagy egy authenticator app veszi fel.
5. `pnpm cli data-key`: a kiírt érték a `MAILMCP_DATA_KEY`. A kulcs nélkül a mentett jelszavak, a Google-belépések és a mentés is használhatatlan, ezért tarts róla másolatot a mentéstől külön.
6. A `.env`-ben vedd ki a megjegyzésjelet a `MAILMCP_ADMIN_URL=http://127.0.0.1:8788` sor elől.
7. `pnpm dev`. A `.env.example` szerinti `MAILMCP_PUBLIC_URL=http://127.0.0.1:8787` lokálisan jó így.
8. Nyisd meg a `http://127.0.0.1:8788` címet (pontosan ezt, a `localhost` nem jó), lépj be, és vedd fel a fiókokat. Ha Google-lel is be akarsz lépni, előbb végezd el a [Google-bejelentkezés beállítását](#google-bejelentkezés-beállítása).
9. Claude Code-ban: `claude mcp add --transport http mail-local http://127.0.0.1:8787/mcp`, vagy egy végponthoz: `.../mcp/<slug>`. Az első híváskor a Claude Code böngészőben nyitja meg a bejelentkező oldalt.

Ha a `data/` könyvtárban már van adatbázis egy korábbi verzióból, az első indítás megemeli a sémáját, a régit pedig félreteszi: az 1-es sémájút `data/mailmcp-v1.sqlite`, a 2-es sémájút `data/mailmcp-v2.sqlite`, a 3-as sémájút `data/mailmcp-v3.sqlite` néven. A korábbi verzió a megemelt adatbázissal nem indul el, csak a félretett fájllal (a szűrő előtti verzióhoz lásd a [visszaállás lépéseit](#visszaállás-a-szűrő-előtti-verzióra)). Ezért a fájlt addig tartsd meg, amíg vissza akarsz tudni állni.

Tesztlevelet csak a saját címed `+mailmcp-<bármi>` alakjára küldj, soha valódi másik címzettnek.

A belépések a felületen láthatók és kijelentkeztethetők. Parancssorból: `pnpm cli tokens list`, illetve `pnpm cli tokens revoke <id>`; utána az a kliens újra bejelentkezést kér. Az adatbázis a `data/` könyvtárban van (`MAILMCP_DATA_DIR`).

`MAILMCP_DEBUG=1` bekapcsolja az IMAP és SMTP protokoll naplóját a stderr-en (a jelszót és a Google tokent az imapflow és a nodemailer is kitakarja). A napló a levéltartalmat is kiírja, ezért csak lokális hibakereséshez való: a szerver csak akkor indul el vele, ha a `MAILMCP_PUBLIC_URL`, a `MAILMCP_HOST` és a beállított `MAILMCP_ADMIN_URL` is loopback cím. Az induló sor jelzi, hogy be van kapcsolva. Alapértelmezés: `0`.

Fejlesztéshez: `pnpm test` (Docker kell a GreenMail integrációs tesztekhez), `pnpm test:unit` (Docker nélkül), `pnpm format:check`.

### Fiókok átvétele `accounts.yaml`-ból (nem kötelező)

A korábbi verziók fájlból olvasták a fiókokat. A szerver ezt egyszer, induláskor veszi át: `cp accounts.example.yaml accounts.yaml`, töltsd ki, és írd be a `.env`-be fiókonként az alkalmazásjelszót (a változók nevének szabálya a `.env.example` végén van). Minden fiókhoz egy ugyanolyan nevű végpont is készül. Az átvétel után a fájl nem számít, és nem történik meg, ha már vettél fel fiókot vagy végpontot a felületen. Részletek: [admin specifikáció](docs/superpowers/specs/2026-12-26-admin-design.md), D57.

## Google-bejelentkezés beállítása

Nem kötelező. Nélküle minden fiók alkalmazásjelszóval lép be. Egy saját Google Cloud projekt kell hozzá, és a szerveren beállított `MAILMCP_ADMIN_URL`.

1. A [Google Cloud konzolon](https://console.cloud.google.com/) hozz létre egy projektet, és nyisd meg benne a [Google Auth Platform](https://console.cloud.google.com/auth/overview) oldalát. Add meg az app nevét (például MailMCP) és a kapcsolattartó címet.
2. Az **Audience** oldalon a felhasználók típusa **External** legyen. Utána tedd közzé az appot a **Publish app** gombbal, hogy az állapota **In production** legyen. „Testing” állapotban a Google 7 nap után megszünteti a belépést, a közzétett appnál nincs ilyen határidő ([Google-leírás](https://developers.google.com/identity/protocols/oauth2#expiration)).
3. A **Data Access** oldalon vedd fel ezt a három jogosultságot: `openid`, `.../auth/userinfo.email` és `https://mail.google.com/`. A Gmail API-t nem kell bekapcsolnod, a szerver IMAP-on és SMTP-n éri el a leveleket.
4. Ellenőrzést (verification) saját használatra nem kell kérned. Nélküle belépéskor megjelenik a „nem ellenőrzött app” figyelmeztetés, és legfeljebb 100 felhasználó léphet be ([Google-leírás](https://support.google.com/cloud/answer/7454865)).
5. A **Clients** oldalon hozz létre egy **Web application** típusú klienst. Az **Authorized redirect URIs** közé pontosan ezt vedd fel: `<MAILMCP_ADMIN_URL>/google/callback`. Lokálisan ez `http://127.0.0.1:8788/google/callback`. Az admin címnek nem kell az internetről elérhetőnek lennie, mert a böngésződ nyitja meg. A hostnevének viszont nyilvános végződése legyen (például `.com`), a `.lan` végűt a Google nem fogadja el. A módosítás 5 perc és néhány óra között lép életbe, ezért egy friss kliensnél az átirányítási cím hibája magától is elmúlhat.
6. A kliens azonosítóját a `MAILMCP_GOOGLE_CLIENT_ID`, a titkát a `MAILMCP_GOOGLE_CLIENT_SECRET` változóba írd. A teljes titkot a Google csak a létrehozáskor mutatja meg. Mindkét változó kell, csak az egyikkel a szerver nem indul el.
7. Indítsd újra a szervert. A Gmail típusú fiókoknál megjelenik a [Google-bejelentkezés](#a-fiókok-belépési-módja).

Ha nyilvános és lokális szervered is van, mindkettőhöz hozz létre külön klienst ugyanabban a projektben, hogy a lokális gépen ne legyen ott a nyilvános szerver titka.

Ha később másik klienst állítasz be, a Google-fiókok oldalán a „Belépés újra” gombbal újra be kell lépned.

A Google törli azt a klienst, amelyet hat hónapig nem használsz. Előtte 30 nappal levélben szól, és a törlés után még 30 napig vissza lehet állítani ([Google-leírás](https://support.google.com/cloud/answer/15549257)).

## Konténer

A CI a main ág pushaiból image-et épít: `ghcr.io/csiszaralex/mailmcp`, `:latest` és `:sha-<commit>` címkével. Lokálisan: `docker build -t mailmcp .`

- A beállítások ugyanazok a környezeti változók, mint lokálisan (a [fő specifikáció](docs/superpowers/specs/2026-11-22-mailmcp-design.md) „Beállítások” táblája és a `.env.example`). Az image alapértékei: `MAILMCP_HOST=0.0.0.0`, `MAILMCP_DATA_DIR=/data`, `MAILMCP_ACCOUNTS_FILE=/config/accounts.yaml`. A `MAILMCP_PUBLIC_URL` a reverse proxy nyilvános `https://` címe.
- Két port van. A `8787` a nyilvános MCP és OAuth végpontoké. A `8788` (`MAILMCP_ADMIN_PORT`) az admin felületé, és csak beállított `MAILMCP_ADMIN_URL` mellett nyílik meg. **Az admin port soha nem kerülhet nyilvános hostnévre:** saját hostnevet kapjon, amely csak privát hálózatról (például VPN-ről) érhető el. A `MAILMCP_ADMIN_URL` ez a `https://` cím, a hostneve nem lehet azonos a nyilvánoséval.
- Reverse proxy mögött `MAILMCP_BEHIND_PROXY=1` kell, és a proxy a valódi kliens címét adja tovább az `X-Forwarded-For` utolsó elemeként. Az öt hibás belépés utáni tiltás címenként a két porton közös: ha minden kérés a proxy címéről látszik jönni, egy kívülről jövő próbálkozás az adminból is kizár.
- Kötetek: a `/data` named volume (az adatbázis, a mentése és a [szűrő jegyzéke](#a-szűrő-jegyzéke)). Az `accounts.yaml` csak az átvételhez kell, csak olvashatóan a `/config/accounts.yaml` helyre. Utána a csatolást a fájllal együtt vedd ki, különben a Docker könyvtárat hoz létre a helyén.
- A konténer nem root felhasználóval fut, és csak olvasható fájlrendszerrel is működik (`read_only`, tmpfs a `/tmp`-re).
- A healthcheck az image része: `node dist/cli.js health`.
- A CLI a konténerben: `docker compose exec <szolgáltatás> node dist/cli.js tokens list`. A `hash-password`, a `totp-setup` és a `data-key` lokálisan is futtatható (`pnpm cli`). Compose env fájlban az argon2 hash `$` jeleit `$$`-ra kell cserélni.

## Mentés és visszaállítás

A szerver maga ír mentést a `<MAILMCP_DATA_DIR>/backup/mailmcp.sqlite` fájlba (konténerben `/data/backup/mailmcp.sqlite`): induláskor, naponta, és módosítás után egy percen belül. Benne vannak a fiókok (a titkosított jelszóval vagy Google-hozzáféréssel), a végpontok, a szintek és a szűrők. A kliensek bejelentkezései és tokenjei nincsenek benne, és az sem, hogy melyik végpont írt egy piszkozatot. Visszaállítás után ezért a piszkozatokról is a szűrő dönt. Ezt a fájlt vigye el a napi mentés a köteten kívülre, a szervert nem kell hozzá leállítani.

**A `MAILMCP_DATA_KEY` nélkül a mentett jelszavak, a Google-belépések és a mentés is használhatatlan.** A kulcsról a mentéstől elkülönítve tarts másolatot.

Visszaállítás:

1. Állítsd le a szervert.
2. Másold a mentést a `mailmcp.sqlite` helyére az adatkönyvtárban, és töröld mellőle a `mailmcp.sqlite-wal` és a `mailmcp.sqlite-shm` fájlt, ha ott van. A fájlt a szerver felhasználója tudja írni (konténerben uid 1000).
3. Indítsd el a szervert ugyanazzal a `MAILMCP_DATA_KEY` értékkel.
4. Minden kliensben lépj be újra. A mentés óta végzett módosítások elvesznek.

Ha a szerver a visszaállítás előtt már elindult egy hiányzó vagy régi (1-es sémájú) adatbázissal, a korábbi mentést `mailmcp-previous.sqlite` néven találod a `backup/` könyvtárban, és azt másold vissza. Csak a legutóbbi ilyet őrzi meg, ezért ne indítsd el többször, amíg az adatbázis nincs a helyén.

### A szűrő jegyzéke

A `<MAILMCP_DATA_DIR>/filter-index.sqlite` fájlból tudja a keresés, mely leveleket engedi át egy szűrő. Levelenként számokat tárol (a levél sorszámát a mappában, a teljesülő feltételek jeleit, dátumfeltételnél az érkezés idejét), a szerverről, a szabályról és a mappáról pedig csak kivonatot. Cím, tárgy, szöveg és név nincs benne.

Nem kell menteni. Leállított szerver mellett törölhető (a mellette lévő `-wal` és `-shm` fájllal együtt), a szerver újra elkészíti.

### Visszaállás a szűrő előtti verzióra

**A régi verzió nem ismeri a szűrőt: ami eddig rejtve volt, azt ott minden hozzáférő kliens látja.** A visszaállás a `mailmcp-v3.sqlite` fájlra épül, amelyet a szerver a frissítéskor tett félre. Ebben a frissítés előtti állapot van, ezért az azóta végzett módosítások elvesznek. A szűrős verzióban hiába veszel le fiókot egy végpontról a visszaállás előtt, a régi fájllal az is visszajön. A mentés (`backup/mailmcp.sqlite`) újabb sémájú, a régi verzió nem olvassa.

1. Írd fel, melyik fióknak és melyik végpontnak van szűrője.
2. Állítsd le a szervert. Ha később vissza akarsz térni a szűrőkkel, tegyél el egy másolatot a `mailmcp.sqlite` fájlról, a mellette lévő `-wal` fájllal együtt, ha van.
3. Töröld a `mailmcp.sqlite-wal` és a `mailmcp.sqlite-shm` fájlt, majd másold a `mailmcp-v3.sqlite` fájlt a `mailmcp.sqlite` helyére.
4. **Még a szerver indítása előtt** vond vissza az összes bejelentkezést a régi verzió parancsaival: `tokens list`, majd minden aktívra `tokens revoke <id>`. Konténerben, a korábbi `:sha-<commit>` image-re állított szolgáltatással: `docker compose run --rm <szolgáltatás> node dist/cli.js tokens list`.
5. Indítsd el a régi verziót, és lépj be az admin felületre. Klienst még ne léptess be.
6. Zárd el, ami eddig szűrve volt:
   - **Fiókszűrős fiók:** a `/mcp` címről nem vehető le, és a felső határa sem állítható „Nincs” értékre. Töröld a fiókot. Ha meg akarod tartani, vedd le minden végpontról, és a `/mcp` címre egyetlen klienst se léptess be.
   - **Végpontszűrős fiók:** azon a végponton állítsd „Nincs” értékre. A `/mcp` a végpont szűrőjétől függetlenül eddig is látta az egész fiókot.
7. Csak ezután léptesd be újra a klienseket.

## Hogyan működik

- Egyetlen Node folyamat Docker konténerben, reverse proxy mögött, Streamable HTTP transzporttal.
- Minden fiók IMAP-on és SMTP-n érhető el, alkalmazásjelszóval vagy Google-bejelentkezéssel (OAuth). Gmailnél a szerver a Gmail saját IMAP kiterjesztéseit használja, ezért a keresés a megszokott Gmail szintaxissal megy (`from:`, `has:attachment`, `newer_than:7d`).
- A fiókok és a végpontok SQLite adatbázisban vannak, a jelszavak és a Google tokenek titkosítva.
- A szerver levelet nem tárol: a levelek tárgya, címei és szövege nem kerül a lemezre. A saját adatbázisa megjegyzi, melyik végpont írt egy piszkozatot (a piszkozat azonosítójával, nem Gmail fióknál a mappa nevével és a `Message-ID` fejléccel), legfeljebb egy évig. Szűrt fiókhoz a [jegyzék](#a-szűrő-jegyzéke) készül. A szűrőkbe írt szöveget az adatbázis tárolja.
- A Claude kliensek OAuth-tal lépnek be (PKCE, Client ID Metadata Document, erőforráshoz kötött tokenek).

A részletek, a döntések indoklásával együtt, a [fő specifikációban](docs/superpowers/specs/2026-11-22-mailmcp-design.md), az [admin specifikációban](docs/superpowers/specs/2026-12-26-admin-design.md), a [levélszűrő specifikációjában](docs/superpowers/specs/2026-12-27-mail-filter-design.md) és a [Google-bejelentkezés specifikációjában](docs/superpowers/specs/2026-12-27-google-sign-in-design.md) vannak.

## Amit szándékosan nem tud

- **POP3:** a POP3 csak letölti a beérkezett leveleket, nincsenek benne mappák, címkék, jelzők és szerveroldali keresés. Ezek pótlásához saját levélindex kellene, ami nagyjából megduplázná a projektet. Indoklás: a fő specifikáció D3 döntése.
- **Végleges törlés:** a levél legfeljebb a kukába kerül, ahogy a Claude Gmail connectorában is.

A bővítési ötletek a fő specifikáció „Feature requestek” fejezetében vannak.
