// jest-setup's MessageChannel delivers synchronously, which makes React's
// scheduler re-enter itself. Import this before React in specs that need it.
class AsyncMessageChannel {
    port1: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null };

    port2 = {
        postMessage: (data: unknown) => {
            setTimeout(() => this.port1.onmessage?.({ data }), 0);
        },
    };
}

(global as any).MessageChannel = AsyncMessageChannel;
