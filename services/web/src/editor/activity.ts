/**
 * How long somebody actually works on a task. Time counts between two signs of life (moving the
 * mouse, typing, scrolling, a playing video), at most one minute, so lunch is not work.
 */
const IDLE = 60_000;
const SIGNS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

export class Activity {
  private last: number;
  private spent = 0;

  constructor(private readonly now: () => number = Date.now) {
    this.last = now();
    for (const sign of SIGNS)
      window.addEventListener(sign, this.touch, { passive: true, capture: true });
  }

  /** Somebody is here. Media players call this while they play. */
  touch = (): void => {
    const now = this.now();
    if (document.visibilityState !== "hidden") this.spent += Math.min(now - this.last, IDLE);
    this.last = now;
  };

  /** Milliseconds worked since the last call. */
  take(): number {
    const now = this.now();
    // Someone who reads without moving is still working, for a while.
    this.spent += Math.min(now - this.last, IDLE);
    this.last = now;
    const spent = Math.round(this.spent);
    this.spent = 0;
    return spent;
  }

  /** Gives time back that could not be saved. */
  give(ms: number): void {
    this.spent += ms;
  }

  stop(): void {
    for (const sign of SIGNS) window.removeEventListener(sign, this.touch, { capture: true });
  }
}
