# Optymalizacja ruchu przez internet

Lista pomysłów do sprawdzenia. Nie wiadomo jeszcze, który pomoże najbardziej. Każdy punkt da się zrobić osobno, na osobnej gałęzi, i porównać pomiarem z sekcji „Jak mierzyć”.

## Problem

Na produkcji (`https://bomb-it.pages.dev` → Cloudflare Pages Function `/ws` → EC2 `56.228.137.156:8787`, region `eu-north-1`) postać co jakiś czas miga, zacina się, a sterowanie bywa opóźnione. Lokalnie (`ws://127.0.0.1:8787`) wszystko jest płynne.

Przyczyna: klient nie przewiduje ruchu. Wysyła kierunek, czeka na tick serwera (co 50 ms), potem na snapshot wracający przez sieć. Dopiero wtedy `ActorSprite` dostaje nowe `left` / `top` i uruchamia przejście CSS o długości `moveIntervalMs` (300 ms). Lokalnie opóźnienie wynosi około 1 ms, więc tego nie widać.

Pomiary z 21.12.2026 (Polska → produkcja):

| Pomiar | Wynik |
|---|---|
| Ping WebSocket przez Cloudflare | zwykle 45–60 ms, skoki do 140 ms |
| Ping WebSocket bezpośrednio do EC2 | zwykle 40–45 ms, skoki do 172 ms |
| Rytm ticków na serwerze (`serverNow`) | równo 50 ms, serwer nie gubi ticków |
| Snapshot spóźniony względem zegara serwera | +77 ms, +121 ms (w przeglądarce); do +238 ms (bezpośrednio do EC2) |
| Dwa snapshoty przychodzące naraz | odstęp 0–1 ms |
| Od wysłania kierunku do zmiany pozycji w snapshocie | 45–90 ms |
| Rozmiar snapshotu | ok. 4,7 KB JSON, przy każdej zmianie stanu |

Wniosek: serwer jest zdrowy. Kłopot to opóźnienie i nierówne dostarczanie snapshotów (jitter) w połączeniu z animacją, która startuje dokładnie w chwili przyjścia snapshotu.

Uwaga do sprawdzenia przy okazji: w przeglądarce testowej licznik FPS spadał chwilami do 3–23, a potem wracał do 165. Mogło to wynikać z karty w tle. Warto potwierdzić FPS na zwykłej przeglądarce gracza, bo spadki klatek dają podobny objaw.

## Repozytoria

- `bomb-it` — frontend (Next.js, Cloudflare Pages, proxy `functions/ws.js`).
- `bomb-it-backend` — serwer gry (`server.js`, `game/`), deploy na EC2 przez `scripts/deploy-aws.sh`.

## Pomysły

Skala złożoności: **niska** (do kilkudziesięciu linii, jedno miejsce), **średnia** (kilka plików, nowa logika), **wysoka** (zmiana modelu synchronizacji albo infrastruktury).

### 1. Odrzucanie starych i scalanie snapshotów na kliencie

**Gdzie:** frontend (`src/app/useRoom.js`).
**Złożoność:** niska.
**AWS:** nie.

Dziś każdy snapshot robi `setSnapshot` i `setClock`. Gdy dwa przyjdą w jednej paczce, React może pokazać oba po kolei albo przeskoczyć kratkę. Zmiana:

- ignorować snapshot, którego `serverNow` jest mniejszy lub równy ostatniemu,
- trzymać ostatni snapshot w `ref` i przekazywać go do stanu Reacta raz na klatkę (`requestAnimationFrame`).

Oczekiwany efekt: mniej mignięć przy paczkach snapshotów. Nie zmniejsza opóźnienia sterowania.

### 2. Animacja liczona od czasu serwera, nie od chwili odbioru

**Gdzie:** frontend (`ActorSprite.js`, `useWalkAnimation.js`), opcjonalnie backend (`game/snapshot.js`).
**Złożoność:** niska–średnia.
**AWS:** nie.

Przejście CSS startuje, gdy snapshot dotrze. Spóźniony snapshot oznacza, że postać stoi, a potem nadrabia. Zamiast tego:

- backend dokłada do aktora `movedAt` (czas serwera ostatniego kroku) — mała zmiana w `step.js` i `snapshot.js`,
- frontend liczy, ile kroku już minęło (`zegarSerwera - movedAt`), i startuje animację z właściwej fazy (ujemny `transition-delay` albo własna interpolacja w `requestAnimationFrame`).

Oczekiwany efekt: postać nie „staje” po spóźnionym snapshocie. Opóźnienie sterowania zostaje.

### 3. Bufor interpolacji (render z małym opóźnieniem)

**Gdzie:** frontend (nowy hook do pozycji, `ActorSprite.js`).
**Złożoność:** średnia.
**AWS:** nie.

