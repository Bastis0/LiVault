# LiVault Client Core

Plattformneutraler TypeScript-Kern für den LiVault-Client. Er enthält lokalen Speicherzugriff,
Server-API, Synchronisierung einschließlich Anhängen, Konfliktbehandlung sowie die Verbindung
eines zunächst eigenständigen lokalen Vaults mit einem LiVault-Server.

## Verbindung und Standalone-Übernahme

`connectToServer` registriert eine Installation mit Benutzername, Passwort und optionalem TOTP.
Das Device-Token wird ausschließlich im übergebenen `SecretStore` unter `device_token` abgelegt;
Server-Adresse, Geräte-ID und Benutzer-ID liegen in `sync_state`. Das Passwort wird nicht lokal
gespeichert. Beim ersten anschließenden `SyncEngine.sync()` werden lokale Änderungen normal
hochgeladen und auf dem Server als private Einträge des angemeldeten Kontos angelegt.

Der `deviceName` muss für eine Installation stabil und für jedes Gerät desselben Kontos eindeutig
sein. Der Server ersetzt bei erneutem Registrieren mit demselben Namen das bestehende Token.

`loadServerApi` liefert bei vorhandener Verbindung eine authentifizierte `ServerApi`, andernfalls
`null`. `disconnect` löscht Token und Verbindungs-/Cursorzustand, aber keine Lizenzen oder Anhänge.
`getSyncStatus` liefert Verbindungsadresse, Anzahl dirty Lizenzen/Anhänge, offene Konflikte und den
Zeitpunkt des letzten erfolgreichen Syncs.

Die Plattform stellt `SqlStore`, `SecretStore` und `HttpClient` bereit. Für Tests werden ein
In-Memory-SQLite-Store, ein In-Memory-SecretStore und HTTP zum echten Testserver verwendet.

## Prüfungen

```sh
npm test
npm run typecheck
```

Die Kernprüfungen laufen gegen den echten LiVault-Server als separaten `tsx`-Prozess über HTTP;
zusätzlich gibt es lokale Repository- und Speicherprüfungen.
