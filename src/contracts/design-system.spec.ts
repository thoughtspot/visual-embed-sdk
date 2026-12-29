import * as fs from 'fs';
import * as path from 'path';
import * as contracts from './index';
import type { ButtonSlotRenderProps, DesignSystemBundle } from './index';

const ROOT = path.resolve(__dirname, '../..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

describe('design-system contract', () => {
    test('the contracts subpath exports the design-system values', () => {
        expect(contracts.DESIGN_SYSTEM_CONTRACT_VERSION).toEqual(expect.any(Number));
        expect(contracts.BUTTON_SIZES).toEqual(expect.any(Array));
        expect(contracts.BUTTON_VARIATIONS).toEqual(expect.any(Array));
        expect(contracts.THEME_VARS).toEqual(expect.any(Array));
    });

    test('the tsc script copies the contract into lib and cjs', () => {
        ['lib', 'cjs'].forEach((out) => {
            expect(pkg.scripts.tsc).toContain(`${out}/src/contracts/design-system`);
        });
        expect(pkg.exports['./design-system']).toBeUndefined();
    });

    test('the changelog has an entry for the current contract version', () => {
        const changelog = fs.readFileSync(
            path.join(__dirname, 'design-system/CHANGELOG.md'),
            'utf8',
        );
        const versions = [...changelog.matchAll(/^## Version (\d+)$/gm)].map((m) => Number(m[1]));
        expect(versions).toContain(contracts.DESIGN_SYSTEM_CONTRACT_VERSION);
    });

    test('a sample bundle type-checks and registers its Button', () => {
        const Button = (_props: ButtonSlotRenderProps): null => null;
        const bundle: DesignSystemBundle = {
            contractVersion: contracts.DESIGN_SYSTEM_CONTRACT_VERSION,
            register: (registerComponentSlot) => registerComponentSlot('Button', Button),
        };
        const registerComponentSlot = jest.fn();
        bundle.register(registerComponentSlot);
        expect(registerComponentSlot).toHaveBeenCalledWith('Button', Button);
    });
});
