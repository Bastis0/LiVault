import { useMemo } from 'react';
import type { License } from '@/types';
import { LicenseTable } from '@/shared/LicenseTable';

interface LicenseListProps {
  licenses: License[];
  selectedId?: number;
  onSelect: (license: License) => void;
  onDoubleClick: (license: License) => void;
  selectedIds: number[];
  onToggleSelect: (id: number) => void;
  onToggleSelectAll: () => void;
  emptyText: string;
}

/** Connects the shared table to the server ids. */
export function LicenseList({
  licenses, selectedId, onSelect, onDoubleClick, selectedIds, onToggleSelect, onToggleSelectAll, emptyText,
}: LicenseListProps) {
  const items = useMemo(() => licenses.map((license) => ({ key: String(license.id), license })), [licenses]);
  const withLicense = (action: (license: License) => void) => (key: string) => {
    const license = licenses.find((l) => String(l.id) === key);
    if (license) action(license);
  };
  return (
    <LicenseTable
      items={items}
      emptyText={emptyText}
      selectedKey={selectedId === undefined ? null : String(selectedId)}
      onSelect={withLicense(onSelect)}
      onOpen={withLicense(onDoubleClick)}
      checked={{ keys: selectedIds.map(String), onToggle: (key) => onToggleSelect(Number(key)), onToggleAll: onToggleSelectAll }}
    />
  );
}
