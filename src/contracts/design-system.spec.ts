import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { ButtonSlotRenderProps, DesignSystemBundle } from './design-system';

const ROOT = path.resolve(__dirname, '../..');
const SUBPATH = '@thoughtspot/visual-embed-sdk/contracts/design-system';
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const loadInNode = (script: string) =>
    JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8' }));
const requireContract = () => loadInNode(`console.log(JSON.stringify(require('${SUBPATH}')))`);

describe('design-system contract', () => {
    test('import and require load the same values in Node', () => {
        const imported = loadInNode(
            `import('${SUBPATH}').then((m) => console.log(JSON.stringify({ ...m })))`,
        );
        const required = requireContract();

        expect(Object.keys(required).sort()).toEqual([
            'BUTTON_SIZES',
            'BUTTON_VARIATIONS',
            'DESIGN_SYSTEM_CONTRACT_VERSION',
            'THEME_VARS',
        ]);
        expect(required.DESIGN_SYSTEM_CONTRACT_VERSION).toEqual(expect.any(Number));
        expect(imported).toEqual(required);
    });

    test('package.json points the types at the copied declaration file', () => {
        const types = './src/contracts/design-system/index.d.ts';
        expect(fs.existsSync(path.join(ROOT, types))).toBe(true);
        expect(pkg.exports['./contracts/design-system'].types).toBe(types);
        expect(pkg.typesVersions['*']['contracts/design-system']).toEqual([types]);
    });

    test('the changelog has an entry for the current contract version', () => {
        const changelog = fs.readFileSync(
            path.join(__dirname, 'design-system/CHANGELOG.md'),
            'utf8',
        );
        const versions = [...changelog.matchAll(/^## Version (\d+)$/gm)].map((m) => Number(m[1]));
        expect(versions).toContain(requireContract().DESIGN_SYSTEM_CONTRACT_VERSION);
    });

    test('a sample bundle type-checks and registers its Button', () => {
        const Button = (_props: ButtonSlotRenderProps): null => null;
        const bundle: DesignSystemBundle = {
            contractVersion: 1,
            register: (registerComponentSlot) => registerComponentSlot('Button', Button),
        };
        const registerComponentSlot = jest.fn();
        bundle.register(registerComponentSlot);
        expect(registerComponentSlot).toHaveBeenCalledWith('Button', Button);
    });
});
