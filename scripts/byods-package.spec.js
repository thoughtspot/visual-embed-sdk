const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const cjsValues = require('../byods/index.cjs');

const loadEsmValues = () => {
    const url = pathToFileURL(path.join(ROOT, 'byods/index.mjs')).href;
    const output = execFileSync(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            `import * as m from ${JSON.stringify(url)}; process.stdout.write(JSON.stringify(m));`,
        ],
        { encoding: 'utf8' },
    );
    return JSON.parse(output);
};

describe('byods subpath', () => {
    test('every exported path exists and is packed', () => {
        const paths = [
            ...Object.values(pkg.exports['./byods']),
            ...pkg.typesVersions['*'].byods,
        ];
        paths.forEach((p) => expect(fs.existsSync(path.join(ROOT, p))).toBe(true));
        expect(pkg.files).toContain('byods/**');
    });

    test('ESM and CommonJS builds export the same values', () => {
        expect(loadEsmValues()).toEqual({ ...cjsValues });
    });

    test('declared contract version matches the runtime value', () => {
        const dts = fs.readFileSync(path.join(ROOT, 'byods/index.d.ts'), 'utf8');
        const match = /BYODS_CONTRACT_VERSION:\s*(\d+)/.exec(dts);
        expect(match).not.toBeNull();
        expect(Number(match[1])).toBe(cjsValues.BYODS_CONTRACT_VERSION);
    });
});
