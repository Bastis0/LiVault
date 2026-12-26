# LiVault Anwenderhandbuch (0.8.0 / Server 1.10.1)

LiVault verwaltet Ihre Softwarelizenzen: Einträge mit Schlüsseln, Ablaufdaten,
Notizen und Dateianhängen, geschützt durch Anmeldung und Rollen. LiVault ist
freie Software unter der **GNU AGPL 3**: Sie dürfen es nutzen, ändern und weitergeben. Geben Sie es
weiter oder bieten Sie eine geänderte Version im Netz an, gehört der Quelltext unter derselben Lizenz
dazu. Lizenztext: `https://www.gnu.org/licenses/agpl-3.0`

## Die drei Varianten

| Variante | Wo installieren | Daten |
|---|---|---|
| **Web-App** | Server im Heimnetz (Administrator installiert), Aufruf per Browser | Daten auf dem Server |
| **Desktop** (Linux/Windows) | AppImage/.deb bzw. Installer von der Homepage (`mertinkat.de`) | lokal verschlüsselt (SQLCipher; Geräteschlüssel im Systemschlüsselbund) |
| **Android** | ab Android 13, APK von der Homepage (`livault-android-<version>.apk`) | lokal verschlüsselt; DB-Schlüssel im Android-Keystore |

Standalone (ohne Server) arbeiten Desktop/Android standardmäßig — alle
Einträge liegen nur auf diesem Gerät. Verbinden Sie die App mit einem
LiVault-Server, synchronisieren Sie.

## Anmeldung (Web)

- Aufruf `http://<server>:3001`, Benutzername und Kennwort.
- Mit 2FA: danach ein 6-stelliger Code aus der Authenticator-App **oder** ein
  unbenutzter Backup-Code (jeder Backup-Code verfällt nach einmaliger Nutzung).
- Web-Only: Ihr Kennwort liegt nur als Hash auf dem Server; der Server
  begrenzt fehlgeschlagene Anmeldungen (10 Versuche je Benutzer+IP in 15
  Minuten, danach kurze Sperre).

## Eigenständige App verbinden / trennen (Desktop & Android)

