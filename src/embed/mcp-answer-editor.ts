/**
 * The answer editor that `startAutoMCPFrameRenderer` opens in an element of the
 * host page, and the ids and callbacks of an edit.
 */
import {
    Action,
    AnswerEditIds,
    AutoMCPFrameRendererViewConfig,
    DOMSelector,
    EmbedEvent,
    MCPAnswerEditDetail,
    MCPAnswerEditEndDetail,
    Param,
} from '../types';
import { getDOMNode, getQueryParamString } from '../utils';
import { logger } from '../utils/logger';
import {
    AnswerArtifactRef,
    AnswerSessionParams,
    toArtifactParams,
    toGenNo,
    unionHideActions,
} from './mcp-answer-source';
import { TsEmbed } from './ts-embed';

/**
 * Route of the full-page answer editor. It edits the answer session of the
 * frame Edit was clicked on, and has its own Done and Discard.
 */
const ANSWER_EDITOR_ROUTE = '/embed/mcp-answer-edit';

/**
 * Hidden in the editor so the user cannot save the answer anywhere else:
 * Done is the only way out with the edit.
 */
const ANSWER_EDITOR_HIDDEN_ACTIONS = [
    Action.Save,
    Action.SaveAsView,
    Action.Pin,
    Action.Share,
    Action.MakeACopy,
    Action.EditACopy,
];

/**
 * Nodes the renderer and the editor inserted, plus any iframes inside them. The
 * observer skips them so their own output can never be picked up as a new MCP
 * iframe, whatever the `src` carries.
 */
export const renderedFrames = new WeakSet<Node>();

/**
 * Edit options and state shared by the frames of one
 * `startAutoMCPFrameRenderer` call.
 */
export interface EditSession {
    /**
     * Set when the host gave an element to edit in. One for all frames of
     * the call, so only one edit can be open.
     */
    editor?: AnswerEditor;
    onEditStart?: AutoMCPFrameRendererViewConfig['onEditStart'];
    onEditEnd?: AutoMCPFrameRendererViewConfig['onEditEnd'];
}

/**
 * Reads the answer's ids from an Edit or saved-edit event. The message id and
 * the AC ids are optional, because not every answer has them.
 *
 * @returns The ids, or `undefined` when a required one is missing.
 */
export function readEditIds(data: any): AnswerEditIds | undefined {
    const genNo = toGenNo(data?.genNo);
    if (
        typeof data?.convId !== 'string' || !data.convId
        || typeof data?.sessionId !== 'string' || !data.sessionId
        || !genNo
    ) {
        return undefined;
    }
    const acGenNo = toGenNo(data.acGenNo);
    return {
        convId: data.convId,
        // Not every answer has a conversation message.
        messageId: typeof data.messageId === 'string' && data.messageId ? data.messageId : undefined,
        sessionId: data.sessionId,
        genNo: Number(genNo),
        acSessionId: typeof data.acSessionId === 'string' && data.acSessionId ? data.acSessionId : undefined,
        acGenNo: acGenNo ? Number(acGenNo) : undefined,
    };
}

/** Turns answer ids into the answer route's hash params. */
export function toEditedSessionParams(ids: AnswerEditIds): Partial<AnswerSessionParams> {
    return {
        sessionId: ids.sessionId,
        genNo: String(ids.genNo),
        acSessionId: ids.acSessionId,
        acGenNo: ids.acGenNo === undefined ? undefined : String(ids.acGenNo),
    };
}

/**
 * The answer editor's frame. A plain embed of the editor route, with the
 * renderer's embed and auth params.
 */
class AnswerEditorFrame extends TsEmbed {
    /** Fills the host's element, whatever frame size the renderer was given. */
    constructor(container: HTMLElement, viewConfig: AutoMCPFrameRendererViewConfig) {
        super(container, {
            ...viewConfig,
            embedComponentType: 'auto-frame-renderer',
            frameParams: { ...viewConfig.frameParams, width: '100%', height: '100%' },
        });
    }

    /**
     * Hides the editor's own save, pin and share actions. An integrator's
     * `visibleActions` allowlist is dropped here, since it could bring them
     * back.
     */
    protected getEmbedParamsObject() {
        const queryParams = super.getEmbedParamsObject();
        delete queryParams[Param.VisibleActions];
        queryParams[Param.HideActions] = unionHideActions(
            queryParams[Param.HideActions],
            ANSWER_EDITOR_HIDDEN_ACTIONS,
        );
        return queryParams;
    }

    private destroyed = false;

    /** Whether the host took the editor off the page after it loaded. */
    public isRemovedByHost(): boolean {
        return this.isRendered && !this.iFrame?.isConnected;
    }

    /** Keeps the observer from ever treating the editor frame as new. */
    protected handleInsertionIntoDOM(child: string | Node): void {
        // Closed while it was still waiting to load: stay off the page.
        if (this.destroyed) {
            return;
        }
        super.handleInsertionIntoDOM(child);
        if (this.insertedDomEl) {
            renderedFrames.add(this.insertedDomEl);
        }
    }

