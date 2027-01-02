import { getAuthenticationToken } from './authToken';
import { LiveboardEmbed } from './embed/liveboard';
import { init } from './index';
import { getActiveImpersonation, resetImpersonation } from './impersonation';
import { AuthType, EmbedEvent, HostEvent } from './types';
import { ERROR_MESSAGE } from './errors';
import { logger } from './utils/logger';
import * as processTrigger from './utils/processTrigger';
import {
    getDocumentBody, getIFrameEl, getRootEl, postMessageToParent,
} from './test/test-utils';

const HOST = 'tshost';
const HOUR_MS = 3600000;

const flush = async () => {
    for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
    }
};

const startReply = (lengthMs = HOUR_MS, serverNowMs = Date.now()) => ({
    data: {
        impersonationToken: 'act-as-token',
        targetUserIdentifier: 'user-guid',
        targetUserName: 'jane',
        sessionStartTimeInMillis: serverNowMs,
        sessionEndTimeInMillis: serverNowMs + lengthMs,
    },
});

describe('Impersonation for cookieless embeds', () => {
    let reload: jest.SpyInstance;
    let embed: LiveboardEmbed;
    let send: jest.SpyInstance;
    let fetchMock: jest.Mock;
    const realFetch = global.fetch;
    const started = jest.fn();
    const ended = jest.fn();

    const setup = async (authType = AuthType.TrustedAuthTokenCookieless) => {
        embed?.destroy();
        init({
            thoughtSpotHost: HOST,
            authType,
            getAuthToken: () => Promise.resolve('admin-token'),
        } as any);
        embed = new LiveboardEmbed(getRootEl(), { liveboardId: 'lb' });
        embed.on(EmbedEvent.ImpersonationStarted, started);
        embed.on(EmbedEvent.ImpersonationEnded, ended);
        await embed.render();
        send = jest.spyOn((embed as any).hostEventClient, 'triggerHostEvent');
        send.mockResolvedValue(startReply());
    };
    const adminConfig: any = {
        thoughtSpotHost: HOST,
        getAuthToken: () => Promise.resolve('admin-token'),
    };
    const start = () => embed.trigger(HostEvent.StartImpersonation, { userIdentifier: 'jane' });

    beforeEach(() => {
        jest.spyOn(logger, 'error').mockImplementation(() => undefined);
        document.body.innerHTML = getDocumentBody();
        fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
        global.fetch = fetchMock as any;
        jest.spyOn(window, 'alert').mockImplementation(() => undefined);
        reload = jest.spyOn(processTrigger, 'reload').mockImplementation(() => undefined);
    });

    afterEach(() => {
        embed?.destroy();
        resetImpersonation();
        jest.useRealTimers();
        jest.restoreAllMocks();
        global.fetch = realFetch;
        started.mockClear();
        ended.mockClear();
    });

    test('start switches every token request to the impersonation token', async () => {
        await setup();
        const details = await start();

        expect(send).toHaveBeenCalledWith(HostEvent.StartImpersonation, {
            userIdentifier: 'jane',
        });
        expect(await getAuthenticationToken(adminConfig)).toBe('act-as-token');
        expect(await getAuthenticationToken(adminConfig, true)).toBe('act-as-token');
        expect(reload).toHaveBeenCalledTimes(1);
        expect(started.mock.calls[0][0].data.targetUserName).toBe('jane');
        // The host never receives the token.
        expect(JSON.stringify([details, started.mock.calls[0][0]])).not.toContain('act-as-token');
        await expect(start()).rejects.toThrow(ERROR_MESSAGE.IMPERSONATION_ALREADY_ACTIVE);
    });

    test('a refused, unanswered or token-less start changes nothing', async () => {
        await setup();
        send.mockRejectedValueOnce({ code: 10114 });
        await expect(start()).rejects.toEqual({ code: 10114 });
        send.mockResolvedValueOnce(new Error(ERROR_MESSAGE.TRIGGER_TIMED_OUT));
        await expect(start()).rejects.toThrow(ERROR_MESSAGE.TRIGGER_TIMED_OUT);
        send.mockResolvedValueOnce({ data: {} });
        await expect(start()).rejects.toThrow(ERROR_MESSAGE.IMPERSONATION_NO_TOKEN);

        expect(getActiveImpersonation()).toBeNull();
        expect(reload).not.toHaveBeenCalled();
    });

    test('start needs the cookieless auth type and a user', async () => {
        await setup();
        await expect(embed.trigger(HostEvent.StartImpersonation, {})).rejects.toThrow(
            ERROR_MESSAGE.IMPERSONATION_USER_REQUIRED,
        );
        await setup(AuthType.None);
        await expect(start()).rejects.toThrow(ERROR_MESSAGE.IMPERSONATION_AUTH_TYPE);
    });

    test('stop returns to the admin, also when the call fails', async () => {
        await setup();
        await start();
        send.mockRejectedValueOnce(new Error('network'));

        await expect(embed.trigger(HostEvent.StopImpersonation)).rejects.toThrow('network');

        expect(send).toHaveBeenLastCalledWith(HostEvent.StopImpersonation, {
            userIdentifier: 'user-guid',
        });
        expect(await getAuthenticationToken(adminConfig)).toBe('admin-token');
        expect(ended.mock.calls.map(([e]) => e.data.reason)).toEqual(['stopped']);
    });

    test('an admin can stop an impersonation this page lost', async () => {
        await setup();
        await expect(embed.trigger(HostEvent.StopImpersonation)).rejects.toThrow(
            ERROR_MESSAGE.IMPERSONATION_USER_REQUIRED,
        );
        await embed.trigger(HostEvent.StopImpersonation, { userIdentifier: 'jane' });
        expect(send).toHaveBeenLastCalledWith(HostEvent.StopImpersonation, {
            userIdentifier: 'jane',
        });
        expect(ended).not.toHaveBeenCalled();
    });

    test('the time limit ends it, with the timer or without it', async () => {
        await setup();
        jest.useFakeTimers();
        send.mockResolvedValue(startReply(1000));
        await start();
        jest.advanceTimersByTime(1001);
        expect(ended.mock.calls.map(([e]) => e.data.reason)).toEqual(['expired']);

        send.mockResolvedValue(startReply(1000));
        await start();
        // The computer slept: the clock moved, the timer did not run.
        jest.setSystemTime(Date.now() + 5000);
        expect(getActiveImpersonation()).toBeNull();
        expect(ended).toHaveBeenCalledTimes(2);
    });

    test.each([
        ['ahead of', 2 * HOUR_MS],
        ['behind', -2 * HOUR_MS],
    ])('a server clock %s this computer does not change the length', async (_name, skewMs) => {
        await setup();
        jest.useFakeTimers();
        send.mockResolvedValue(startReply(1000, Date.now() + skewMs));
        await start();
        jest.advanceTimersByTime(999);
        expect(getActiveImpersonation()).not.toBeNull();
        jest.advanceTimersByTime(2);
        expect(ended.mock.calls.map(([e]) => e.data.reason)).toEqual(['expired']);
        // The host still gets the times of the server, and nothing internal.
        expect(Object.keys(started.mock.calls[0][0].data).sort()).toEqual([
            'sessionEndTimeInMillis', 'sessionStartTimeInMillis',
            'targetUserIdentifier', 'targetUserName',
        ]);
    });

    test('a token refused during a stop ends it at once, as stopped', async () => {
        await setup();
        await start();
        let answerStop: (reply: any) => void;
        send.mockReturnValue(new Promise((resolve) => { answerStop = resolve; }));
        const stop = embed.trigger(HostEvent.StopImpersonation);
        fetchMock.mockResolvedValue({ ok: false, status: 401 });

        await (embed as any).updateAuthToken({}, jest.fn());

        expect(ended.mock.calls.map(([e]) => e.data.reason)).toEqual(['stopped']);
        answerStop({});
        await stop;
        expect(ended).toHaveBeenCalledTimes(1);
    });

    test('the exit button does not stop again what the app already stopped', async () => {
        await setup();
        await start();
        send.mockClear();
        postMessageToParent(getIFrameEl().contentWindow, {
            type: EmbedEvent.ExitImpersonation,
            data: { stopped: true },
        });
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        await flush();
        expect(send).not.toHaveBeenCalled();
        expect(ended.mock.calls.map(([e]) => e.data.reason)).toEqual(['stopped']);
    });

    test('AuthExpire keeps a valid token and ends a revoked one', async () => {
        await setup();
        await start();
        const port: any = { postMessage: jest.fn() };
        const expire = () => (embed as any).updateAuthToken({}, port.postMessage);

        await expire();
        expect(port.postMessage).toHaveBeenCalledWith({
            type: EmbedEvent.AuthExpire,
            data: { authToken: 'act-as-token' },
        });

        fetchMock.mockResolvedValue({ ok: false, status: 401 });
        await expire();
        expect(port.postMessage).toHaveBeenCalledTimes(1);
        expect(ended.mock.calls[0][0].data.reason).toBe('revoked');
    });

    test.each([
        ['a network error', () => Promise.reject(new Error('Failed to fetch'))],
        ['a 502', () => Promise.resolve({ ok: false, status: 502 })],
    ])('AuthExpire does not end it after %s', async (_name, reply) => {
        await setup();
        await start();
        jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
        fetchMock.mockImplementation(reply);
        const responder = jest.fn();

        await (embed as any).updateAuthToken({}, responder);

        expect(responder).toHaveBeenCalledWith({
            type: EmbedEvent.AuthExpire,
            data: { authToken: 'act-as-token' },
        });
        expect(getActiveImpersonation()).not.toBeNull();
        expect(ended).not.toHaveBeenCalled();
    });

    test('the exit button in the app stops it', async () => {
        await setup();
        await start();
        postMessageToParent(getIFrameEl().contentWindow, {
            type: EmbedEvent.ExitImpersonation,
            data: {},
        });
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        await flush();
        expect(send).toHaveBeenLastCalledWith(HostEvent.StopImpersonation, {
            userIdentifier: 'user-guid',
        });
        expect(ended).toHaveBeenCalledTimes(1);
    });

    test('a destroyed embed is not reloaded, and init drops the impersonation', async () => {
        await setup();
        embed.destroy();
        reload.mockClear();
        const { beginImpersonation } = await import('./impersonation');
        beginImpersonation({ token: 't', ...startReply().data } as any);
        expect(reload).not.toHaveBeenCalled();

        await setup();
        expect(getActiveImpersonation()).toBeNull();
    });
});
