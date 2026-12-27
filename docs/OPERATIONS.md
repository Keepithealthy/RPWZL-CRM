# RPWZL CRM — instrukcja dla właściciela

Ten dokument jest dla Ciebie, nie dla programisty. Każdy krok mówi, gdzie kliknąć i po co.
Szczegóły techniczne są w [SPEC.md](SPEC.md), [DATA_MODEL.md](DATA_MODEL.md) i [CONTRACT.md](CONTRACT.md).

Ważne zasady na start:

- Nigdy nie wklejaj nikomu (także Claude) hasła do bazy, „secret key” (`sb_secret_…`) ani haseł użytkowników.
  Aplikacja potrzebuje tylko adresu projektu i klucza publicznego („publishable key”, `sb_publishable_…`).
- Projekt Supabase jest na planie darmowym (Free): baza do 500 MB, **bez kopii zapasowych**, a projekt
  **może usnąć po 7 dniach bez używania** (punkt 7). Dlatego raz w miesiącu pobieraj „Kopię danych CRM” (punkt 6).

## 1. Jednorazowe przygotowanie projektu Supabase

Projekt: `ivrtdxyymdrykphanotk` (region Frankfurt, eu-central-1).

1. **Wyłącz samodzielne zakładanie kont.** Panel Supabase → *Authentication* → *Sign In / Providers* →
   wyłącz „Allow new users to sign up”. Dzięki temu konta zakładasz tylko Ty.
2. **Zostaw logowanie e-mailem i hasłem** (Email provider włączony). Wyłącz „Confirm email”, jeśli zakładasz
   konta ręcznie z zaznaczonym „Auto Confirm User” (punkt 2).
3. **Udostępnij aplikacji tylko schemat `api`.** *Project Settings* → *Data API* → *Exposed schemas*: zostaw
   wyłącznie `api` (usuń `public` i `graphql_public`). Zapisz. Bez tego aplikacja zgłosi błąd połączenia.
   W obecnym projekcie jest to już ustawione w samej bazie (23.12.2026, rola `authenticator`,
   `pgrst.db_schemas = 'api'`). To ustawienie ma pierwszeństwo przed panelem: zmiana listy w panelu nie zadziała,
   dopóki ktoś nie wykona `alter role authenticator reset pgrst.db_schemas; notify pgrst, 'reload config';`.
4. **Adres strony.** *Authentication* → *URL Configuration* → *Site URL*: adres, pod którym będzie działać CRM
   (np. `https://crm.twojafirma.pl`). Dopóki nie ma hostingu, zostaw domyślny.
5. **Zastosowanie struktury bazy (migracje)** robi osoba techniczna komendą `supabase db push` z repozytorium,
   po Twojej zgodzie. Claude nie zmienia produkcyjnej bazy samodzielnie.
6. **Pierwszy właściciel na liście dostępu.** Po migracjach: *SQL Editor* → nowe zapytanie → wklej i uruchom
   (wstaw swój adres e-mail i imię):

   ```sql
   insert into crm.team_member (email, display_name, role) values ('twoj@adres.pl', 'Imię Nazwisko', 'owner');
   ```

## 2. Dodanie użytkownika (np. handlowca)

1. W CRM: *Użytkownicy* → „Dodaj użytkownika”: e-mail, imię i nazwisko, rola (*właściciel* lub *członek
   zespołu*), telefon (pojawi się w szablonach jako `{{opiekun_telefon}}`).
2. Od razu potem (nie zostawiaj samego wpisu z punktu 1 na później) w panelu Supabase: *Authentication* → *Users*
   → „Add user” → „Create new user”: ten sam e-mail, hasło (min. 12 znaków), zaznacz „Auto Confirm User”. CRM łączy
   konto z wpisem po adresie e-mail przy pierwszym logowaniu.
3. Przekaż hasło tej osobie osobnym kanałem (np. SMS-em, nie w tym samym e-mailu co adres CRM).

