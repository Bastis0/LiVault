# Design-System LiVault

Zwei wählbare Designs mit denselben Bausteinen. Verbindliche Farbwerte: `app/src/shared/themes.css`.

| | Classic (Standard) | Timeline |
|---|---|---|
| Idee | Lizenz als Wertpapier | Jahr als Kalender |
| Markenfarbe | Tannengrün `#0E6B4D` | Blau `#1450C4` |
| Seitenleiste | hell `#F1F5F3` | Marineblau `#0F2742` |
| Schrift | Instrument Sans | Albert Sans |
| Details | neben der Liste | über der Liste |
| Blickfang | Rosette und Webmuster aus dem Schlüssel | ein Kästchen je Tag |

## Regeln

- Ein Blickfang je Ansicht, alles andere ruhig: weiße Flächen, feine Linien, keine Verläufe, kein Glow,
  keine Emoji, keine Beschriftung in Großbuchstaben.
- Restlaufzeit immer als Balken **und** Text. Orange unter 60 Tagen, Rot bei abgelaufen, sonst Markenfarbe.
  Voller Balken = ein Jahr oder mehr.
- Fehlt das Ablaufdatum, heißt es „Kein Ablaufdatum", nicht „unbefristet": Bekannt ist nur, dass das Datum fehlt.
- Fließtext mindestens 14 px, Kontrast mindestens 4,5:1, sichtbarer Tastaturfokus. Bedienflächen am Handy
  möglichst 44 px hoch.
- Beim Bearbeiten stehen Abbrechen und Speichern oben rechts, Speichern zuletzt und in Markenfarbe. Löschen steht
  nie daneben, sondern unten. Reine Ansichtsdialoge haben „Schließen" oder das Kreuz.
- In den Apps am Handy (unter 768 px) sind Speichern, Abbrechen und Löschen Symbole (Diskette, X, Papierkorb) mit 44 px
  Fläche. Der Text bleibt für Vorlesefunktionen erhalten. Breitere Fenster zeigen den Text.
- Schriften liegen im Paket (Fontsource), kein Abruf von Google.
- App-Icon: Vorlage ist `icons/LiVault_Icon.svg`. Nach Änderungen `python3 icons/icons.py` ausführen, das erzeugt alle Größen für
  Web-App, Apps und Website. Bilder nie einzeln von Hand austauschen.
- Keine Bewegung ohne Zutun des Benutzers.
