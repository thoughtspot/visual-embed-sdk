const {
    buildReport,
    main,
    oldestSdkTag,
    parseActions,
    parseArgs,
    parseRelease,
    releaseOf,
    toAsciiDoc,
    toMarkdown,
} = require('./list-new-actions');

const member = (name, doc) => `
    /**
${doc.split('\n').map((line) => `     * ${line}`.trimEnd()).join('\n')}
     */
    ${name} = '${name.toLowerCase()}',`;

const source = (...members) => `
export enum Other {
    Ignored = 'ignored',
}
export enum Action {${members.join('')}
}`;

const tagged = (name, sdk, cloud, text = `The ${name} button.`) => member(
    name,
    `${text}\n@version SDK: ${sdk} | ThoughtSpot Cloud: ${cloud}.0.cl`,
);

const names = (entries) => entries.map(({ name }) => name);

describe('parseArgs', () => {
    test('reads the release and defaults to markdown', () => {
        expect(parseArgs(['--release', '26.12'])).toEqual({ release: '26.12', format: 'markdown' });
        expect(parseArgs(['--release=27.1', '--format=json'])).toEqual({ release: '27.1', format: 'json' });
    });

    test.each([
        ['a missing release', []],
        ['an unknown format', ['--release', '26.12', '--format', 'xml']],
        ['an unknown option', ['--release', '26.12', '--fromat', 'json']],
    ])('rejects %s', (_, argv) => {
        expect(() => parseArgs(argv)).toThrow();
    });
});

describe('parseRelease', () => {
    test.each(['26.12', '26.12.0', '26.12.0.cl', ' 26.12 '])('normalizes %p', (input) => {
        expect(parseRelease(input)).toBe('26.12');
    });

    test.each(['26', 'latest', '26.12; ls', '10.1.0.sw'])('rejects %p', (input) => {
        expect(() => parseRelease(input)).toThrow('Invalid release');
    });
});

describe('parseActions', () => {
    test('reads name, value, description and versions from the Action enum only', () => {
        const doc = 'The **Save** button,\nsee {@link Action.Edit}.\n\nMore detail.\n'
            + '@version SDK: 1.55.0 | ThoughtSpot Cloud: 26.12.0.cl\n@example\n```js\nx\n```';
        expect(parseActions(source(member('Save', doc)))).toEqual([{
            name: 'Save',
            value: 'save',
            description: 'The **Save** button, see `Action.Edit`.\n\nMore detail.',
            sdkVersion: '1.55.0',
            thoughtSpotVersion: '26.12.0.cl',
        }]);
    });

    test('leaves out hidden actions', () => {
        expect(parseActions(source(member('Secret', '@hidden'), tagged('Shown', '1.55.0', '26.12'))))
            .toMatchObject([{ name: 'Shown' }]);
    });

    test('keeps actions with no doc comment', () => {
        expect(parseActions("export enum Action { Bare = 'bare' }")).toEqual([
            { name: 'Bare', value: 'bare', description: '', sdkVersion: null, thoughtSpotVersion: null },
        ]);
    });

    test('fails loudly when the enum is missing', () => {
        expect(() => parseActions('export enum Other {}')).toThrow('Action enum');
    });
});

describe('oldestSdkTag', () => {
    test('picks the lowest stable SDK version, comparing numbers', () => {
        const tags = ['v1.100.0', 'v1.50.10', 'v1.50.9', 'v1.50.8-beta.1', 'objectSearchEmbedTag', ''];
        expect(oldestSdkTag(tags)).toBe('v1.50.9');
    });

    test('returns null when there are no SDK tags', () => {
        expect(oldestSdkTag(['objectSearchEmbedTag', ''])).toBeNull();
    });
});

describe('releaseOf', () => {
    test.each([
        ['both versions match', '1.55.0', '26.12.0.cl', '26.12'],
        ['the SDK came first', '1.55.0', '27.2.0.cl', '27.2'],
        ['the ThoughtSpot feature came first', '1.52.1', '26.5.0.cl', '26.9'],
        ['the feature is from an older year', '1.56.0', '26.12.0.cl', '27.1'],
        ['months have different lengths', '1.53.0', '26.9.0.cl', '26.10'],
        ['the SDK predates the lockstep versions', '1.32.0', '10.1.0.cl, 10.1.0.sw', '10.1'],
        ['any ThoughtSpot version works', '1.55.0', '*', '26.12'],
        ['the SDK version is pending', '%NEXT_SDK_VERSION%', '27.1.0.cl', '27.1'],
        ['there is no ThoughtSpot version', '1.55.0', null, null],
    ])('is the first release with both the SDK and the feature when %s', (_, sdkVersion, thoughtSpotVersion, release) => {
        expect(releaseOf({ sdkVersion, thoughtSpotVersion })).toBe(release);
    });
});

