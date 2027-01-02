import EventEmitter from 'eventemitter3';
import { getValueFromWindow, storeValueInWindow } from './utils';

const impersonationKey = 'impersonation';
const impersonationEmitterKey = 'impersonationEmitter';

/**
 * The impersonation that is active in this page. The token stays in the SDK: it
 * is given to the ThoughtSpot iframe, never to host callbacks.
 */
export interface ActiveImpersonation {
    token: string;
    targetUserIdentifier: string;
    targetUserName: string;
    sessionStartTimeInMillis: number;
    sessionEndTimeInMillis: number;
}

export type ImpersonationDetails = Omit<ActiveImpersonation, 'token'>;

/** The end time on the clock of this computer, which can differ from the server's. */
type StoredImpersonation = ActiveImpersonation & { localEndTimeInMillis: number };

/**
 * `stopped`: stopped by the host or by the exit button.
 * `expired`: the time limit was reached.
 * `revoked`: ThoughtSpot no longer accepts the token.
 */
export type ImpersonationEndReason = 'stopped' | 'expired' | 'revoked';

interface ImpersonationEvents {
    started: (details: ImpersonationDetails) => void;
    ended: (details: ImpersonationDetails & { reason: ImpersonationEndReason }) => void;
}

/**
 * Kept in the window: an app that uses both the core and the React package has two
 * copies of this file, and their embeds must switch together.
 */
export const impersonationEmitter = storeValueInWindow(
    impersonationEmitterKey,
    new EventEmitter<ImpersonationEvents>(),
    { ignoreIfAlreadyExists: true },
);

let endTimer: ReturnType<typeof setTimeout> | undefined;

const withoutToken = (active: ActiveImpersonation): ImpersonationDetails => ({
    targetUserIdentifier: active.targetUserIdentifier,
    targetUserName: active.targetUserName,
    sessionStartTimeInMillis: active.sessionStartTimeInMillis,
    sessionEndTimeInMillis: active.sessionEndTimeInMillis,
});

const clearImpersonation = (): StoredImpersonation | null => {
    const active = getValueFromWindow<StoredImpersonation | null>(impersonationKey) ?? null;
    clearTimeout(endTimer);
    storeValueInWindow(impersonationKey, null);
    return active;
};

/**
 * Ends the impersonation in this page, so the next token is the admin's again.
 * @param reason
 */
export const endImpersonation = (reason: ImpersonationEndReason): void => {
    const active = clearImpersonation();
    if (active) {
        impersonationEmitter.emit('ended', { ...withoutToken(active), reason });
    }
};

/**
 * Drops the impersonation without an event, for a new `init()` or a logout.
 */
export const resetImpersonation = (): void => {
    clearImpersonation();
};

/**
 * Returns the active impersonation, or null. Ends it when its time is over: the
 * timer does not run while the computer sleeps.
 */
export const getActiveImpersonation = (): ActiveImpersonation | null => {
    const active = getValueFromWindow<StoredImpersonation | null>(impersonationKey);
    if (!active) return null;
    if (Date.now() >= active.localEndTimeInMillis) {
        endImpersonation('expired');
        return null;
    }
    return active;
};

/**
 * Starts using the impersonation token for every embed in this page.
 * @param impersonation
 * @param startedAtMillis when the start was asked for, on the clock of this computer.
 */
export const beginImpersonation = (
    impersonation: ActiveImpersonation,
    startedAtMillis = Date.now(),
): ImpersonationDetails => {
    clearImpersonation();
    // Only the length comes from the server: its clock can differ.
    const lengthInMillis = impersonation.sessionEndTimeInMillis
        - impersonation.sessionStartTimeInMillis;
    const localEndTimeInMillis = lengthInMillis > 0
        ? startedAtMillis + lengthInMillis
        : impersonation.sessionEndTimeInMillis;
    const stored: StoredImpersonation = { ...impersonation, localEndTimeInMillis };
    storeValueInWindow(impersonationKey, stored);
    // Checks the time again, so a timer left in another copy of this file is harmless.
    endTimer = setTimeout(getActiveImpersonation, localEndTimeInMillis - Date.now());
    const details = withoutToken(impersonation);
    impersonationEmitter.emit('started', details);
    return details;
};
