/**
 * Lists the `Action` enum members that are new in a ThoughtSpot Cloud release,
 * for the "What's new" docs page.
 *
 * An action is new in the first release that has both the SDK version and the
 * ThoughtSpot version in its `@version` tag. Merge dates are not used: actions
 * often merge a release or two before the one they ship in.
 *
 * Usage:
 *   node scripts/list-new-actions.js --release 26.12 [--format markdown|asciidoc|json]
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { parseArgs: parseNodeArgs } = require('util');
const ts = require('typescript');
const { PLACEHOLDER_TOKEN, expectedCloudVersion } = require('./resolve-version-placeholders');

const REPO_ROOT = path.join(__dirname, '..');
const TYPES_FILE = 'src/types.ts';
const RELEASE = /^(\d+\.\d+)(?:\.\d+(?:\.cl)?)?$/;
const CLOUD_RELEASE = /\b(\d+\.\d+)\.\d+\.cl\b/;
const SDK_TAG = /^v1\.\d+\.\d+$/;

function parseArgs(argv) {
    const { values } = parseNodeArgs({
        args: argv,
        options: { release: { type: 'string' }, format: { type: 'string', default: 'markdown' } },
    });
    if (!values.release) {
        throw new Error('Pass a release, e.g. --release 26.12');
    }
    const formats = Object.keys(FORMATTERS);
    if (!formats.includes(values.format)) {
        throw new Error(`Unknown format "${values.format}". Use one of: ${formats.join(', ')}`);
    }
    return { release: values.release, format: values.format };
}

function parseRelease(input) {
    const match = input.trim().match(RELEASE);
    if (!match) {
        throw new Error(`Invalid release "${input}". Use a Cloud release such as 26.12`);
    }
    return match[1];
}

function parseVersionTag(text) {
    const [sdk, ...thoughtSpot] = text.split('|');
    const afterLabel = (part) => part.replace(/^[^:]*:/, '').trim() || null;
    return {
        sdkVersion: afterLabel(sdk),
        thoughtSpotVersion: afterLabel(thoughtSpot.join('|')),
    };
}

function cleanDescription(text) {
    return text
        .replace(/\{@link\s+([^}\s]+)[^}]*\}/g, '`$1`')
        .split(/\n\s*\n/)
        .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n\n');
}

function parseActions(sourceText) {
    const sourceFile = ts.createSourceFile('types.ts', sourceText, ts.ScriptTarget.Latest, true);
    const actionEnum = sourceFile.statements.find(
        (node) => ts.isEnumDeclaration(node) && node.name.text === 'Action',
    );
    if (!actionEnum) {
        throw new Error(`Could not find the Action enum in ${TYPES_FILE}`);
    }

    return actionEnum.members.flatMap((member) => {
        const tags = ts.getJSDocTags(member);
        if (tags.some((tag) => tag.tagName.text === 'hidden')) {
            return [];
        }
        const doc = ts.getJSDocCommentsAndTags(member).find(ts.isJSDoc);
        const version = tags.find((tag) => tag.tagName.text === 'version');
        return [{
            name: member.name.text,
            value: member.initializer.text,
            description: cleanDescription(ts.getTextOfJSDocComment(doc?.comment) || ''),
            ...parseVersionTag(ts.getTextOfJSDocComment(version?.comment) || ''),
        }];
    });
}

function compareVersions(a, b) {
    return a.localeCompare(b, 'en', { numeric: true });
}

function oldestSdkTag(tags) {
    return tags.filter((tag) => SDK_TAG.test(tag)).sort(compareVersions)[0] ?? null;
}

function cloudRelease(version) {
    return version?.match(CLOUD_RELEASE)?.[1] ?? null;
}

function releaseOf({ sdkVersion, thoughtSpotVersion }) {
    if (!thoughtSpotVersion) {
        return null;
    }
    const releases = [
        cloudRelease(thoughtSpotVersion),
        sdkVersion && cloudRelease(expectedCloudVersion(sdkVersion)),
    ];
    return releases.filter(Boolean).sort(compareVersions).at(-1) ?? null;
}

function buildReport({ release, current, knownNames }) {
    const actions = current.filter((action) => releaseOf(action) === release);

    const checks = current.flatMap((action) => {
        const isListed = actions.includes(action);
        const isUntagged = !action.thoughtSpotVersion
            && knownNames !== null
            && !knownNames.includes(action.name);
        const actionRelease = releaseOf(action);
        const mayStillLand = action.sdkVersion === PLACEHOLDER_TOKEN
            && actionRelease !== null
            && compareVersions(actionRelease, release) < 0;

        return [
            isUntagged && 'No ThoughtSpot version in its `@version` tag, so it is not listed for any release',
            (isListed || isUntagged) && !action.description && 'No description',
            mayStillLand && 'Its SDK version is not set yet, so it may be new in this release. '
                + 'Run this again after the next SDK release',
        ].filter(Boolean).map((problem) => ({ name: action.name, problem }));
    });
    return { release, actions, checks };
}

function escapeCell(text) {
    return text.replace(/[\\|]/g, '\\$&');
}

function tableCells(action) {
    return {
        description: escapeCell(action.description.split('\n\n')[0]),
        thoughtSpotVersion: escapeCell(action.thoughtSpotVersion),
        embedTypes: 'To confirm',
        sdkVersion: action.sdkVersion === PLACEHOLDER_TOKEN ? 'Next SDK release' : action.sdkVersion,
    };
}

function noteLines({ comparedWith, actions, checks }) {
    return [
        ...checks.map(({ name, problem }) => `\`Action.${name}\`: ${problem}.`),
        ...(actions.length > 0
            ? ['Embed types are not recorded in the SDK. Confirm them with the Embed team.']
            : []),
        ...(comparedWith
            ? []
            : ['New actions with no version tag could not be checked: no SDK release tags were found.']),
    ];
}

function toMarkdown(report) {
    const { release, actions } = report;
    const table = actions.length === 0
        ? [`No actions are tagged for ${release}.`]
        : [
            '| Action | Value | Description | ThoughtSpot version | SDK version | Embed types |',
            '|---|---|---|---|---|---|',
            ...actions.map((action) => {
                const { description, thoughtSpotVersion, embedTypes, sdkVersion } = tableCells(action);
                return `| \`Action.${action.name}\` | \`${action.value}\` | ${description} `
                    + `| ${thoughtSpotVersion} | ${sdkVersion} | ${embedTypes} |`;
            }),
        ];
    const notes = noteLines(report);
    return [
        `## New Embed SDK actions in ${release}`,
        '',
        ...table,
        '',
        '### Check before publishing',
        '',
        ...(notes.length > 0 ? notes.map((note) => `- ${note}`) : ['No problems found.']),
    ].join('\n');
}

function toAsciiDoc(report) {
    const { release, actions } = report;
    const table = actions.length === 0
        ? [`// No actions are tagged for ${release}.`]
        : [
            '[width="100%" cols="3,2,5,2,2"]',
            "[options='header']",
            '|===',
            '|Action ID |Required SDK library |Description |ThoughtSpot version |SDK version',
            ...actions.map((action) => {
                const { description, thoughtSpotVersion, embedTypes, sdkVersion } = tableCells(action);
                return `|xref:Action.adoc#_${action.name.toLowerCase()}[\`Action.${action.name}\`] |${embedTypes} `
                    + `|${description} |${thoughtSpotVersion} |${sdkVersion}`;
            }),
            '|===',
        ];
    return [...noteLines(report).map((note) => `// Check: ${note}`), ...table].join('\n');
}

const FORMATTERS = {
    markdown: toMarkdown,
    asciidoc: toAsciiDoc,
    json: (report) => JSON.stringify(report, null, 2),
};

const git = (...args) => execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
});

const localRepo = {
    readCurrent: () => fs.readFileSync(path.join(REPO_ROOT, TYPES_FILE), 'utf8'),
    listTags: () => git('tag', '--list', 'v*').split('\n'),
    readAtTag: (tag) => git('show', `${tag}:${TYPES_FILE}`),
};

function main(argv = process.argv.slice(2), repo = localRepo, print = console.log) {
    const args = parseArgs(argv);
    const release = parseRelease(args.release);
    const baseline = oldestSdkTag(repo.listTags());

    const report = {
        comparedWith: baseline,
        ...buildReport({
            release,
            current: parseActions(repo.readCurrent()),
            knownNames: baseline && parseActions(repo.readAtTag(baseline)).map(({ name }) => name),
        }),
    };
    print(FORMATTERS[args.format](report));
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(`✖ ${error.message}`);
        process.exit(1);
    }
}

module.exports = {
    buildReport,
    main,
    oldestSdkTag,
    parseActions,
    parseArgs,
    parseRelease,
    releaseOf,
    toAsciiDoc,
    toMarkdown,
};
