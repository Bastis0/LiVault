# LiVault Server und Web-App

Express-API mit SQLite (`server/`) und React-Oberfläche (`src/`). In Produktion liefert der
Server die gebaute Oberfläche aus `dist/` selbst aus.

Produktion läuft mit Node.js 22. Node 20 stürzt mit der SQLite-Bibliothek ab.

| Befehl | Zweck |
|---|---|
| `npm run dev` | API (Port 3001) und Vite zusammen |
| `npm run server` | nur die API, so startet auch der Dienst |
| `npm test` | Servertests (vitest) |
| `npm run typecheck:server` | Typprüfung des Servers |
| `npm run lint` | ESLint |
| `npm run build` | Typprüfung und Build der Oberfläche |
| `npm run smoke` | Kurztest gegen einen laufenden Server (`SMOKE_API_BASE`, `SMOKE_USER`, `SMOKE_PASS`); legt einen Testeintrag an und löscht ihn wieder |

- Architektur, API und Umgebungsvariablen: [TECHNICAL_OVERVIEW.md](TECHNICAL_OVERVIEW.md)
- Handbücher (einzige Quelle für alle Apps): `src/assets/handbooks/`
- UI-Bausteine: shadcn/ui in `src/components/ui/` (übernommener Code, möglichst nicht ändern)
