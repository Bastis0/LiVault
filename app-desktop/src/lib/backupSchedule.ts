// When an automatic backup is tried: shortly after the start, one minute after
// the last change and when the app comes back to the front. Whether there is
// anything to copy is decided in Rust; a try without changes costs nothing.
export const START_DELAY_MS = 5_000;
export const CHANGE_DELAY_MS = 60_000;
export const RETRY_DELAY_MS = 15 * 60_000;

export class BackupSchedule {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** Something asked for a backup while one was running. */
  private again = false;
  private notBefore = 0;
  private stopped = false;

  /** `attempt` resolves with false when a target could not be reached. */
  constructor(private readonly attempt: () => Promise<boolean>) {}

  started(): void {
    this.plan(START_DELAY_MS);
  }

  changed(): void {
    this.plan(CHANGE_DELAY_MS);
  }

  visible(): void {
    // Must not shorten the minute after a change.
    if (this.timer === null) this.plan(0);
  }

  /** The settings may have fixed the problem, so an earlier failure no longer counts. */
  settingsChanged(): void {
    this.notBefore = 0;
    this.plan(START_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  private clear(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private plan(delay: number): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.clear();
    this.timer = setTimeout(() => void this.run(), Math.max(delay, this.notBefore - Date.now()));
  }

  private async run(): Promise<void> {
    this.timer = null;
    this.running = true;
    const ok = await this.attempt().catch(() => false);
    this.running = false;
    this.notBefore = ok ? 0 : Date.now() + RETRY_DELAY_MS;
    const again = this.again;
    this.again = false;
    if (!ok || again) this.plan(CHANGE_DELAY_MS);
  }
}