Odebranie dostępu: *Użytkownicy* → odznacz „aktywny” (działa od razu), a potem **zawsze** usuń konto tej osoby
w panelu Supabase (*Authentication* → *Users* → użytkownik → „Delete user”), żeby jej konto logowania nie mogło
później przejąć nowego adresu dodanego do CRM. Zmiana hasła: *Authentication* → *Users* → użytkownik → „Reset password” albo ustaw nowe hasło.
Ostatniego właściciela nie da się usunąć ani zdegradować.

## 3. Comiesięczne odświeżenie danych z rejestru

1. Pobierz aktualne pliki ZIP z rejestru RPWDL w formacie JSON (9 plików, po jednym na rejestr). Nie rozpakowuj ich.
2. W CRM: *Import* → zaznacz wszystkie pliki ZIP naraz (albo je przeciągnij). Najlepiej w Google Chrome na komputerze.
   CRM porówna je z bazą i pokaże „Co się zmieni”: nowe wpisy, zmienione kontakty, wpisy, które zniknęły z rejestru.
   Pliki nie są nigdzie wysyłane w całości — tylko zmiany.
3. Przeczytaj podsumowanie. CRM pisze w nim, których rejestrów nie wczytano (ich wpisy zostają bez zmian) i które pliki
   pominął (np. wersję CSV albo drugi plik z tym samym rejestrem).
4. Jeśli pojawi się ostrzeżenie do zaznaczenia (np. „ponad 10% wpisów zniknęło”), sprawdź, czy pobrane pliki są kompletne.
5. Kliknij „Zatwierdź import” na dole podsumowania. Dopiero wtedy CRM zapisuje dane w bazie; wcześniej ani *Leady*, ani
   *Walidacja* nie pokażą niczego z nowych plików. Pierwszy import całego rejestru trwa ok. 15 minut. Kolejne importy wysyłają tylko zmiany i trwają krócej.
   W tym czasie możesz korzystać z innych ekranów CRM, ale nie zamykaj ani nie odświeżaj tej karty i nie usypiaj
   komputera. Pasek u góry pokazuje postęp i prowadzi z powrotem do importu.
6. Jeśli import zatrzyma się z komunikatem, że baza odrzuciła dane z pliku albo że słownik wartości rejestru jest
   pełny, ponowienie z tymi samymi plikami nie pomoże: dane sprzed importu są nienaruszone, przekaż komunikat osobie
   technicznej. Zajętość słownika (zwykle ok. 3,5 tys. z 32 767) widać w *Ustawieniach* → „Miejsce w bazie”.

Narzędzie RPWDL (`rpwdl-leadfilter.html`) nie jest już do tego potrzebne. CRM nadal przyjmuje zapisany w nim plik
`rpwdl-index-RRRR-MM-DD.json.gz`.

Import **nigdy** nie zmienia statusów, notatek, zadań, opiekunów, tagów, oznaczeń „nie kontaktować” ani decyzji
walidacji. Wpisy, które zniknęły z rejestru, zostają w CRM z oznaczeniem „zniknął z rejestru”.

## 4. Eksport leadów (tylko właściciel)

*Leady* → ustaw filtry albo wybierz widok (np. „POZ”) → zaznacz wiersze lub „Zaznacz wszystkie” → „Eksport…”.

- **CSV (Excel)** — do arkusza. Separator `;` i polskie znaki działają w polskim Excelu.
- **Customer.io (People CSV)** — gotowy do importu w Customer.io (*People* → *Import* → *CSV*). Kolumna `id`
  jest stała dla każdego wpisu, więc ponowny import aktualizuje te same osoby zamiast tworzyć duplikaty.
  Leady bez e-maila i oznaczone „nie kontaktować” są domyślnie pomijane — okno pokazuje ile.

Każdy eksport jest zapisywany w dzienniku (kto, kiedy, ile wierszy), ale same dane nie są przechowywane. Eksport
całego rejestru (ok. 264 tys. wpisów) trwa 2–3 minuty.