Klasyczne podejście z gier sieciowych: klient trzyma kilka ostatnich snapshotów i rysuje stan sprzed około 100 ms, interpolując pozycję między dwoma znanymi stanami. Jitter do około 100 ms przestaje być widoczny.

Koszt: wszystko na ekranie jest o około 100 ms „w przeszłości”. Dla innych graczy i botów to dobre rozwiązanie. Dla własnej postaci zwiększa odczuwalne opóźnienie, więc najlepiej łączyć z punktem 4.

### 4. Przewidywanie ruchu własnej postaci

**Gdzie:** frontend (`useRoom.js`, `usePlayerControls.js`, `ActorSprite.js`, wspólna logika kolizji); backend tylko jeśli trzeba wysłać dodatkowe pola.
**Złożoność:** wysoka.
**AWS:** nie.

Klient rusza własną postać od razu po naciśnięciu klawisza, a snapshot serwera tylko koryguje pozycję, gdy się różni. Wymaga:

- znajomości ścian, bomb i ramki po stronie klienta (są w snapshocie),
- kopii reguły `isPlayerStepBlocked` i tempa kroku (`moveIntervalMs`) we froncie,
- numeru `seq` ostatniego przetworzonego wejścia w snapshocie (backend: `lastSeq` per gracz), żeby wiedzieć, które przewidziane kroki serwer już potwierdził,
- łagodnej korekty, gdy serwer się nie zgodzi (ściana wyrosła, bomba, zamrożenie, spowolnienie na „mess”).

Oczekiwany efekt: największy na odczuwalne opóźnienie sterowania. Zmienia założenie z `PLAN-SERWER.md` („klient nie przewiduje ruchu”) i najłatwiej w nim o błędy.

### 5. Przetwarzanie ruchu od razu po wiadomości, nie na następnym ticku

**Gdzie:** backend (`server.js`, ewentualnie `step.js`).
**Złożoność:** niska–średnia.
**AWS:** nie (wymaga redeployu, który robi push na `main`).

Dziś `onInput` tylko zapisuje kierunek, a krok zapada przy najbliższym ticku (0–50 ms później). Opcje:

- po `input` od razu wywołać krok tego gracza (gdy `now >= nextMoveAt`) i rozesłać snapshot,
- albo skrócić `GAME_TICK_MS` z 50 do 25 ms (prostsze, ale podwaja ruch sieciowy i pracę CPU).

Oczekiwany efekt: średnio około 25 ms mniej opóźnienia. Nie usuwa jittera.

### 6. Bezpośrednie `wss://` do EC2, bez Pages Function

**Gdzie:** AWS (security group, certyfikat), backend (`scripts/deploy-aws.sh` — instalacja Caddy albo TLS w Node), frontend (`src/app/net.js`, `scripts/frontend.js`, usunięcie `functions/ws.js`).
**Złożoność:** średnia.
**AWS:** tak.

Każda wiadomość przechodzi dziś przez Cloudflare Pages Function, która nie jest przeznaczona do długich WebSocketów. Plan z `bomb-it/HOSTING.md` zakładał Caddy na 443 z certyfikatem Let's Encrypt i bezpośrednie połączenie. Kroki:

- nazwa dla Elastic IP (własna domena z rekordem DNS „tylko DNS” albo `56.228.137.156.nip.io` / `sslip.io`),
- Caddy w user data w `deploy-aws.sh`, reverse proxy `:443` → `127.0.0.1:8787`,
- security group: otworzyć 80 i 443, docelowo zamknąć 8787 dla świata,
- frontend łączy się z `wss://<nazwa>` zamiast `wss://bomb-it.pages.dev/ws`.

Uwaga: przy każdym deployu powstaje nowa instancja. Caddy musi wtedy od nowa pobrać certyfikat, a Let's Encrypt ma limity wystawień na nazwę. Przy częstych pushach warto trzymać certyfikat poza instancją albo użyć własnej domeny.

Oczekiwany efekt: mniej jednego pośrednika. Pomiary nie rozstrzygają, czy to pomoże. Bezpośrednie połączenie z EC2 miało niższy ping, ale w jednej z prób większy jitter niż połączenie przez Cloudflare. Trzeba zmierzyć na dłuższej próbie.

### 7. Cloudflare Worker albo proxowany rekord DNS zamiast Pages Function

**Gdzie:** konfiguracja Cloudflare, frontend (`net.js`, `functions/ws.js`).
**Złożoność:** niska–średnia.
**AWS:** nie, poza ewentualną zmianą portu w security group.

Tańsza wersja punktu 6: zostawić Cloudflare przed serwerem, ale jako zwykłe proxy DNS (pomarańczowa chmurka) na port, który Cloudflare obsługuje (np. 8080 albo 80 z przekierowaniem w serwerze), albo jako dedykowany Worker z `WebSocketPair`. Wymaga domeny w Cloudflare dla wariantu DNS.