1. Einstellungen → Tab **Server**.
2. Server-URL, Benutzername, Kennwort, ggf. 2FA-Code, Gerätename (bleibt pro
   Installation fest; z. B. „Mein Handy").
3. **Verbinden**: die App lädt die vorhandenen Einträge vom Server und pusht
   Ihre lokalen Änderungen (erster Stand beider Welten bleibt erhalten).
   Beim erneuten Verbinden meldet sich die alte Anmeldung am Server ab (Apps ab 0.5.0).
4. **Verbindung trennen** (Apps ab 0.4.0): Die App löscht nach einer Rückfrage alle Einträge vom Gerät, die
   auf dem Server waren, samt Anhängen, auch selbst angelegte. Auf dem Server bleiben sie erhalten. Noch nicht
   synchronisierte Änderungen daran gehen verloren, also vorher synchronisieren. Einträge, die nie auf einem
   Server waren, bleiben auf dem Gerät. Ab App 0.5.0 verschwindet das Gerät dabei auch aus der Liste am Server.
   Ohne Netz klappt das Trennen trotzdem, dann bleibt es dort stehen.
5. **Anderer Server oder anderes Konto**: Auch dabei werden die bisherigen Serverdaten gelöscht. Eine App
   überträgt keine Einträge von einem Server zum anderen.

### Geräte verwalten und Verlust

In der Web-App unter **Einstellungen** → **Geräte** (ab Server 1.6.0) siehst du deine angemeldeten Geräte. Ist eines
verloren, wähle **Entfernen** und ändere dein Kennwort. Sobald das Gerät den Server erreicht, löscht die App dort
alle Serverdaten. Das können Apps ab 0.5.0, ältere werden nur gesperrt.

Die App (ab 0.5.0) löscht die Serverdaten von selbst und zeigt einen Hinweis mit dem Grund, wenn

- das Gerät am Server entfernt oder dein Konto gelöscht wurde,
- sie länger keinen Kontakt zum Server hatte, als der Administrator erlaubt. Vorher versucht sie noch einen Sync.
  Danach lädt sie alles neu, sobald der Server erreichbar ist. Synchronisiere also vor und nach langer Abwesenheit,
  sonst gehen nicht übertragene Änderungen verloren.

Einträge, die nie auf einem Server waren, bleiben erhalten.

## App-Schutz mit Kennwort und Fingerabdruck (Apps ab 0.6.0)

Auf Wunsch fragt die App bei jedem Start nach einem Kennwort. Ohne das Kennwort lassen sich die Einträge auf diesem
Gerät nicht entschlüsseln. Ab Werk ist der Schutz aus.

**Einschalten:** **Einstellungen** → **Sicherheit**, ein App-Kennwort mit mindestens 8 Zeichen zweimal eingeben. Nach dem
ersten Verbinden mit einem Server fragt die App einmal danach. Das App-Kennwort gilt nur auf diesem Gerät, es ist
nicht dein Kennwort am Server. Nimm ein langes, das du sonst nirgends benutzt.

**Kennwort vergessen:** LiVault kann es nicht zurücksetzen. Über **Kennwort vergessen?** löschst du alle Daten auf dem
Gerät und beginnst neu:

- Mit Server verbindest du die App wieder, die Einträge kommen vom Server zurück. Nicht synchronisierte Änderungen
  sind verloren. Entferne das alte Gerät in der Web-App unter **Geräte**.
- Ohne Server hilft nur eine Sicherung. Lege also vorher eine an.

**Wann die App sperrt:** immer beim Start, dazu nach 5 Minuten (Voreinstellung) oder 15 Minuten. Am Computer zählt die
Zeit ohne Eingabe in LiVault, am Handy die Zeit im Hintergrund. Am Handy geht auch **Sofort beim Verlassen der App**.
Mit **Nur beim Start** entfällt die Sperre zwischendurch. **Jetzt sperren** in der Seitenleiste sperrt von Hand. Ein offener
Eintrag bleibt dabei samt deinen Eingaben erhalten.

**Fingerabdruck (Android):** Unter **Sicherheit** zusätzlich einschalten. Das Kennwort funktioniert weiterhin. Hast du es
geändert oder am Gerät einen neuen Finger angelernt, gib einmal das Kennwort ein und schalte den Fingerabdruck neu ein.

**Gut zu wissen:**

- Nach drei falschen Eingaben musst du vor jedem weiteren Versuch warten, höchstens 60 Sekunden.
- Beim Start schützt die Verschlüsselung. Die Sperre zwischendurch verdeckt nur die laufende App. Beende LiVault, wenn
  du ein Gerät aus der Hand gibst.
- Nach dem Einspielen einer Sicherung lädt sich die App neu und fragt noch einmal nach dem Kennwort.
- Gesperrt synchronisiert die App nicht. Das holt sie nach dem Entsperren nach. Wurde das Gerät inzwischen am Server
  entfernt, verschwinden die Einträge dabei.
- Die Android-App-Übersicht zeigt bei eingeschaltetem Schutz keinen Inhalt, sobald du LiVault verlassen hast. Öffnest du
  sie direkt aus LiVault heraus, ist er dort noch zu sehen.
- Eine ältere App-Version kann die Daten nicht öffnen, solange der Schutz an ist. Schalte ihn vorher aus.

## Ansicht und Design

Es gibt zwei Designs:

- **Classic** (Voreinstellung, grün): Die ausgewählte Lizenz steht als Karte neben
  der Liste, in schmalen Fenstern der Desktop-App darunter. Das Muster im Kopf wird
  aus dem Lizenzschlüssel berechnet, jede Lizenz sieht also anders aus.
- **Timeline** (marineblau): Über der Liste steht ein Kalender mit einem Kästchen je
  Tag: vergangen, heute, verbleibend. Seltener gebrauchte Felder und die Anhänge
  liegen unter **Alle Angaben**.

Umschalten:

- **Web:** Seitenleiste → **Einstellungen** → **Mein Konto** → **Design**. Die Wahl gilt für
  dein Konto in jedem Browser.
- **Apps (ab Version 0.3.0):** Einstellungen → Tab **Design**. Die Wahl gilt nur für
  dieses Gerät. Ältere Apps zeigen noch die frühere Ansicht.

**Liste und Leseansicht:**

- Ein Klick zeigt den Eintrag, ein Doppelklick oder **Bearbeiten** öffnet den Dialog. Am
  Handy füllt der Eintrag den Bildschirm, **Zurück zur Liste** führt zurück (in der
  Android-App auch die Zurück-Taste).
- Der Balken **Restlaufzeit** ist bei einem Jahr oder mehr voll. Unter 60 Tagen wird er
  orange. Ohne Ablaufdatum gibt es keinen Balken.
- Ein Klick auf **Name**, **Restlaufzeit** oder **Geändert** im Tabellenkopf
  sortiert die Liste, ein zweiter kehrt die Reihenfolge um. Welche Spalten zu sehen
  sind, hängt von der Breite ab.

## Läuft bald ab und Erinnerungen

- **Läuft bald ab** in der Seitenleiste zeigt alle Einträge, deren „Gültig bis" in den nächsten 60 Tagen liegt, das
  nächste Datum zuerst. Die Zahl daneben sagt, wie viele es sind. Archivierte und gelöschte zählen nicht.
- **Hinweis über der Liste:** Läuft etwas in den nächsten 30 Tagen ab, steht es über der Liste. **Anzeigen** führt zur
  Ansicht, **Ausblenden** schließt den Hinweis. Er kommt wieder, sobald ein weiterer Eintrag unter 30 Tage fällt oder
  einer die letzten 7 Tage erreicht. Das Ausblenden gilt in der Web-App je Browser, in den Apps je Gerät.
- Bei geschlossener App gibt es keine Benachrichtigung. Dafür ist die E-Mail da.

**Erinnerung per E-Mail (nur mit Server ab 1.8.0):** In der Web-App unter **Einstellungen** → **Mein Konto** →
**Persönliche Erinnerung** einschalten. Ab Werk ist sie aus. Unabhängig davon kann der
Administrator ein zentrales Postfach eintragen, das an alle nicht privaten Einträge erinnert.

- **Empfängeradresse:** Pflichtfeld, dorthin gehen die Erinnerungen. Es gilt die Adresse deines Kontos, die ein
  Administrator unter **Benutzer** ändert. Administratoren können hier eine andere eintragen.
- **Vorlauf:** 30 und 7 Tage sind voreingestellt, zur Wahl stehen 90, 60, 30, 14, 7 und 1 Tag. Je Zeitpunkt kommt eine
  Erinnerung. Wird das Datum verlängert, beginnt es von vorn.
- Erinnert wird an eigene Einträge, auf Wunsch auch an geteilte und an solche, die keinem Benutzer gehören.
- Es kommt höchstens eine Mail am Tag, und nur, wenn etwas ansteht. Sie enthält Name, Hersteller und Datum, nie
  Schlüssel, Kennwörter oder 2FA-Daten. Die Uhrzeit legt der Administrator fest.
- Kommen die Mails nicht an, meldet es die Web-App über der Liste.

## Kosten

**Kosten** in der Seitenleiste rechnet zusammen, was in den Einträgen steht:

- **Laufende Kosten** aus Abos, im Monat und im Jahr, dazu nach Kategorie und Hersteller. Abgelaufene und archivierte
  Abos zählen nicht mit.
- **Käufe je Jahr** nach Kaufdatum, auch von archivierten Einträgen.
- Jede Währung steht für sich, es wird nichts umgerechnet.
- **Nicht mitgerechnet** nennt Einträge, denen Preis, Lizenzart oder Zahlweise fehlt. Sie sind in der Summe nicht enthalten.

## Synchronisierung (mit Server verbunden)

- Sobald ein Server eingetragen ist, synchronisiert die App beim Start und
  danach im Rhythmus aus Einstellungen → Tab **Sync**
  (15 Min / 1 h / 4 h / eigener Wert 1–1440 / Aus).
- **Nach jeder Änderung sofort:** Speicherst oder löschst du einen Eintrag oder änderst
  du Anhänge, gleicht die App direkt nach dem Schließen des Dialogs ab, auch wenn der
  Rhythmus auf „Aus" steht. Ist der Server nicht erreichbar, bleibt die Änderung
  vorgemerkt und geht mit dem nächsten Sync hinaus.
- **Knopf „Synchronisieren"** in der Seitenleiste startet jederzeit einen Sync.
  Grün: der letzte Sync hat geklappt. Gelb: der letzte Versuch ist gescheitert.
- **Konflikte** (gleicher Eintrag an zwei Stellen geändert): Die neuere Änderung
  gewinnt. War das die auf dem Server, zeigt „Konflikte anzeigen" deine
  verdrängten Werte neben denen des Servers. Du wählst **Meine Version wieder
  anwenden** oder **Verwerfen**.
- Wurde ein Eintrag auf dem Server gelöscht, während auf dem Gerät noch Anhänge
  auf den Upload warten, bleibt die lokale Kopie als Konflikt erhalten, bis du sie
  mit **Endgültig entfernen** löschst.
- **Entzogene Freigabe:** Der Eintrag verschwindet beim nächsten Sync vom Gerät, auch mit ungesendeten Änderungen.
- **Älterer Server:** Hersteller, Lizenzart, Preis, Zahlweise und „Installiert auf" speichert der Server ab Version 1.7.0.
  Bis dahin bleiben diese Angaben auf dem Gerät, die Seitenleiste weist darauf hin. Nach dem Server-Update gehen sie
  von selbst hinaus.
- Offline gearbeitet? Alles wird lokal geändert und beim nächsten erfolgreichen
  Sync zusammengeführt.

## Einträge anlegen, bearbeiten, löschen

- Unter **Lizenzen** stehen alle aktiven Einträge. Die Suche prüft Name, Hersteller,
  Produkt, Kategorie, Schlüssel, registrierten Namen, Bestellnummer, Geräte und Anmerkungen, im Web wie in den Apps.
- **Filter** über der Liste: Kategorie, Hersteller und Lizenzart, auch zusammen. **Ohne Angabe**
  zeigt Einträge, bei denen das Feld leer ist. Am Handy klappt ein Tipp auf **Filter** die Auswahl auf.
  Fehlt ein Eintrag, zuerst das Suchfeld leeren und **Filter aufheben** wählen.
- Seitenleiste → **Lizenzen** → Knopf **Neue Lizenz**.
  **Speichern** und **Abbrechen** stehen oben im Dialog, Speichern schließt ihn. In den
  Apps steht **Löschen** bewusst getrennt davon ganz unten. Auf dem Handy zeigt die App
  dafür Symbole: Diskette = Speichern, X = Abbrechen, Papierkorb = Löschen.
  Pflicht ist nur der **Name**. Selten Gebrauchtes wie Produkt, Version oder Bestellnummer steht unter **Weitere Angaben**.
- **Lizenzart:** **Kauf** gilt für eine Version, **Abo** läuft weiter, bis du kündigst, **Unbegrenzt** gilt für alle
  Versionen. Beim Abo kommt neben dem Preis die Zahlweise dazu (monatlich, jährlich).
- **Status:** wählbar sind Aktiv und Ausstehend. Ob eine Lizenz abgelaufen ist, erkennt LiVault am Datum **Gültig bis**.
- **Installiert auf:** ein Gerät je Zeile. Mit **Erlaubte Installationen** zeigt der Eintrag dann zum Beispiel „2 von 3".
- **2FA-Code des Herstellerkontos:** Trage bei den Zugangsdaten das **2FA-Geheimnis** ein, das der Hersteller beim
  Einrichten meist unter dem QR-Code anzeigt, oder den ganzen Link, der mit `otpauth://` beginnt. Der Eintrag
  zeigt dann den aktuellen Code zum Kopieren. Die Uhr des Geräts muss stimmen. Wer den Eintrag
  bearbeiten oder den Code sehen darf, hat damit Kennwort und zweiten Faktor zusammen.
- **Mehrere Einträge auf einmal ändern (Web):** Einträge anhaken, dann **Bearbeiten** über der Liste. Hersteller,
  Kategorie und Lizenzart lassen sich gemeinsam setzen. Nur angehakte Felder ändern sich, ein leeres Feld löscht die
  Angabe. Einträge ohne Schreibrecht überspringt LiVault und nennt die Zahl.
- **Anhänge** (PDF, Key-Dateien, Screenshots …): In den Apps schon beim Anlegen
  auswählbar, im Web erst nach dem ersten Speichern (höchstens 50 MB je Datei).
  Bei bestehenden Einträgen gilt Hinzufügen und Entfernen sofort, auch bei **Abbrechen**.
  Laden mit einem Klick auf den Dateinamen in der Leseansicht. Der Desktop fragt
  nach dem Speicherort, Android legt die Datei in Downloads ab.
- **Anhänge auf anderen Geräten:** Nach dem Sync zeigt die App zuerst nur den
  Namen. Die Datei selbst lädt sie beim ersten Öffnen oder Speichern vom Server,
  dafür muss er erreichbar sein.
- **Löschen im Web:** Einträge wandern in den **Papierkorb** (Seitenleiste). Dort
  lassen sie sich wiederherstellen oder endgültig löschen.
- **Löschen in den Apps:** Die Apps haben keinen Papierkorb. Mit Server landet der
  Eintrag nach dem Sync im Papierkorb der Web-App. **Ohne Server ist er endgültig
  weg.**
- **Import, Export:** in der Web-App über der Liste (CSV, Export auch als JSON).
  Die Dateien enthalten Schlüssel und Kennwörter im Klartext. Im CSV-Export steht
  vor Werten, die mit `=`, `+`, `-` oder `@` beginnen, ein `'`; beim Kopieren aus
  der Datei weglassen. Der LiVault-Import entfernt es selbst.
- **Kennwort:** Es ist maskiert, in der Leseansicht wie im Dialog. **Anzeigen** (in der Web-App das Auge)
  blendet es ein, **Kopieren** (Symbol daneben) legt es in die Zwischenablage; aus
  dem maskierten Feld selbst lässt sich nicht kopieren. Das Kennwort bleibt in der
  Zwischenablage, bis du etwas anderes kopierst. In der Web-App liegt das Feld im
  Tab „Zugangsdaten" des Bearbeiten-Dialogs und fehlt, wenn der Administrator
  das Kopieren für dein Konto abgeschaltet hat.
- **Dialoge schließen:** Mit **Schließen** oder dem Kreuz, beim Bearbeiten mit
  **Abbrechen**; in der Android-App auch mit der Zurück-Taste, in der Web-App und am Desktop auch mit einem Klick auf den abgedunkelten Hintergrund
  neben dem Fenster.
  Bei ungespeicherten Änderungen fragen die Apps und die Web-App (ab Server 1.6.0) vorher nach. Wer die Seite im
  Browser neu lädt oder schließt, wird nicht gefragt.
- **Duplikate (Web, Seitenleiste → Duplikate):** zeigt Einträge mit gleichem
  Lizenzschlüssel. Der **Haupteintrag** bleibt, die mit **Übernehmen** markierten
  gehen in ihm auf. Das ändert die Einträge wirklich, also vorher prüfen.
- **Wer darf löschen?** Deine **eigenen** Einträge kannst du immer löschen
  (einzeln oder markiert mehrere auf einmal). Fremde Einträge nur mit dem
  Recht „Lizenzen löschen" aus deiner Gruppe; Administratoren dürfen alles.
  Fehlt das Recht, meldet der Server „Permission denied".

## Sichtbarkeit und Freigaben (nur Web-Server oder Besitzer)

- Jeder Eintrag ist **privat** (nur Besitzer, Administratoren und Personen mit
  Freigabe) oder steht auf **Gruppe**. „Gruppe" heißt hier: **alle Benutzer des
  Servers** sehen ihn, nicht nur eine bestimmte Gruppe.
- Soll nur eine Person oder eine bestimmte Gruppe den Eintrag sehen, lass ihn auf
  „Privat" und nutze **Freigaben**.
- Beim Bearbeiten des Eintrags in der Web-App: Umleger „Privat ↔ Gruppe", Button
  **Freigaben** → Nutzer/Gruppe hinzufügen mit „Ansehen" oder „Bearbeiten",
  Freigaben entfernen. Jede Änderung wird ins Audit-Log geschrieben. Andere
  Geräte erhalten neu Freigegebenes samt Anhängen beim nächsten Sync.
- Badge „Privat" zeigt in der Liste eigene private Einträge.

## 2FA (Server)

- Seitenleiste → **Einstellungen** → **Mein Konto** → 2FA einrichten: QR-Code mit Authenticator-App scannen
  (Google Authenticator, Authy …), 6-stelligen Code bestätigen.
- **Backup-Codes** erzeugen (8 Stück) und sicher aufbewehren — jeder ersetzt
  einmal den Code aus der App und verfällt danach; ein Backup-Code
  gilt auch beim Verbinden der eigenständigen Apps.
- 2FA abschalten löscht die Backup-Codes.

## Sicherung und Wiederherstellung (eigenständige Varianten)

Einstellungen → **Sicherung**. Der Bereich erscheint nur, solange die App mit keinem Server verbunden
ist. Mit Server sichert der Server.

### Automatisch auf ein NAS (Apps ab 0.4.0)

1. **Passphrase** festlegen (mindestens 12 Zeichen) und im Passwortmanager aufbewahren, nicht nur auf
   diesem Gerät. Ohne sie lässt sich keine Kopie einspielen.
2. **Windows-Freigabe (SMB)** und/oder **WebDAV** einschalten und die Angaben eintragen. Der Ordner muss
   auf dem NAS schon vorhanden sein.
3. **Verbindung testen**, dann **Speichern**. Kennt die App das Zertifikat des NAS nicht, zeigt sie bei WebDAV
   dessen Fingerabdruck. Erst vergleichen, dann bestätigen.

- Gesichert wird kurz nach dem Start und eine Minute nach der letzten Änderung, solange die App
  geöffnet ist. „Jetzt sichern" geht jederzeit.
- Jede Kopie ist verschlüsselt und wird nach dem Übertragen zurückgelesen und verglichen.
- Ist das NAS nicht erreichbar, versucht es die App später erneut. Fehlt eine Änderung länger als drei
  Tage auf dem NAS, erscheint ein Hinweis über der Liste.
- Je Gerät bleiben die 7 neuesten Kopien, dazu die jeweils neueste aus 7 Tagen, 4 Wochen und 3 Monaten.
  Mehrere Geräte und auch der LiVault-Server dürfen denselben Ordner benutzen.
- Voraussetzung: SMB ab Version 3.0, WebDAV nur über `https`.

### Datei erstellen

Passphrase (mindestens 8 Zeichen, zweimal) eingeben, „Sicherungsdatei erstellen" wählen und den
Speicherort festlegen. Die Datei heißt `livault-backup-<Datum>.db`. Ohne NAS-Sicherung erinnert die Seite
nach 14 Tagen daran.

### Einspielen, auch auf einem neuen Gerät

1. Quelle wählen: Datei, Windows-Freigabe oder WebDAV. Vom NAS zeigt die App alle Sicherungen, nach
   Gerät geordnet.
2. Sicherung auswählen, Passphrase eingeben, **Prüfen**. Die App nennt die Zahl der Einträge und Anhänge.
3. **Einspielen**. Vorhandene Daten auf dem Gerät werden ersetzt.

- **„Aktuelle Daten vorher sichern"** erzeugt `livault-backup-vorher-<Datum>.db`. Die Passphrase dafür
  erscheint nur einmal, bitte notieren.
- **„Diese Ablage auch für künftige Sicherungen verwenden"** richtet das NAS gleich auf dem neuen Gerät ein.
- Die Sicherung selbst bleibt erhalten und lässt sich erneut einspielen.
- Sicherungen des Servers (`.lvbackup`) lassen sich nur am Server einspielen.

### Einträge von einem Server

Einträge, die einmal mit einem Server synchronisiert wurden, kommen in **keine** Sicherung der App, auch
nicht nach dem Trennen der Verbindung. Ab 0.4.0 löscht das Trennen sie ohnehin, ältere Apps ließen sie stehen. Die App zeigt, wie viele das sind. Beim Einspielen gehen sie auf
diesem Gerät verloren. Auf dem Server bleiben sie erhalten.

**Wichtig:** Ohne Sicherung und ohne Server existieren die Daten genau einmal. Geht das Gerät oder sein
Geräteschlüssel (Schlüsselbund/Keystore) verloren oder vergisst du das App-Kennwort, hilft nur eine Sicherung.

## Versionen

- Web-Ansicht liest unten links „LiVault v<Server-Version>"; die Standalone-Apps
  zeigen ihre Version in der Seitenleiste. Alle Teile sind unter
  **GNU AGPL 3** lizenziert (Versionen bis Server 1.6.3 und Apps 0.6.1: CC BY-NC-SA 4.0).
- **Updates (Linux und Windows):** **Einstellungen → Tab „Update"** öffnen;
  die App sucht sofort und über **„Nach Updates suchen"** erneut. Sie prüft die
  Update-Quelle auf der Homepage, zeigt
  eine neue Version samt Hinweisen an und installiert sie nach Rückfrage
  („Jetzt installieren"). Das Update ist signiert, die App prüft die
  Signatur vor der Installation; deine Daten bleiben erhalten. Meldet die
  Suche einen Fehler, ist die Update-Quelle nicht erreichbar oder liefert
  noch keine Version — dann später erneut prüfen. Antwortet eine Adresse mit einer
  Webseite statt vom LiVault-Server, meldet die App kurz „Der Server hat
  unerwartet geantwortet“ und nennt den HTTP-Status.
  **Linux-AppImage:** Nach dem Update nennt die App die Datei selbst um, wenn
  sie dem Schema `LiVault_<Version>_amd64.AppImage` folgt (aus
  `LiVault_0.2.6_…` wird z. B. `LiVault_0.2.7_…`); die App sagt dir den neuen
  Namen und du startest sie damit neu. Hast du die Datei selbst anders
  genannt, bleibt der Name unverändert. Starter oder Verknüpfungen, die auf
  den alten Dateinamen zeigen, musst du dann anpassen. Das Umbenennen führt
  die App aus, die das Update ausführt; es greift also erst, wenn schon
  0.2.6 oder neuer läuft.
- **Android:** Auch dort gibt es **Einstellungen → Tab „Update"**. Die App
  vergleicht ihre Version mit der Update-Quelle und zeigt bei einer neueren
  Version den **Download-Link der APK** an, mit den Knöpfen **„APK
  herunterladen"** (öffnet den Browser) und **„Link kopieren"**. Die geladene
  APK öffnest du und bestätigst „Installieren"; Android fragt beim ersten Mal,
  ob der Browser Apps installieren darf. Sie wird über die vorhandene
  Installation gelegt, deine Daten bleiben erhalten. Android installiert nicht
  selbst im Hintergrund.
- Ohne Auto-Update geht es weiter von Hand: Release laden, AppImage
  ersetzt die alte Datei bzw. Installer drüber installieren.

## Bekannte Grenzen

- Der Windows-Installer hat kein kostenpflichtiges Zertifikat, daher warnt
  SmartScreen. Android fragt nach der Erlaubnis für „unbekannte Quellen".
- Der Desktop „Speichern unter"-Dialog auf Linux fragt nicht selbst nach
  Überschreiben — die App fragt.
- AppImage braucht FUSE; deb braucht libwebkit2gtk-4.1 + libgtk-3.
- Einmal-Passphrase der „vorher"-Sicherung erscheint nur als Meldung (45 Sekunden).