describe('buildReport', () => {
    const build = (current, { release = '26.12', knownNames = null } = {}) => buildReport({
        release, current: parseActions(source(...current)), knownNames,
    });

    test('lists an action in exactly one release', () => {
        const current = [
            tagged('Matching', '1.55.0', '26.12'),
            tagged('BackDated', '1.55.0', '26.5'),
            tagged('SdkFirst', '1.55.0', '27.2'),
        ];
        expect(names(build(current).actions)).toEqual(['Matching', 'BackDated']);
        expect(names(build(current, { release: '26.5' }).actions)).toEqual([]);
        expect(names(build(current, { release: '27.2' }).actions)).toEqual(['SdkFirst']);
        expect(build(current).checks).toEqual([]);
    });

    test('does not confuse 26.1 with 26.12', () => {
        expect(names(build([tagged('A', '1.55.0', '26.12')], { release: '26.1' }).actions)).toEqual([]);
    });

    test.each(['26.10', '26.12', '27.1'])('flags a new untagged action in every report, such as %s', (release) => {
        const current = [member('New', 'New button.'), member('Legacy', 'Old button.')];
        expect(build(current, { release, knownNames: ['Legacy'] }).checks).toEqual([
            { name: 'New', problem: expect.stringContaining('No ThoughtSpot version') },
        ]);
    });

    test('flags a listed action with no description', () => {
        const report = build([tagged('Blank', '1.55.0', '26.12', '')]);
        expect(names(report.actions)).toEqual(['Blank']);
        expect(report.checks).toEqual([{ name: 'Blank', problem: expect.stringContaining('No description') }]);
    });

    test('flags a pending SDK version when the action could still land in this release', () => {
        const report = build([
            tagged('BackDated', '%NEXT_SDK_VERSION%', '26.5'),
            tagged('OnTime', '%NEXT_SDK_VERSION%', '26.12'),
            tagged('Future', '%NEXT_SDK_VERSION%', '27.2'),
        ]);
        expect(names(report.actions)).toEqual(['OnTime']);
        expect(report.checks).toEqual([
            { name: 'BackDated', problem: expect.stringContaining('SDK version is not set yet') },
        ]);
    });
});

describe('toMarkdown', () => {
    const render = (...members) => toMarkdown(buildReport({
        release: '26.12', current: parseActions(source(...members)), knownNames: [],
    }));

    test('renders one row per action with the first paragraph, escaping pipes', () => {
        expect(render(tagged('Save', '1.55.0', '26.12', 'Save | keep.\n\nInternal detail.'))).toContain(
            '| `Action.Save` | `save` | Save \\| keep. | 26.12.0.cl | 1.55.0 | To confirm |',
        );
    });

    test('escapes backslashes and pipes in every free-text cell', () => {
        const doc = 'Path C:\\x | y.\n@version SDK: 1.55.0 | ThoughtSpot Cloud: 26.12.0.cl | 10.1.0.sw';
        expect(render(member('Save', doc))).toContain('| Path C:\\\\x \\| y. | 26.12.0.cl \\| 10.1.0.sw | 1.55.0 |');
    });

    test('names the pending SDK version in words', () => {
        expect(render(tagged('Save', '%NEXT_SDK_VERSION%', '26.12'))).toContain('| Next SDK release |');
    });

    test('says so when there is nothing to list', () => {
        expect(render()).toContain('No actions are tagged for 26.12');
    });
});

describe('toAsciiDoc', () => {
    const render = (...members) => toAsciiDoc(buildReport({
        release: '26.12', current: parseActions(source(...members)), knownNames: [],
    }));

    test('renders a table in the style of the docs repo', () => {
        const text = render(tagged('SaveView', '1.55.0', '26.12', 'Save | keep.\n\nInternal detail.'));
        expect(text).toContain("[options='header']\n|===\n");
        expect(text).toContain(
            '|xref:Action.adoc#_saveview[`Action.SaveView`] |To confirm |Save \\| keep. |26.12.0.cl |1.55.0\n|===',
        );
    });

    test('keeps the checks out of the published page, as comments', () => {
        expect(render(member('Untagged', 'x'))).toMatch(/^\/\/ .*Action\.Untagged.*No ThoughtSpot version/m);
    });
});

describe('main', () => {
    const files = {
        'v1.54.0': source(member('Old', 'Old button.')),
        current: source(member('Old', 'Old button.'), tagged('Fresh', '1.55.0', '26.12'), member('Untagged', 'x')),
    };
    const repo = {
        readCurrent: () => files.current,
        listTags: () => Object.keys(files).filter((name) => name !== 'current'),
        readAtTag: (tag) => files[tag],
    };

    test('prints JSON, checking untagged actions against the oldest SDK release', () => {
        const print = jest.fn();
        main(['--release', '26.12', '--format', 'json'], repo, print);
        const report = JSON.parse(print.mock.calls[0][0]);
        expect(names(report.actions)).toEqual(['Fresh']);
        expect(report.comparedWith).toBe('v1.54.0');
        expect(names(report.checks)).toEqual(['Untagged']);
    });

    test('prints AsciiDoc', () => {
        const print = jest.fn();
        main(['--release', '26.12', '--format', 'asciidoc'], repo, print);
        expect(print.mock.calls[0][0]).toContain('|===');
    });

    test('warns in the report when untagged actions could not be checked', () => {
        const print = jest.fn();
        main(['--release', '26.12'], { ...repo, listTags: () => [] }, print);
        expect(print.mock.calls[0][0]).toContain('could not be checked');
    });

    test('reads this repository by default', () => {
        const print = jest.fn();
        main(['--release', '26.11', '--format', 'json'], undefined, print);
        expect(names(JSON.parse(print.mock.calls[0][0]).actions)).toContain('EditLiveboard');
    });
});