Oczekiwany efekt: niepewny. Do porównania pomiarem z obecnym proxy i z punktem 6.

### 8. Region bliżej graczy i mocniejsza instancja

**Gdzie:** AWS, backend (`scripts/deploy-aws.sh`: `REGION`, `AMI_ID`, `SUBNET_ID`, `SG_ID`, `INSTANCE_TYPE`), polityka IAM w `scripts/aws-github-policy.json`, nowy Elastic IP i nowe IP w buildzie frontendu.
**Złożoność:** średnia (głównie konfiguracja).
**AWS:** tak.

- `eu-central-1` (Frankfurt) zamiast `eu-north-1` (Sztokholm) dla graczy w Polsce może zejść z około 40 ms do około 20–30 ms pingu.
- `t3.micro` ma kredyty CPU. Po ich wyczerpaniu tick może zwalniać. W pomiarach to nie wystąpiło, ale przy kilku pokojach może. Opcja: `t3.small` albo tryb `unlimited`.

Oczekiwany efekt: mniejsze opóźnienie bazowe. Nie usuwa jittera i nie zastąpi punktów 2–4.

### 9. Mniejsze snapshoty

**Gdzie:** backend (`server.js`, `game/snapshot.js`), frontend (`useRoom.js`).
**Złożoność:** średnia.
**AWS:** nie.

Każdy snapshot wysyła całą planszę (ściany, ustawienia pokoju, statystyki). Można wysyłać ściany i ustawienia tylko przy zmianie, a w zwykłym ticku same pozycje i obiekty dynamiczne. Przy okazji: `tick()` w `server.js` porównuje cały stan przez dwa `JSON.stringify` na każdy tick.

Oczekiwany efekt: mały przy 4,7 KB i jednym graczu. Ma znaczenie przy słabym łączu (telefon) i przy wielu pokojach.

### 10. Pomiar jittera w grze

**Gdzie:** frontend (`useRoom.js`, `PerfMeter.js`).
**Złożoność:** niska.
**AWS:** nie.

Rozszerzyć licznik `Ping / FPS` o jitter snapshotów (różnica odstępu przyjścia i odstępu `serverNow`) i liczbę spóźnionych snapshotów. Warto zrobić najpierw, bo daje wspólną miarę do porównania wszystkich pozostałych prób na prawdziwym łączu gracza.

## Podsumowanie

| # | Pomysł | Frontend | Backend | AWS / Cloudflare | Złożoność | Na co działa |
|---|---|---|---|---|---|---|
| 1 | Odrzucanie i scalanie snapshotów | tak | — | — | niska | mignięcia |
| 2 | Animacja od czasu serwera | tak | małe | — | niska–średnia | zacięcia |
| 3 | Bufor interpolacji | tak | — | — | średnia | jitter |
| 4 | Przewidywanie własnego ruchu | tak | małe | — | wysoka | opóźnienie sterowania |
| 5 | Krok od razu po wejściu / krótszy tick | — | tak | redeploy | niska–średnia | opóźnienie (~25 ms) |
| 6 | Bezpośrednie `wss` do EC2 | tak | tak (deploy) | tak | średnia | opóźnienie, może jitter |
| 7 | Worker / proxy DNS zamiast Pages Function | tak | — | Cloudflare | niska–średnia | może jitter |
| 8 | Bliższy region, mocniejsza instancja | build | tak (deploy) | tak | średnia | opóźnienie bazowe |
| 9 | Mniejsze snapshoty | tak | tak | — | średnia | słabe łącza, skala |
| 10 | Pomiar jittera w grze | tak | — | — | niska | diagnostyka |

Pomysły się nie wykluczają. Sensowne zestawy do równoległych prób dla agentów:

- **A — tylko frontend, szybko:** 10 + 1 + 2.
- **B — płynność cudzych postaci:** 10 + 3.
- **C — responsywność sterowania:** 10 + 4 (+ 5 po stronie serwera).
- **D — sieć i infrastruktura:** 6 albo 7, osobno 8, porównane tym samym pomiarem.

## Jak mierzyć

Każda próba powinna podać te same liczby, przed zmianą i po niej, na produkcji albo na serwerze z podobnym pingiem (nie na `localhost`):

- ping: średnia, p95, maksimum,
- jitter snapshotów: różnica odstępu przyjścia i odstępu `serverNow`, p95 i maksimum,
- liczba snapshotów spóźnionych o więcej niż 40 ms i 80 ms na minutę,
- czas od naciśnięcia klawisza do widocznego ruchu postaci,
- FPS w trakcie ruchu,
- subiektywnie: czy postać miga albo staje przy ciągłym trzymaniu kierunku.

Do lokalnych prób bez internetu można sztucznie dodać opóźnienie i jitter (np. proxy WebSocket z losowym opóźnieniem 40–150 ms przed `127.0.0.1:8787`). Wtedy objaw z produkcji da się odtworzyć bez deployu.
