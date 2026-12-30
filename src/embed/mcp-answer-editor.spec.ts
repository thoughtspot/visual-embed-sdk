import { startAutoMCPFrameRenderer } from './auto-frame-renderer';
import {
    Action, AuthType, AutoMCPFrameRendererViewConfig, EmbedEvent, Param,
} from '../types';
import { init } from '../index';
import { logger } from '../utils/logger';
import * as authInstance from '../auth';
import { TsEmbed } from './ts-embed';
import { getDocumentBody, postMessageToParent } from '../test/test-utils';

const thoughtSpotHost = 'tshost';

describe('editing an answer of startAutoMCPFrameRenderer', () => {
    let renderIFrameSpy: jest.SpyInstance;
    let getEmbedBasePathSpy: jest.SpyInstance;

    beforeAll(() => {
        init({
            thoughtSpotHost,
            authType: AuthType.None,
        });
        jest.spyOn(authInstance, 'postLoginService').mockImplementation(() => Promise.resolve(undefined));
        jest.spyOn(window, 'alert').mockImplementation(() => undefined);
    });

    const ANSWER_SRC =
        `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true&tsmcpConvId=conv-1&tsmcpMessageId=msg-1`
        + '#/embed/conv-assist-answer?sessionId=s1&genNo=2&acSessionId=ac1&acGenNo=1';

    const EDIT_DATA = {
        convId: 'conv-1',
        messageId: 'msg-1',
        vizId: 'viz-1',
        sessionId: 's1',
        genNo: 3,
        acSessionId: 'ac1',
        acGenNo: 2,
    };

    /** Embeds rendered so far, with the src each one got. */
    let embeds: { embed: any; src: string }[];
    let fetchMock: jest.SpyInstance;
    let observer: MutationObserver;
    let panel: HTMLDivElement;

    const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
    const chart = () => embeds[0];
    const editor = () => embeds[1];

    beforeEach(() => {
        document.body.innerHTML = getDocumentBody();
        getEmbedBasePathSpy = jest.spyOn(TsEmbed.prototype as any, 'getEmbedBasePath')
            .mockImplementation((query: string) => `http://${thoughtSpotHost}/${query}#`);
        embeds = [];
        panel = document.createElement('div');
        panel.id = 'answer-editor';
        document.body.appendChild(panel);
        renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
            .mockImplementation(async function (this: any, src: string) {
                const iframe = document.createElement('iframe');
                iframe.src = src;
                this.setIframeElement(iframe);
                this.handleInsertionIntoDOM(iframe);
                this.subscribeToMessageEvents();
                embeds.push({ embed: this, src });
            });
        fetchMock = jest.spyOn(global, 'fetch')
            .mockResolvedValue({
                ok: true,
                status: 200,
                // A conversation in which the answer was not edited
                json: async () => ({ nodes: { messages: [{ id: 'msg-1', versions: [{}] }] } }),
            } as any);
    });

    afterEach(() => {
        observer?.disconnect();
        fetchMock.mockRestore();
        renderIFrameSpy.mockRestore();
        getEmbedBasePathSpy.mockRestore();
        panel.remove();
    });

    /** Renders one answer frame. */
    async function renderAnswer(
        viewConfig: AutoMCPFrameRendererViewConfig = { answerEditContainer: '#answer-editor' },
        src = ANSWER_SRC,
    ) {
        observer = startAutoMCPFrameRenderer(viewConfig);
        const iframe = document.createElement('iframe');
        iframe.src = src;
        document.body.appendChild(iframe);
        await tick();
    }

    /** Fires Edit from the answer frame, the way the app does. */
    async function clickEdit(data: any = EDIT_DATA) {
        postMessageToParent(chart().embed.iFrame.contentWindow, {
            type: EmbedEvent.Edit,
            data,
            status: 'end',
        });
        await tick();
    }

    const fromEditor = (type: EmbedEvent, data: any) => {
        postMessageToParent(editor().embed.iFrame.contentWindow, { type, data });
        return tick();
    };

    const editSupported = () => new URL(chart().src).searchParams.get(Param.MCPAnswerEditSupported);

    test('tells the answer frame the host edits when it gave an element', async () => {
        await renderAnswer();

        expect(editSupported()).toBe('true');
        // Still hidden by default, for releases that cannot edit.
        const hidden = JSON.parse(new URL(chart().src).searchParams.get(Param.HideActions)!);
        expect(hidden).toContain(Action.Edit);
    });

    test('does not tell the answer frame so without an element', async () => {
        await renderAnswer({});

        expect(editSupported()).toBeNull();
    });

    test('ignores Edit without an element', async () => {
        const onEditStart = jest.fn();
        await renderAnswer({ onEditStart });
        await clickEdit();

        expect(embeds).toHaveLength(1);
        expect(onEditStart).not.toHaveBeenCalled();
    });

    test('does not tell the answer frame so when the host hid Edit', async () => {
        await renderAnswer({ answerEditContainer: panel, hiddenActions: [Action.Edit] });

        expect(editSupported()).toBeNull();
    });

    test('ignores an edit marker a source URL carries', async () => {
        await renderAnswer(
            {},
            ANSWER_SRC.replace('&tsmcpConvId', `&${Param.MCPAnswerEditSupported}=true&tsmcpConvId`),
        );

        expect(editSupported()).toBeNull();
    });

    test('does not tell the answer frame so when the source frame hid Edit', async () => {
        await renderAnswer(
            { answerEditContainer: panel },
            ANSWER_SRC.replace('&tsmcpConvId', `&${Param.HideActions}=${encodeURIComponent('["edit"]')}&tsmcpConvId`),
        );

        expect(editSupported()).toBeNull();
    });

    const editInFrame = () => new URL(chart().src).searchParams.get(Param.MCPAnswerEditInFrame);

    test('ignores an in-frame edit marker a source URL carries', async () => {
        await renderAnswer(
            { hiddenActions: [Action.Edit] },
            ANSWER_SRC.replace('&tsmcpConvId', `&${Param.MCPAnswerEditInFrame}=true&tsmcpConvId`),
        );

        expect(editInFrame()).toBeNull();
    });

    test('does not open Edit in the frame when the source frame hid Edit', async () => {
        await renderAnswer(
            {},
            ANSWER_SRC.replace('&tsmcpConvId', `&${Param.HideActions}=${encodeURIComponent('["edit"]')}&tsmcpConvId`),
        );

        expect(editInFrame()).toBeNull();
    });

    test('points the frame at the saved session after an edit made inside it', async () => {
        const onEditEnd = jest.fn();
        await renderAnswer({ onEditEnd });
        const before = chart().embed.iFrame.src;
        postMessageToParent(chart().embed.iFrame.contentWindow, {
            type: EmbedEvent.MCPAnswerEditSaved,
            data: { convId: 'conv-1', messageId: 'msg-1', sessionId: 's2', genNo: 5 },
        });
        await tick();

        const { src } = chart().embed.iFrame;
        const params = new URLSearchParams(src.split('#')[1].split('?')[1]);
        expect(params.get('sessionId')).toBe('s2');
        expect(params.get('genNo')).toBe('5');
        expect(params.has('acSessionId')).toBe(false);
        expect(params.get('tsmcpMessageId')).toBe('msg-1');
        // Only the hash may change, or the frame would load again
        expect(src.split('#')[0]).toBe(before.split('#')[0]);
        expect(onEditEnd).toHaveBeenCalledTimes(1);
        expect(onEditEnd).toHaveBeenCalledWith({
            iframe: chart().embed.iFrame,
            status: 'saved',
            answer: expect.objectContaining({ convId: 'conv-1', sessionId: 's1', genNo: 2 }),
            editedAnswer: expect.objectContaining({ convId: 'conv-1', sessionId: 's2', genNo: 5 }),
        });
    });

    test('has moved the frame to the saved session when onEditEnd runs after an in-frame edit', async () => {
        let srcInCallback = '';
        await renderAnswer({ onEditEnd: ({ iframe }) => { srcInCallback = iframe.src; } });
        postMessageToParent(chart().embed.iFrame.contentWindow, {
            type: EmbedEvent.MCPAnswerEditSaved,
            data: { convId: 'conv-1', messageId: 'msg-1', sessionId: 's2', genNo: 5 },
        });
        await tick();

        expect(srcInCallback).toContain('sessionId=s2');
    });

    test('leaves out the answer before an in-frame edit when the frame URL did not name it', async () => {
        const onEditEnd = jest.fn();
        await renderAnswer({ onEditEnd });
        const { iFrame } = chart().embed;
        iFrame.src = iFrame.src.replace('sessionId=s1&', '');
        postMessageToParent(iFrame.contentWindow, {
            type: EmbedEvent.MCPAnswerEditSaved,
            data: { convId: 'conv-1', messageId: 'msg-1', sessionId: 's2', genNo: 5 },
        });
        await tick();

        expect(onEditEnd).toHaveBeenCalledTimes(1);
        expect(onEditEnd.mock.calls[0][0].answer).toBeUndefined();
        expect(onEditEnd.mock.calls[0][0].editedAnswer).toMatchObject({ sessionId: 's2' });
    });

    test('forgets what a rebuilt agent answer was saved over once an in-frame edit is saved', async () => {
        await renderAnswer({}, ANSWER_SRC.replace('&tsmcpMessageId=msg-1', ''));
        const { iFrame } = chart().embed;
        iFrame.src += '&artifactId=answer-s0-1&artifactVersion=2';
        postMessageToParent(iFrame.contentWindow, {
            type: EmbedEvent.MCPAnswerEditSaved,
            data: { convId: 'conv-1', sessionId: 's2', genNo: 5 },
        });
        await tick();

        const params = new URLSearchParams(iFrame.src.split('#')[1].split('?')[1]);
        expect(params.get('sessionId')).toBe('s2');
        expect(params.has('artifactId')).toBe(false);
        expect(params.has('artifactVersion')).toBe(false);
    });

    test('keeps the frame as it is when an in-frame save has no ids', async () => {
        await renderAnswer({});
        const before = chart().embed.iFrame.src;
        postMessageToParent(chart().embed.iFrame.contentWindow, {
            type: EmbedEvent.MCPAnswerEditSaved,
            data: {},
        });
        await tick();

        expect(chart().embed.iFrame.src).toBe(before);
    });

    test.each([
        ['tells the app about the editor in the frame', '', true],
        ['does not when the source frame hid Edit', `&${Param.HideActions}=${encodeURIComponent('["edit"]')}`, undefined],
    ])('with the config kept off the URL, %s', async (_label, sourceParams, expected) => {
        await renderAnswer(
            { additionalFlags: { excludeConfigFromURL: true } },
            ANSWER_SRC.replace('&tsmcpConvId', `${sourceParams}&tsmcpConvId`),
        );

        // Sent in APP_INIT instead
        expect(chart().embed.initDataParams[Param.MCPAnswerEditInFrame]).toBe(expected);
        expect(editInFrame()).toBeNull();
    });

    test('keeps the edit options out of the frame URL', async () => {
        await renderAnswer({
            answerEditContainer: '#answer-editor',
            onEditStart: () => undefined,
            onEditEnd: () => undefined,
        });

        expect(chart().src).not.toMatch(/onEdit|answerEditContainer|answer-editor/);
    });

    test('opens the editor in the element on Edit', async () => {
        const onEditStart = jest.fn();
        await renderAnswer({ answerEditContainer: '#answer-editor', onEditStart });
        await clickEdit();

        expect(panel.contains(editor().embed.iFrame)).toBe(true);
        // Nothing else is added to the page, and it is left as it was.
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(document.body.style.overflow).toBe('');

        const editorUrl = new URL(editor().src);
        const [route, query] = editorUrl.hash.slice(1).split('?');
        expect(route).toBe('/embed/mcp-answer-edit');
        expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
            sessionId: 's1',
            genNo: '3',
            acSessionId: 'ac1',
            acGenNo: '2',
            convId: 'conv-1',
            messageId: 'msg-1',
        });
        const hidden = JSON.parse(editorUrl.searchParams.get(Param.HideActions)!);
        expect(hidden).toEqual(expect.arrayContaining([Action.Save, Action.Pin, Action.Share]));

        expect(onEditStart).toHaveBeenCalledWith({
            iframe: chart().embed.iFrame,
            answer: {
                convId: 'conv-1',
                messageId: 'msg-1',
                sessionId: 's1',
                genNo: 3,
                acSessionId: 'ac1',
                acGenNo: 2,
            },
        });
        // The observer left the editor frame alone.
        expect(embeds).toHaveLength(2);
    });

    test('opens the editor for a SpotQL answer, which has no AC session', async () => {
        await renderAnswer();
        await clickEdit({ ...EDIT_DATA, acSessionId: undefined, acGenNo: undefined });

        const query = new URLSearchParams(new URL(editor().src).hash.split('?')[1]);
        expect(query.get('sessionId')).toBe('s1');
        expect(query.has('acSessionId')).toBe(false);
        expect(query.has('acGenNo')).toBe(false);
    });

    test('passes on the artifact of an answer the app rebuilt itself', async () => {
        await renderAnswer();
        await clickEdit({
            ...EDIT_DATA, messageId: undefined, artifactId: 'answer-s0-1', artifactVersion: 2,
        });

        const query = new URLSearchParams(new URL(editor().src).hash.split('?')[1]);
        expect(query.get('artifactId')).toBe('answer-s0-1');
        expect(query.get('artifactVersion')).toBe('2');
        expect(new URL(chart().src).hash).not.toContain('artifact');
    });

    test('opens the editor for an answer that has no message', async () => {
        const onEditStart = jest.fn();
        await renderAnswer({ answerEditContainer: '#answer-editor', onEditStart });
        await clickEdit({ ...EDIT_DATA, messageId: undefined });

        const query = new URLSearchParams(new URL(editor().src).hash.split('?')[1]);
        expect(query.get('convId')).toBe('conv-1');
        expect(query.has('messageId')).toBe(false);
        expect(onEditStart).toHaveBeenCalledWith({
            iframe: chart().embed.iFrame,
            answer: expect.objectContaining({ convId: 'conv-1', messageId: undefined }),
        });
    });

    test.each([
        ['the conversation id', { convId: undefined }],
        ['the session id', { sessionId: undefined }],
        ['the generation number', { genNo: undefined }],
    ])('does not open without %s', async (_label, missing) => {
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
        await renderAnswer();
        await clickEdit({ ...EDIT_DATA, ...missing });

        expect(embeds).toHaveLength(1);
        expect(panel.querySelector('iframe')).toBeNull();
        expect(warnSpy).toHaveBeenCalled();
        warnSpy.mockRestore();
    });

    test('reports a failure and opens nothing when the element is missing', async () => {
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const onEditStart = jest.fn();
        const onEditEnd = jest.fn();
        await renderAnswer({ answerEditContainer: '#not-there', onEditStart, onEditEnd });
        await clickEdit();

        expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({
            status: 'failed',
            error: expect.stringContaining('answerEditContainer was not found'),
        }));

        expect(embeds).toHaveLength(1);
        expect(onEditStart).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('answerEditContainer was not found'));
        warnSpy.mockRestore();
    });

    test('reports a failure when the user is not signed in to the editor', async () => {
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const onEditEnd = jest.fn();
        await renderAnswer({ answerEditContainer: panel, onEditEnd });
        // The base class shows its login message and creates no iframe
        renderIFrameSpy.mockImplementation(async function (this: any) {
            this.handleInsertionIntoDOM('<div>Not logged in</div>');
        });
        await clickEdit();

        expect(onEditEnd).toHaveBeenCalledTimes(1);
        expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({
            status: 'failed',
            error: expect.stringContaining('not signed in'),
        }));
        expect(panel.childNodes).toHaveLength(0);
        warnSpy.mockRestore();
    });

    test('keeps Save and Pin out of the editor when the host lists them as visible', async () => {
        await renderAnswer({
            answerEditContainer: panel,
            visibleActions: [Action.Edit, Action.Save, Action.Pin],
        });
        await clickEdit();

        // A visibleActions list would win over the hidden actions
        const query = new URL(editor().src).searchParams;
        expect(query.has(Param.VisibleActions)).toBe(false);
        expect(JSON.parse(query.get(Param.HideActions))).toEqual(
            expect.arrayContaining([Action.Save, Action.Pin]),
        );
    });

    test('finds an element added after the renderer started', async () => {
        panel.remove();
        await renderAnswer();
        document.body.appendChild(panel);
        await clickEdit();

        expect(panel.contains(editor().embed.iFrame)).toBe(true);
    });

    test('ignores a second Edit while the editor is open', async () => {
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const onEditStart = jest.fn();
        await renderAnswer({ answerEditContainer: panel, onEditStart });
        await clickEdit();
        await clickEdit();

        expect(embeds).toHaveLength(2);
        expect(onEditStart).toHaveBeenCalledTimes(1);
        warnSpy.mockRestore();
    });

    test('reopens on Edit after the host removed the editor frame', async () => {
        const onEditEnd = jest.fn();
        await renderAnswer({ answerEditContainer: panel, onEditEnd });
        await clickEdit();
        editor().embed.iFrame.remove();
        await clickEdit();

        expect(onEditEnd).toHaveBeenCalledTimes(1);
        expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'discarded' }));
        expect(embeds).toHaveLength(3);
        expect(panel.querySelectorAll('iframe')).toHaveLength(1);
    });

    test('ignores Edit whose generation number is missing', async () => {
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
        await renderAnswer();
        await clickEdit({ ...EDIT_DATA, genNo: null });
        await clickEdit({ ...EDIT_DATA, genNo: '' });

        expect(embeds).toHaveLength(1);
        warnSpy.mockRestore();
    });

    test('drops the old AC ids when the saved edit has none', async () => {
        await renderAnswer();
        await clickEdit();
        await fromEditor(EmbedEvent.MCPAnswerEditSaved, { sessionId: 's1', genNo: 5 });

        const query = chart().embed.iFrame.src.split('#')[1].split('?')[1];
        expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
            sessionId: 's1',
            genNo: '5',
            tsmcpConvId: 'conv-1',
            tsmcpMessageId: 'msg-1',
        });
    });

    test('takes the creation time off the answer page once an edit is saved', async () => {
        // Left there, the page would check the saved answer again and,
        // once the original is 7 hours old, rebuild it without need.
        const release = jest.spyOn(authInstance, 'getReleaseVersion').mockReturnValue('27.3.0.cl');
        const createdAt = () => new URLSearchParams(
            chart().embed.iFrame.src.split('#')[1].split('?')[1],
        ).get(Param.TsmcpCreatedAt);
        await renderAnswer(undefined, ANSWER_SRC.replace('#', `&${Param.TsmcpCreatedAt}=1000#`));
        expect(createdAt()).toBe('1000');

        await clickEdit();
        await fromEditor(EmbedEvent.MCPAnswerEditSaved, { sessionId: 's1', genNo: 5 });
        expect(createdAt()).toBeNull();
        release.mockRestore();
    });

    test('shows the saved answer and removes the editor when the edit is saved', async () => {
        const onEditEnd = jest.fn();
        await renderAnswer({ answerEditContainer: panel, onEditEnd });
        await clickEdit();
        const srcBeforeHash = chart().embed.iFrame.src.split('#')[0];
        await fromEditor(EmbedEvent.MCPAnswerEditSaved, {
            convId: 'conv-1',
            messageId: 'msg-1',
            sessionId: 's1',
            genNo: 5,
            acSessionId: 'ac1',
            acGenNo: 3,
        });

        // The app saved it; the SDK saves nothing itself.
        expect(fetchMock.mock.calls.some(([, request]) => request?.method === 'POST')).toBe(false);
        expect(panel.isConnected).toBe(true);
        expect(panel.querySelector('iframe')).toBeNull();
        const [beforeHash, hash] = chart().embed.iFrame.src.split('#');
        // Only the hash changes, so the page inside is not reloaded.
        expect(beforeHash).toBe(srcBeforeHash);
        const [route, query] = hash.split('?');
        expect(route).toBe('/embed/conv-assist-answer');
        expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
            sessionId: 's1',
            genNo: '5',
            tsmcpConvId: 'conv-1',
            tsmcpMessageId: 'msg-1',
            acSessionId: 'ac1',
            acGenNo: '3',
        });
        expect(onEditEnd).toHaveBeenCalledTimes(1);
        expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({
            iframe: chart().embed.iFrame,
            status: 'saved',
            editedAnswer: {
                convId: 'conv-1',
                messageId: 'msg-1',
                sessionId: 's1',
                genNo: 5,
                acSessionId: 'ac1',
                acGenNo: 3,
            },
        }));
    });

    test('has moved the frame and removed the editor when onEditEnd runs', async () => {
        const seen: { src: string; hasEditor: boolean }[] = [];
        await renderAnswer({
            answerEditContainer: panel,
            onEditEnd: ({ iframe }) => {
                seen.push({ src: iframe.src, hasEditor: !!panel.querySelector('iframe') });
            },
        });
        await clickEdit();
        await fromEditor(EmbedEvent.MCPAnswerEditSaved, { sessionId: 's2', genNo: 5 });

        expect(seen).toEqual([{ src: expect.stringContaining('sessionId=s2'), hasEditor: false }]);
    });

    test('closes the editor but leaves the answer when the saved edit has no session', async () => {
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const onEditEnd = jest.fn();
        await renderAnswer({ answerEditContainer: panel, onEditEnd });
        await clickEdit();
        const before = chart().embed.iFrame.src;
        await fromEditor(EmbedEvent.MCPAnswerEditSaved, { convId: 'conv-1', messageId: 'msg-1' });

        expect(panel.querySelector('iframe')).toBeNull();
        expect(chart().embed.iFrame.src).toBe(before);
        expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'saved' }));
        expect(onEditEnd.mock.calls[0][0].editedAnswer).toBeUndefined();
        warnSpy.mockRestore();
    });

    test('removes the editor when the answer frame left the page meanwhile', async () => {
        await renderAnswer();
        await clickEdit();
        const chartFrame = chart().embed.iFrame as HTMLIFrameElement;
        const before = chartFrame.src;
        chartFrame.remove();
        await fromEditor(EmbedEvent.MCPAnswerEditSaved, { sessionId: 's1', genNo: 5 });

        expect(panel.querySelector('iframe')).toBeNull();
        expect(chartFrame.src).toBe(before);
    });

    test.each([
        [{ status: 'unchanged' }, 'unchanged'],
        [{ status: 'discarded' }, 'discarded'],
        [{}, 'discarded'],
    ])('removes the editor and leaves the answer alone on close %j', async (data, status) => {
        const onEditEnd = jest.fn();
        await renderAnswer({ answerEditContainer: panel, onEditEnd });
        await clickEdit();
        const before = chart().embed.iFrame.src;
        await fromEditor(EmbedEvent.MCPAnswerEditClose, data);

        expect(panel.querySelector('iframe')).toBeNull();
        expect(chart().embed.iFrame.src).toBe(before);
        expect(onEditEnd).toHaveBeenCalledTimes(1);
        expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status }));
    });

    test('can be opened again after an edit ended', async () => {
        await renderAnswer();
        await clickEdit();
        await fromEditor(EmbedEvent.MCPAnswerEditClose, { status: 'discarded' });
        await clickEdit();

        expect(embeds).toHaveLength(3);
        expect(panel.querySelectorAll('iframe')).toHaveLength(1);
    });

    test('removes an editor that fails to load', async () => {
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const onEditEnd = jest.fn();
        await renderAnswer({ answerEditContainer: panel, onEditEnd });
        renderIFrameSpy.mockImplementationOnce(async function (this: any) {
            this.handleInsertionIntoDOM(document.createElement('iframe'));
            throw new Error('no editor');
        });
        await clickEdit();

        expect(panel.querySelector('iframe')).toBeNull();
        expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', error: 'no editor' }));
        warnSpy.mockRestore();
    });

    test('keeps going when a host callback throws', async () => {
        const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
        await renderAnswer({
            answerEditContainer: panel,
            onEditStart: () => { throw new Error('start'); },
            onEditEnd: () => { throw new Error('end'); },
        });
        await clickEdit();
        expect(panel.querySelector('iframe')).not.toBeNull();
        await fromEditor(EmbedEvent.MCPAnswerEditClose, {});

        expect(panel.querySelector('iframe')).toBeNull();
        expect(errorSpy).toHaveBeenCalledTimes(2);
        errorSpy.mockRestore();
    });

    test('stopping the renderer ends the open edit, and frames already rendered can still be edited', async () => {
        const onEditEnd = jest.fn();
        await renderAnswer({ answerEditContainer: panel, onEditEnd });
        await clickEdit();
        observer.disconnect();

        expect(panel.querySelector('iframe')).toBeNull();
        expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'discarded' }));

        await clickEdit();
        expect(panel.querySelector('iframe')).not.toBeNull();
    });
});