    /**
     * Loads the editor with an answer.
     *
     * @param rebuiltFrom - The artifact to save over. Needed for a rebuilt
     *   answer, because no artifact points at its new session.
     */
    public async load(ids: AnswerEditIds, rebuiltFrom?: AnswerArtifactRef): Promise<void> {
        if (this.shouldWaitForRenderPromise) {
            await this.isReadyForRenderPromise;
        }
        const params = new URLSearchParams();
        Object.entries({
            ...toEditedSessionParams(ids),
            convId: ids.convId,
            messageId: ids.messageId,
            ...toArtifactParams(rebuiltFrom),
        }).forEach(([key, value]) => {
            if (value !== undefined) {
                params.set(key, value);
            }
        });
        // Serialized the way the answer frames are.
        const query = getQueryParamString(this.getUrlQueryParamsObject(), true);
        const basePath = this.getEmbedBasePath(query ? `?${query}` : '');
        await this.renderIFrame(`${basePath}${ANSWER_EDITOR_ROUTE}?${params}`);
        if (this.destroyed) {
            return;
        }
        // The base class shows its login message here instead of failing
        if (!this.iFrame) {
            throw new Error('The user is not signed in, or the frame could not be created');
        }
        this.isRendered = true;
    }

    /**
     * Also removes a frame that never finished loading, which the base class
     * leaves in place. In a host's own element nothing else would remove it.
     */
    public destroy(): void {
        if (this.isRemovedByHost()) {
            // Nothing to tell a frame that is off the page.
            this.isRendered = false;
        }
        const neverLoaded = !this.isRendered;
        this.destroyed = true;
        super.destroy();
        if (neverLoaded && this.insertedDomEl instanceof Node) {
            this.insertedDomEl.parentNode?.removeChild(this.insertedDomEl);
        }
    }
}

/** An answer editor that is open. */
interface OpenAnswerEdit {
    /** What onEditStart was given; onEditEnd gets it too. */
    detail: MCPAnswerEditDetail;
    editor: AnswerEditorFrame;
}

/**
 * Opens the answer editor in the host page's own element, for all frames of
 * one renderer. The editor brings its Done and Discard, saves the edit itself
 * and says how it ended. The answer frame stays on the page the whole time
 * and is pointed at the saved session afterwards. The element is the host's
 * and must be kept for the editor alone: opening the editor empties it.
 */
export class AnswerEditor {
    private current: OpenAnswerEdit | null = null;

    /**
     * @param viewConfig - The renderer's embed config, without the edit
     *   options, for the editor frame.
     * @param session - The edit callbacks of the renderer.
     * @param container - The host's element, looked up on every Edit.
     */
    constructor(
        private viewConfig: AutoMCPFrameRendererViewConfig,
        private session: EditSession,
        private container: DOMSelector,
    ) {}

    /**
     * Opens the editor on an answer. Ignored while another edit is open.
     *
     * @param onSaved - Shows the saved edit in the answer frame. Runs before
     *   `onEditEnd`, so the host reads the new URL there.
     */
    public open(
        iframe: HTMLIFrameElement,
        answer: AnswerEditIds,
        onSaved: (saved: AnswerEditIds) => void,
        rebuiltFrom?: AnswerArtifactRef,
    ): void {
        if (this.current?.editor.isRemovedByHost()) {
            // The host removed the editor frame, its way to cancel an editor
            // that never reported back (a sign-in or error page, say).
            this.close('discarded');
        }
        if (this.current) {
            logger.warn('[AutoFrameRenderer] The answer editor is already open; ignoring Edit.');
            return;
        }
        const container = getDOMNode(this.container);
        if (!container) {
            const error = 'answerEditContainer was not found; the answer editor was not opened.';
            logger.warn(`[AutoFrameRenderer] ${error}`);
            reportEditEnd(this.session, { iframe, answer, status: 'failed', error });
            return;
        }
        const editor = new AnswerEditorFrame(container, this.viewConfig);
        const edit: OpenAnswerEdit = {
            detail: { iframe, answer },
            editor,
        };
        this.current = edit;

        editor.on(EmbedEvent.MCPAnswerEditSaved, (payload: any) => {
            if (this.current !== edit) {
                return;
            }
            const saved = readEditIds({
                ...(payload?.data ?? payload),
                convId: answer.convId,
                messageId: answer.messageId,
            });
            if (saved) {
                onSaved(saved);
            } else {
                logger.warn('[AutoFrameRenderer] The saved edit came without its session; the answer frame was not refreshed.');
            }
            this.close('saved', saved ? { editedAnswer: saved } : {});
        });
        editor.on(EmbedEvent.MCPAnswerEditClose, (payload: any) => {
            if (this.current === edit) {
                const status = (payload?.data ?? payload)?.status;
                this.close(status === 'unchanged' ? 'unchanged' : 'discarded');
            }
        });
        editor.load(answer, rebuiltFrom).catch((e) => {
            logger.warn(`[AutoFrameRenderer] The answer editor failed to load: ${e}`);
            if (this.current === edit) {
                this.close('failed', { error: e instanceof Error ? e.message : String(e) });
            }
        });

        try {
            this.session.onEditStart?.(edit.detail);
        } catch (e) {
            logger.error('[AutoFrameRenderer] onEditStart failed', e);
        }
    }

    /** Removes the editor, if one is open, and reports how the edit ended. */
    public close(
        status: MCPAnswerEditEndDetail['status'],
        result: Pick<MCPAnswerEditEndDetail, 'editedAnswer' | 'error'> = {},
    ): void {
        const edit = this.current;
        if (!edit) {
            return;
        }
        this.current = null;
        edit.editor.destroy();
        reportEditEnd(this.session, { ...edit.detail, status, ...result });
    }
}

/** Calls the host's `onEditEnd`. An error in it must not break the renderer. */
export function reportEditEnd(session: EditSession | undefined, detail: MCPAnswerEditEndDetail): void {
    try {
        session?.onEditEnd?.(detail);
    } catch (e) {
        logger.error('[AutoFrameRenderer] onEditEnd failed', e);
    }
}
