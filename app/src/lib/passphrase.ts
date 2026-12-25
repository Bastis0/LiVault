export const MIN_PASSPHRASE_LENGTH = 12;

export interface PassphraseEntry { first: string; second: string }

export const NO_PASSPHRASE: PassphraseEntry = { first: '', second: '' };

/** What is wrong with the entry, or null. The server checks the length again. */
export const passphraseProblem = ({ first, second }: PassphraseEntry): string | null => {
  if (first.trim().length < MIN_PASSPHRASE_LENGTH) return `Die Passphrase braucht mindestens ${MIN_PASSPHRASE_LENGTH} Zeichen.`;
  if (first !== second) return 'Die beiden Eingaben stimmen nicht überein.';
  return null;
};
