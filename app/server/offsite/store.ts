// What a copy target has to offer. Names never contain a path, the folder is
// part of the target's configuration.
export interface RemoteStore {
  /** Backup files of LiVault in the folder, including unfinished ones. */
  list(): Promise<string[]>;
  put(localFile: string, name: string): Promise<void>;
  get(name: string, localFile: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(name: string): Promise<void>;
}

/** Problem the administrator can act on; the message is shown in the web app. */
export class OffsiteError extends Error {}

const STAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z`;
const OWN_FILES = new RegExp(String.raw`livault-${STAMP}\.lvbackup(?:\.partial)?(?![\w.-])`, 'g');

/** Picks LiVault's own file names out of a directory listing of any format. */
export const ownFiles = (listing: string): string[] => [...new Set(listing.match(OWN_FILES) ?? [])];
