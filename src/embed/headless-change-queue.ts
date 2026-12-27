interface Change {
    key?: string;
    run: () => Promise<void>;
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: Error) => void;
}

const createChange = (run: () => Promise<void>, key?: string): Change => {
    const change = { key, run } as Change;
    change.promise = new Promise<void>((resolve, reject) => {
        change.resolve = resolve;
        change.reject = reject;
    });
    return change;
};

const ignore = (): void => undefined;

/**
 * Runs changes one at a time, in the order they were added. A change that has
 * not started gives way to a later one with the same key and settles with it.
 */
export class ChangeQueue {
    private waiting: Change[] = [];

    private running: Change | null = null;

    private closedWith: Error | null = null;

    public add(run: () => Promise<void>, key?: string): Promise<void> {
        if (this.closedWith) {
            return Promise.reject(this.closedWith);
        }
        const change = createChange(run, key);
        const replaced = key && this.waiting.find((other) => other.key === key);
        if (replaced) {
            this.waiting = this.waiting.filter((other) => other !== replaced);
            change.promise.then(replaced.resolve, replaced.reject);
        }
        this.waiting.push(change);
        this.runNext();
        return change.promise;
    }

    private async runNext(): Promise<void> {
        if (this.running || !this.waiting.length) {
            return;
        }
        const change = this.waiting.shift();
        this.running = change;
        try {
            await change.run();
            change.resolve();
        } catch (error) {
            change.reject(error);
        }
        this.running = null;
        this.runNext();
    }

    /**
     * Rejects every change that has not finished. A page that closes rarely
     * waits for them, so these do not count as unhandled rejections.
     */
    public close(error: Error): void {
        this.closedWith = error;
        const unfinished = [this.running, ...this.waiting].filter(Boolean);
        this.waiting = [];
        unfinished.forEach((change) => {
            change.promise.catch(ignore);
            change.reject(error);
        });
    }
}