Uwaga o zaufaniu: członek zespołu nie ma przycisku eksportu, ale widzi w CRM dane kontaktowe wszystkich wpisów
(tak działa praca z leadami) i technicznie mógłby je spisać strona po stronie. CRM tego nie rejestruje — dawaj
dostęp tylko zaufanym osobom i odbieraj go od razu po zakończeniu współpracy (punkt 2).

## 5. Miejsce w bazie (limit 500 MB)

*Ustawienia* → „Miejsce w bazie” pokazuje zajętość. Spodziewane (zmierzone na prawdziwym rejestrze): ok. 255–280 MB
po pierwszym imporcie, ok. 375–400 MB po dwóch latach pracy (górna granica jest tuż pod progiem ostrzeżenia 400 MB). Gdyby trzeba było zejść niżej, najprostsze jest
skrócenie historii zmian rejestru w *Ustawieniach* z 24 do 12 odświeżeń (ok. 7 MB mniej). Powyżej 400 MB CRM ostrzega, powyżej 450 MB blokuje import. Po przekroczeniu 500 MB
Supabase przełącza bazę w tryb „tylko do odczytu” — wtedy: przejście na plan Pro (ok. 25 USD/mies.) albo
zmniejszenie danych (krótsza historia zmian rejestru w *Ustawieniach*).

## 6. Kopia danych CRM (co miesiąc!)

Plan darmowy nie robi kopii zapasowych. *Ustawienia* → „Pobierz kopię danych CRM” zapisuje plik
`crm-kopia-RRRR-MM-DD.json.gz` ze wszystkim, co wpisał zespół (statusy, notatki, historia kontaktów, zadania,
szablony, listy, decyzje walidacji, użytkownicy). Danych z rejestru w nim nie ma — te odtwarzasz z plików ZIP rejestru.
Plik zawiera dane osobowe: przechowuj go na firmowym dysku, nie wysyłaj e-mailem.

## 7. Projekt uśpiony („paused”) i odtwarzanie

- Po 7 dniach bez używania Supabase usypia darmowy projekt; CRM wtedy się nie łączy. Wejdź do panelu Supabase,
  otwórz projekt i kliknij „Restore project”. Po kilku minutach CRM działa jak wcześniej (dane zostają).
  CRM na Vercelu sam odpytuje bazę co 4 godziny, żeby temu zapobiec. Supabase nie daje na to gwarancji (daje ją
  tylko płatny plan), więc gdy przyjdzie e-mail z ostrzeżeniem o uśpieniu, otwórz projekt w panelu Supabase.
  Sprawdzenie: Vercel → projekt → *Observability* → *Schedules* → `keepalive`. Na innym hostingu to nie działa.
- Jeśli projekt zostałby utracony: osoba techniczna zakłada nowy projekt i stosuje migracje (punkt 1), Ty
  dodajesz siebie jako właściciela, importujesz pliki z rejestru (punkt 3), a potem *Ustawienia* →
  „Przywróć z kopii…” i wskazujesz ostatni plik `crm-kopia-…`. Stracisz tylko zmiany od daty tej kopii.
  Osoby z kopii wracają jako *członkowie zespołu* (kopia nigdy nie nadaje roli właściciela); innym właścicielom
  nadaj tę rolę ponownie w *Użytkownicy*.

## 8. Hosting aplikacji

Aplikacja to zestaw statycznych plików (folder `app/dist` po zbudowaniu). Można ją umieścić na dowolnym
hostingu statycznym; w repozytorium są gotowe ustawienia dla Vercel (`app/vercel.json`) oraz dla Netlify /
Cloudflare Pages (`app/public/_redirects`). Uwaga: darmowy plan Vercel „Hobby” zabrania użytku komercyjnego —
dla firmy potrzebny jest plan Pro albo inny hosting. W ustawieniach hostingu trzeba podać dwie wartości
publiczne: `VITE_SUPABASE_URL` i `VITE_SUPABASE_PUBLISHABLE_KEY` (panel Supabase → *Project Settings* → *API*).
Po ustaleniu adresu strony wpisz go w Supabase jako *Site URL* (punkt 1.4).

