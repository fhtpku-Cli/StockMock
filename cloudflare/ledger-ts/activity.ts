export class LedgerActivity {
  private gate: Promise<void> = Promise.resolve();
  private active = 0;
  private onIdle?: () => void;

  async business<T>(operation: () => Promise<T>): Promise<T> {
    for (;;) {
      const gate = this.gate;
      await gate;
      if (gate === this.gate) break;
    }
    this.active++;
    try {
      return await operation();
    } finally {
      if (--this.active === 0) this.onIdle?.();
    }
  }
  async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.gate;
    let release!: () => void;
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (this.active)
        await new Promise<void>((resolve) => {
          this.onIdle = resolve;
        });
      return await operation();
    } finally {
      this.onIdle = undefined;
      release();
    }
  }
}
