import { useState, useRef, useEffect, useMemo } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { toast } from 'sonner';
import { IMPORT_FIELDS, suggestMappings } from '@/lib/import-fields';
import { api } from '@/lib/api';
import { Upload, FileSpreadsheet, ArrowRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { CsvPreviewRow } from '@/types';

interface ImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImportComplete: () => void;
}

const STORAGE_KEY = 'livault_import_settings_v10';

export function ImportDialog({ open, onOpenChange, onImportComplete }: ImportDialogProps) {
  const [step, setStep] = useState<'upload' | 'process'>('upload');
  const [delimiter, setDelimiter] = useState(';');
  const [file, setFile] = useState<File | null>(null);
  const [csvData, setCsvData] = useState<CsvPreviewRow[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [dialogSize, setDialogSize] = useState({ width: 1200, height: 850 });
  const [mappings, setMappings] = useState<Record<string, string>>({});

  const isResizing = useRef(false);
  const startPos = useRef({ x: 0, y: 0 });
  const startSize = useRef({ width: 0, height: 0 });

  useEffect(() => {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      try {
        const settings = JSON.parse(saved);
        if (settings.size) setDialogSize(settings.size);
        if (settings.mappings) setMappings(settings.mappings);
      } catch { /* ignore */ }
    }
  }, []);

  const csvColumns = useMemo(() => {
    if (csvData.length === 0) return [];
    return Object.keys(csvData[0]);
  }, [csvData]);

  const parseCsvInBrowser = (text: string, sep: string): CsvPreviewRow[] => {
    const lines = text.split(/\r?\n/);
    if (lines.length < 1) return [];
    const headers = lines[0].split(sep).map(h => h.replace(/["']/g, '').replace(/^\uFEFF/, '').trim());
    const results = [];
    for (let i = 1; i < Math.min(lines.length, 101); i++) {
      if (!lines[i].trim()) continue;
      const values = lines[i].split(sep);
      const row: CsvPreviewRow = {};
      headers.forEach((h, index) => {
        let val = values[index] || '';
        val = val.trim().replace(/^["']|["']$/g, '');
        row[h] = val;
      });
      results.push(row);
    }
    return results;
  };

  const handleStartAnalysis = async () => {
    if (!file) return;
    setIsLoading(true);
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const text = e.target?.result as string;
        const cleaned = parseCsvInBrowser(text, delimiter);
        if (cleaned.length === 0) throw new Error('Datei leer oder Trennzeichen falsch.');
        setCsvData(cleaned);
        const headers = Object.keys(cleaned[0]);
        setMappings(suggestMappings(headers));
        setStep('process');
      } catch (error) { toast.error((error as { message?: string }).message); }
      finally { setIsLoading(false); }
    };
    const blob = file.slice(0, 1024 * 1024);
    reader.readAsText(blob, 'UTF-8');
  };

  const handleConfirmImport = async () => {
    if (!file) return;
    setIsLoading(true);
    try {
      const res = await api.importCsvFull(file, mappings, delimiter);
      if (res.failed > 0) {
        toast.warning(`${res.imported} importiert, ${res.failed} Fehler.`);
      } else toast.success(`${res.imported} Lizenzen importiert.`);
      onImportComplete();
      onOpenChange(false);
      setStep('upload');
    } catch (e) { toast.error('Import fehlgeschlagen: ' + (e as { message?: string }).message); }
    finally { setIsLoading(false); }
  };

  const startResizing = (e: React.MouseEvent) => {
    isResizing.current = true;
    startPos.current = { x: e.clientX, y: e.clientY };
    startSize.current = { width: dialogSize.width, height: dialogSize.height };
    document.addEventListener('mousemove', onResize);
    document.addEventListener('mouseup', stopResizing);
    document.body.style.cursor = 'nwse-resize';
  };

  const onResize = (e: MouseEvent) => {
    if (!isResizing.current) return;
    setDialogSize({
      width: Math.max(800, startSize.current.width + (e.clientX - startPos.current.x)),
      height: Math.max(500, startSize.current.height + (e.clientY - startPos.current.y))
    });
  };

  const stopResizing = () => {
    isResizing.current = false;
    document.removeEventListener('mousemove', onResize);
    document.removeEventListener('mouseup', stopResizing);
    document.body.style.cursor = '';
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ size: dialogSize }));
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent 
        className="p-0 overflow-hidden flex flex-col shadow-2xl border border-gray-300 bg-white"
        style={{ width: `${dialogSize.width}px`, height: `${dialogSize.height}px`, maxWidth: '95vw', maxHeight: '95vh' }}
      >
        <DialogHeader className="px-6 py-4 border-b bg-shell-surface flex-shrink-0">
          <DialogTitle className="flex items-center gap-2 text-lg font-bold uppercase text-brand-dark">
            <FileSpreadsheet className="h-5 w-5" />
            CSV-Import & Feldzuordnung
          </DialogTitle>
        </DialogHeader>

        {step === 'upload' ? (
          <div className="flex-1 flex flex-col items-center justify-center p-12 space-y-8">
            <div className="w-full max-w-md space-y-6">
              <div 
                className="border-2 border-dashed border-gray-300 rounded-xl p-12 text-center hover:border-brand hover:bg-shell-surface/30 transition-all cursor-pointer"
                onClick={() => fileInputRef.current?.click()}
              >
                <input ref={fileInputRef} type="file" accept=".csv,.txt" onChange={(e) => setFile(e.target.files?.[0] || null)} className="hidden" />
                <Upload className="h-12 w-12 mx-auto mb-4 text-gray-400" />
                <p className="font-bold text-gray-600 uppercase tracking-tight">{file ? file.name : 'CSV-Datei hierher ziehen'}</p>
              </div>
              <div className="space-y-2">
                <Label className="font-bold text-xs uppercase text-gray-500">Trennzeichen wählen</Label>
                <select value={delimiter} onChange={(e) => setDelimiter(e.target.value)} className="w-full h-10 px-3 rounded-lg border border-gray-300 bg-white font-bold">
                  <option value=";">Semikolon ( ; ) - Standard</option>
                  <option value=",">Komma ( , )</option>
                  <option value="\t">Tabulator</option>
                </select>
              </div>
              <Button onClick={handleStartAnalysis} disabled={!file || isLoading} className="w-full bg-brand h-12 text-lg font-bold shadow-lg">
                DATEI ANALYSIEREN
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex-1 flex flex-col min-h-0 relative overflow-hidden">
            <div className="flex-1 flex overflow-hidden">
              {/* LINKS: Die Liste der Datenbank-Felder */}
              <div className="w-[380px] border-r border-gray-200 flex flex-col bg-gray-50 shrink-0">
                <div className="p-4 border-b bg-gray-100 font-black text-[10px] uppercase tracking-widest text-gray-500">LiVault Datenbankfelder</div>
                <div className="flex-1 overflow-y-auto p-4 space-y-5">
                  {IMPORT_FIELDS.map(field => (
                    <div key={field.key} className="space-y-1.5 p-3 bg-white rounded-lg border border-gray-200 shadow-sm">
                      <Label className={cn("text-[11px] font-black uppercase tracking-tight", field.required ? "text-red-600" : "text-gray-600")}>
                        {field.label} {field.required && '*'}
                      </Label>
                      <select
                        value={mappings[field.key] || '_ignore'}
                        onChange={(e) => setMappings({ ...mappings, [field.key]: e.target.value })}
                        className={cn(
                          "w-full h-9 px-2 rounded border text-xs transition-all cursor-pointer",
                          mappings[field.key] && mappings[field.key] !== '_ignore' 
                            ? "border-brand bg-green-50 text-brand font-black" 
                            : "border-gray-300 bg-white"
                        )}
                      >
                        <option value="_ignore" className="text-gray-400 font-normal">-- Nicht importieren --</option>
                        {csvColumns.map(col => <option key={col} value={col}>{col}</option>)}
                      </select>
                    </div>
                  ))}
                </div>
              </div>

              {/* RECHTS: Die Vorschau der CSV-Daten */}
              <div className="flex-1 flex flex-col overflow-hidden bg-white">
                <div className="p-4 border-b bg-gray-50 flex items-center justify-between shrink-0">
                  <span className="font-black text-[10px] uppercase tracking-widest text-gray-400">Live-Vorschau Ihrer CSV-Datei</span>
                  <span className="text-[10px] font-bold text-gray-400 bg-white border px-2 py-1 rounded">← Scrollen →</span>
                </div>
                <div className="flex-1 overflow-auto">
                  <table className="min-w-full border-separate border-spacing-0">
                    <thead className="sticky top-0 bg-white z-20">
                      <tr>
                        {csvColumns.map(col => (
                          <th key={col} className="px-3 py-3 border-r border-b border-gray-200 text-[10px] font-black uppercase text-gray-500 text-left bg-gray-100 min-w-[150px] max-w-[200px] truncate">
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {csvData.map((row, i) => (
                        <tr key={i} className="hover:bg-shell-surface">
                          {csvColumns.map(col => (
                            <td key={col} className="px-3 py-2 border-r border-b border-gray-100 text-[11px] text-gray-600 truncate max-w-[200px]" title={String(row[col] || '')}>
                              {String(row[col] || '').substring(0, 20)}
                              {String(row[col] || '').length > 20 && '...'}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <DialogFooter className="p-4 border-t bg-shell-surface flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2 text-[10px] text-gray-400 font-bold uppercase italic">
                <ArrowRight className="h-3 w-3" /> Unten rechts ziehen zum Vergrößern
              </div>
              <div className="flex gap-3">
                <Button variant="outline" onClick={() => setStep('upload')} className="font-bold">ZURÜCK</Button>
                <Button 
                  onClick={handleConfirmImport} 
                  disabled={isLoading || !mappings['description'] || mappings['description'] === '_ignore'} 
                  className="bg-brand px-12 font-black shadow-lg"
                >
                  {isLoading ? 'IMPORT LÄUFT...' : 'DATEN JETZT IMPORTIEREN'}
                </Button>
              </div>
            </DialogFooter>
          </div>
        )}

        <div className="absolute bottom-0 right-0 w-10 h-10 cursor-nwse-resize z-50 flex items-end justify-end p-1" onMouseDown={startResizing}>
          <div className="w-4 h-4 border-r-4 border-b-4 border-gray-300 rounded-br-sm" />
        </div>
      </DialogContent>
    </Dialog>
  );
}