## 9. Sprawdzanie walidacji z Claude

**Jednorazowo: klucz.** Bez niego przycisk pokaże komunikat „Brakuje klucza Claude”.

1. Wejdź na platform.claude.com i załóż konto (to osobne konto od claude.ai).
2. W ustawieniach płatności doładuj np. 25 USD i ustaw miesięczny limit wydatków.
3. W sekcji *API Keys* utwórz klucz i skopiuj go. Nie wysyłaj go nikomu, także na czacie.
4. W Vercel otwórz projekt *rpwzl-crm* → *Settings* → *Environment Variables* i dodaj zmienną `RPWZL_CRM_CLAUDE_API_KEY`: wklej klucz,
   zaznacz *Production* i *Sensitive*, zapisz. Zmienna zacznie działać po następnym wdrożeniu aplikacji.

**Wybór modelu i zasad.** *Ustawienia* → *Claude*. Wybierasz model, dokładność i wielkość próby, możesz dopisać własne zasady i zobaczyć całą
instrukcję. Na początku ustawiony jest Opus 5.6 ze średnią dokładnością. W tabeli „Historia ocen” widzisz koszt i zgodność z
waszymi decyzjami. Żeby porównać modele: zmień model, zapisz, kliknij „Powtórz” przy wcześniejszej próbie. Zmiana modelu,
dokładności albo zasad wyłącza automatyczne zatwierdzanie, dopóki nie włączysz go ponownie.

**Praca.** Na ekranie *Walidacja* kliknij „Zrób próbę na 200 pozycjach”. Wyniki przychodzą zwykle w ciągu godziny; w tym czasie
możesz zamknąć stronę. Próba niczego nie zatwierdza. Przejrzyj kilkadziesiąt ocenionych pozycji i zdecyduj o nich
samodzielnie: tabela „Co Claude może zatwierdzać sam” pokaże, jak często się zgadzacie. Potem wybierz próg pewności i kliknij
„Oceń pozostałe”. Decyzje Claude znajdziesz po wybraniu „Ocena Claude: Zdecydowane przez Claude”; każdą można cofnąć.

Claude dostaje dane z rejestru (nazwy, adresy, NIP-y, kontakty), nie dostaje waszych notatek ani statusów. Anthropic
przechowuje je do 30 dni. Koszt widać w panelu.

## 10. Clawbot

Clawbot (program OpenClaw na Twoim komputerze albo serwerze) pracuje w CRM na własnym koncie. Kolejność:

**A. Konto bota**

1. *Użytkownicy* → *Dodaj użytkownika*: adres e-mail dla bota, nazwa „Clawbot”, rola *bot*.
2. W Supabase: *Authentication* → *Users* → *Add user* → *Create new user*: ten sam adres, długie hasło, zaznacz *Auto Confirm User*.
   Nie używaj hasła, które masz gdzie indziej.

**B. Ustawienia.** *Ustawienia* → *Clawbot*: wybierz listę leadów, wpisz zasady (co sprzedajecie, jakim tonem, jakie ceny może podać, kiedy oddać
rozmowę człowiekowi), podpis i limity, zapisz, a na końcu kliknij „Włącz Clawbota”. Na początek najlepsza jest krótka lista, np. 20 leadów.

**C. Podłączenie OpenClaw.** *Ustawienia* → *Clawbot* → „Jak podłączyć Clawbota”: strona ułoży linię z hasłem i polecenie do skopiowania.

**D. Skrzynka Google** (potrzebna do wysyłania i odbierania e-maili; bez niej szkice wysyłasz ze swojej poczty)

