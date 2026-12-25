import React from 'react';
import {
  FileJson,
  Lock,
  Users,
  Database,
  ClipboardList,
  Monitor,
  ArrowRight,
  Sparkles,
  ShieldCheck,
  Layers
} from 'lucide-react';
import { Button } from '@/components/ui/button';

interface LandingPageProps {
  onLoginClick: () => void;
}

export const LandingPage: React.FC<LandingPageProps> = ({ onLoginClick }) => {
  return (
    <div className="min-h-screen bg-[#F2FBF2] text-[#1A1A1A] selection:bg-green-200">
      {/* Navigation */}
      <nav className="fixed top-0 w-full z-50 bg-[#F2FBF2]/80 backdrop-blur-md border-b border-[#DDE9DD]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between items-center h-16">
            <div className="flex items-center gap-3">
              <img src="/LiVault_Logo.png" alt="LiVault Logo" className="w-28 h-28 object-contain" />
              <div className="leading-tight">
                <div className="font-display text-xl">LiVault</div>
                <div className="text-[11px] tracking-wide text-green-700">Local License Manager</div>
              </div>
            </div>
            <div className="hidden md:flex items-center gap-8">
              <a href="#features" className="text-sm font-medium hover:text-green-700 transition-colors">Features</a>
              <a href="#workflow" className="text-sm font-medium hover:text-green-700 transition-colors">Ablauf</a>
              <a href="#security" className="text-sm font-medium hover:text-green-700 transition-colors">Sicherheit</a>
              <a href="#disclaimer" className="text-sm font-medium hover:text-green-700 transition-colors">Hinweis</a>
              <Button onClick={onLoginClick} className="bg-green-700 hover:bg-green-800 text-white rounded-full px-6">
                Anmelden
              </Button>
            </div>
          </div>
        </div>
      </nav>

      {/* Hero */}
      <section className="pt-28 pb-20 px-4">
        <div className="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-2 gap-12 items-center">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-green-100 text-green-800 text-xs font-bold mb-6">
              <Sparkles className="h-3 w-3" />
              Offline. Lokal. Sicher.
            </div>
            <h1 className="font-display text-5xl md:text-6xl leading-tight mb-6">
              Lizenzverwaltung, die endlich
              <span className="text-transparent bg-clip-text bg-gradient-to-r from-green-700 to-emerald-500"> Ordnung schafft.</span>
            </h1>
            <p className="text-lg text-gray-700 mb-8 max-w-xl">
              LiVault organisiert Lizenzen, Keys und Abos in einem lokalen, schnellen System –
              ohne Cloud, ohne Tracker.
            </p>
            <div className="flex flex-col sm:flex-row gap-4">
              <Button onClick={onLoginClick} size="lg" className="bg-green-700 hover:bg-green-800 text-white rounded-full px-8 h-14 text-lg shadow-lg shadow-green-200">
                Jetzt starten <ArrowRight className="ml-2 h-5 w-5" />
              </Button>
              <Button variant="outline" size="lg" className="rounded-full px-8 h-14 text-lg border-[#D4D4CC]">
                Demo ansehen
              </Button>
            </div>
            <div className="mt-10 grid grid-cols-3 gap-6 text-sm">
              <div>
                <div className="text-2xl font-bold text-green-800">100%</div>
                <div className="text-gray-600">lokal</div>
              </div>
              <div>
                <div className="text-2xl font-bold text-green-800">2FA</div>
                <div className="text-gray-600">integriert</div>
              </div>
              <div>
                <div className="text-2xl font-bold text-green-800">CSV</div>
                <div className="text-gray-600">Import/Export</div>
              </div>
            </div>
          </div>
          <div className="relative">
            <div className="absolute -top-8 -right-6 w-40 h-40 bg-green-200/60 rounded-full blur-2xl" />
            <div className="absolute -bottom-10 -left-6 w-56 h-56 bg-emerald-200/60 rounded-full blur-3xl" />
            <div className="relative rounded-3xl border border-[#DDE9DD] bg-white shadow-2xl overflow-hidden">
              <div className="p-4 border-b border-[#E8E8E0] flex items-center gap-2">
                <div className="h-2.5 w-2.5 rounded-full bg-red-300" />
                <div className="h-2.5 w-2.5 rounded-full bg-yellow-300" />
                <div className="h-2.5 w-2.5 rounded-full bg-green-400" />
                <span className="ml-2 text-xs text-gray-500">LiVault Dashboard</span>
              </div>
              <img
                src="https://images.unsplash.com/photo-1555066931-4365d14bab8c?auto=format&fit=crop&q=80&w=2070"
                alt="Dashboard Preview"
                className="w-full h-[380px] object-cover"
              />
            </div>
          </div>
        </div>
      </section>

      {/* Feature Grid */}
      <section id="features" className="py-24 bg-[#F6FFF6]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="text-center mb-16">
            <h2 className="font-display text-3xl font-bold mb-4">Alles, was du brauchst.</h2>
            <p className="text-gray-600">Durchdacht, schnell, sicher – ohne Ballast.</p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
            <div className="p-8 rounded-3xl bg-[#F2FBF2] border border-[#DDE9DD] hover:shadow-xl transition-shadow group">
              <div className="w-12 h-12 bg-green-100 rounded-2xl flex items-center justify-center mb-6 group-hover:bg-green-700 transition-colors">
                <Monitor className="text-green-700 group-hover:text-white h-6 w-6" />
              </div>
              <h3 className="text-xl font-bold mb-3">Zentrale Übersicht</h3>
              <p className="text-gray-600">Alle Lizenzen auf einen Blick. Filtere nach Ablaufdatum, Typ oder Anbieter.</p>
            </div>

            <div className="p-8 rounded-3xl bg-[#F2FBF2] border border-[#DDE9DD] hover:shadow-xl transition-shadow group">
              <div className="w-12 h-12 bg-green-100 rounded-2xl flex items-center justify-center mb-6 group-hover:bg-green-700 transition-colors">
                <FileJson className="text-green-700 group-hover:text-white h-6 w-6" />
              </div>
              <h3 className="text-xl font-bold mb-3">CSV Import/Export</h3>
              <p className="text-gray-600">Migriere deine Daten mühelos. LiVault unterstützt flexible CSV-Strukturen für schnellen Datenabgleich.</p>
            </div>

            <div className="p-8 rounded-3xl bg-[#F2FBF2] border border-[#DDE9DD] hover:shadow-xl transition-shadow group">
              <div className="w-12 h-12 bg-green-100 rounded-2xl flex items-center justify-center mb-6 group-hover:bg-green-700 transition-colors">
                <Database className="text-green-700 group-hover:text-white h-6 w-6" />
              </div>
              <h3 className="text-xl font-bold mb-3">Anhänge & Backups</h3>
              <p className="text-gray-600">Speichere Rechnungen oder Zertifikate direkt an der Lizenz. Automatisierte Backups schützen vor Datenverlust.</p>
            </div>
          </div>
        </div>
      </section>

      {/* Workflow */}
      <section id="workflow" className="py-24 bg-[#F2FBF2]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-12 items-center">
            <div>
              <h2 className="font-display text-3xl font-bold mb-4">So läuft es ab.</h2>
              <p className="text-gray-600 mb-8">In wenigen Minuten startklar – ohne Cloud‑Setup.</p>
              <div className="space-y-4">
                <div className="flex items-start gap-4 p-4 rounded-2xl bg-white border border-[#DDE9DD]">
                  <div className="h-10 w-10 rounded-xl bg-green-100 flex items-center justify-center">
                    <Layers className="h-5 w-5 text-green-700" />
                  </div>
                  <div>
                    <h3 className="font-bold">Importieren</h3>
                    <p className="text-gray-600 text-sm">CSV‑Import oder manuell anlegen.</p>
                  </div>
                </div>
                <div className="flex items-start gap-4 p-4 rounded-2xl bg-white border border-[#DDE9DD]">
                  <div className="h-10 w-10 rounded-xl bg-green-100 flex items-center justify-center">
                    <ClipboardList className="h-5 w-5 text-green-700" />
                  </div>
                  <div>
                    <h3 className="font-bold">Organisieren</h3>
                    <p className="text-gray-600 text-sm">Tags, Kategorien und Ablauf‑Filter.</p>
                  </div>
                </div>
                <div className="flex items-start gap-4 p-4 rounded-2xl bg-white border border-[#DDE9DD]">
                  <div className="h-10 w-10 rounded-xl bg-green-100 flex items-center justify-center">
                    <ShieldCheck className="h-5 w-5 text-green-700" />
                  </div>
                  <div>
                    <h3 className="font-bold">Absichern</h3>
                    <p className="text-gray-600 text-sm">2FA und automatische Backups.</p>
                  </div>
                </div>
              </div>
            </div>
            <div className="relative">
              <div className="rounded-3xl border border-[#DDE9DD] bg-white p-6 shadow-xl">
                <div className="text-xs text-gray-500 mb-4">Live‑Übersicht</div>
                <div className="space-y-3">
                  {['Adobe CC', 'Office 365', 'JetBrains', 'AOMEI', 'Affinity'].map((name) => (
                    <div key={name} className="flex items-center justify-between rounded-xl border border-[#E8E8E0] px-4 py-3">
                      <div className="flex items-center gap-3">
                        <div className="h-8 w-8 rounded-lg bg-green-100 text-green-700 flex items-center justify-center text-xs font-bold">
                          {name[0]}
                        </div>
                        <div>
                          <div className="text-sm font-medium">{name}</div>
                          <div className="text-xs text-gray-500">Aktiv</div>
                        </div>
                      </div>
                      <div className="text-xs text-gray-500">30 Tage</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Security Section */}
      <section id="security" className="py-24 bg-[#0F1C14] text-white overflow-hidden relative">
        <div className="absolute top-0 right-0 w-1/3 h-full bg-green-600/10 blur-3xl rounded-full translate-x-1/2" />
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-16 items-center">
            <div>
              <h2 className="font-display text-4xl font-bold mb-6">Deine Daten gehören dir.</h2>
              <p className="text-gray-400 text-lg mb-8">
                LiVault wurde mit einem Fokus auf Privatsphäre entwickelt. Keine Cloud-Zwänge, kein Tracking.
              </p>
              <ul className="space-y-4">
                <li className="flex items-center gap-3">
                  <div className="w-6 h-6 rounded-full bg-green-600 flex items-center justify-center">
                    <Lock className="h-3 w-3 text-white" />
                  </div>
                  <span>Zwei-Faktor-Authentifizierung (2FA)</span>
                </li>
                <li className="flex items-center gap-3">
                  <div className="w-6 h-6 rounded-full bg-green-600 flex items-center justify-center">
                    <Users className="h-3 w-3 text-white" />
                  </div>
                  <span>Einfache Rechteverwaltung</span>
                </li>
                <li className="flex items-center gap-3">
                  <div className="w-6 h-6 rounded-full bg-green-600 flex items-center justify-center">
                    <ClipboardList className="h-3 w-3 text-white" />
                  </div>
                  <span>Vollständiges Audit-Log</span>
                </li>
              </ul>
            </div>
            <div className="relative">
              <img
                src="https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&q=80&w=2072"
                alt="Security Illustration"
                className="rounded-3xl shadow-2xl grayscale hover:grayscale-0 transition-all duration-700"
              />
            </div>
          </div>
        </div>
      </section>

      {/* Disclaimer Section */}
      <section id="disclaimer" className="py-24 bg-[#F2FBF2]">
        <div className="max-w-3xl mx-auto px-4 text-center">
          <div className="p-8 rounded-3xl border-2 border-dashed border-red-300 bg-red-50">
            <h2 className="text-2xl font-bold mb-4">Wichtiger Hinweis</h2>
            <p className="text-red-900 leading-relaxed mb-6">
              LiVault ist primär für den <strong>privaten Gebrauch und den Einsatz im heimischen Netzwerk</strong> konzipiert.
              Eine Verantwortung oder Gewährleistung für die Richtigkeit der Daten oder die Sicherheit bei einem
              Betrieb in öffentlichen Netzwerken oder im gewerblichen Umfeld wird ausdrücklich nicht übernommen.
            </p>
            <p className="text-sm text-red-700 italic">
              Nutze die App verantwortungsbewusst und sorge für regelmäßige Backups deiner Datenbank.
            </p>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="py-12 border-t border-[#DDE9DD] bg-[#F2FBF2]">
        <div className="max-w-7xl mx-auto px-4 text-center">
          <div className="flex items-center justify-center gap-2 mb-4">
            <img src="/LiVault_Logo.png" alt="LiVault Logo" className="w-52 h-52 object-contain" />
          </div>
          <p className="text-sm text-gray-500">
            &copy; {new Date().getFullYear()} LiVault Project. Made with ❤️ for the community.
          </p>
          <p className="mt-2 text-xs text-gray-400">
            Lizenziert unter{' '}
            <a
              href="https://www.gnu.org/licenses/agpl-3.0.html"
              className="underline hover:text-gray-600"
            >
              GNU AGPL 3
            </a>{' '}
            — freie Software, Weitergabe nur mit Quelltext und unter derselben Lizenz.
          </p>
        </div>
      </footer>
    </div>
  );
};