1. W panelu administratora Google Workspace utwórz osobną skrzynkę, np. dla działu handlowego.
2. Na console.cloud.google.com zaloguj się na konto firmowe i utwórz projekt, np. „RPWZL CRM”.
3. *APIs & Services* → *Library* → *Gmail API* → *Enable*.
4. *Google Auth Platform*: podaj nazwę aplikacji i adres kontaktowy, a w *Audience* wybierz *Internal*. Dzięki temu Google nie wymaga weryfikacji aplikacji.
5. *Clients* → *Create client* → *Web application*. W *Authorized redirect URIs* wpisz dokładnie `https://rpwzl-crm.vercel.app/ustawienia`.
6. W Vercel (projekt *rpwzl-crm* → *Settings* → *Environment Variables*) dodaj `RPWZL_CRM_GOOGLE_CLIENT_ID` i `RPWZL_CRM_GOOGLE_CLIENT_SECRET` z wartościami od Google;
   zaznacz *Production*, a przy drugiej także *Sensitive*. Potem trzeba wdrożyć aplikację ponownie.
7. *Ustawienia* → *Clawbot* → „Połącz skrzynkę Google”. Zaloguj się na skrzynkę z punktu 1 i zgódź się na wysyłanie i czytanie wiadomości.

**Codzienna praca.** Ekran *Clawbot*: zatwierdzasz albo odrzucasz szkice (powód odrzucenia bot przeczyta), widzisz odpowiedzi leadów i dziennik.
Pierwszy e-mail do leada zawsze czeka na człowieka; w trwającej rozmowie bot odpowiada sam, w ustawionych godzinach i limitach.
SMS-y wysyłasz ze swojego telefonu.

**Gdy coś idzie źle.** „Wyłącz Clawbota” w Ustawieniach działa od razu. Jeśli hasło bota wyciekło, zmień je w Supabase i wyłącz bota na godzinę: tyle
może jeszcze działać stare logowanie. Lead może próbować namówić bota do czegoś treścią e-maila; dlatego bot widzi tylko swoją listę, a limity są
po stronie CRM. Cen i obietnic nie sprawdzi nikt poza Tobą: wpisz je jasno w zasadach.

Kopia danych CRM nie zawiera konta bota, jego ustawień, szkiców ani skrzynki. Po odtworzeniu bazy powtórz A, B i punkt 7.

## 11. Sprzedaż: plan kontaktu i lejek

1. *Szablony*: przygotuj wiadomości i skrypt rozmowy, osobne dla każdej grupy leadów, jeśli mają brzmieć inaczej.
2. *Ustawienia* → *Plan kontaktu*: ustaw kroki (e-mail, SMS, telefon), odstępy w dniach roboczych i szablon dla każdej grupy. Jeśli zmienisz nazwę szablonu,
   wybierz go tu ponownie.
3. *Leady*: zaznacz leady → „Rozpocznij plan kontaktu…”. Podaj pierwszy dzień i ilu leadów zaczynać dziennie.
4. *Dziś*: codziennie od góry. Najpierw odpowiedzi, potem kroki planu. Nic nie wychodzi samo z planu; e-maile może przygotować Clawbot, telefony są dla ludzi.
5. Po kontakcie zapisz wynik. Od niego zależy następny krok: odpowiedź, rozmowa, odmowa lub zmiana statusu zatrzymuje plan, nieodebrany telefon wraca następnego dnia.
6. Na karcie, w zakładce *Sprzedaż*, zapisuj potrzeby i ofertę. Kwot Clawbot nie widzi.
7. *Lejek*: raz w tygodniu sprawdź „Stoją w miejscu” i które szablony dostają odpowiedzi.

## 12. Opcja na przyszłość: sprawdzanie NIP w „Białej liście” MF

Nie jest wbudowane. Rządowe API pozwala sprawdzić, czy NIP jest czynnym podatnikiem VAT i jaka jest oficjalna
nazwa, ale ma dzienny limit (wg źródeł nieoficjalnych ok. 3 000 NIP-ów dziennie), więc nadaje się do sprawdzania
wybranych segmentów, nie całego rejestru. Opis w SPEC.md, punkt 6.9.
