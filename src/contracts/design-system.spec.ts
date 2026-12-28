import * as fs from 'fs';
import * as path from 'path';
import * as designSystem from './design-system';
import type { ButtonSlotRenderProps, DesignSystemBundle } from './design-system';

const ROOT = path.resolve(__dirname, '../..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

describe('design-system subpath', () => {
    test('exports only the contract version and value lists at runtime', () => {
        expect(Object.keys(designSystem).sort()).toEqual([
            'BUTTON_SIZES',
            'BUTTON_VARIATIONS',
            'DESIGN_SYSTEM_CONTRACT_VERSION',
            'THEME_VARS',
        ]);
        expect(designSystem.DESIGN_SYSTEM_CONTRACT_VERSION).toEqual(expect.any(Number));
    });

    test('package.json points every condition at the built design-system entry', () => {
        const entry = 'src/contracts/design-system/index';
        expect(fs.existsSync(path.join(ROOT, `${entry}.ts`))).toBe(true);
        expect(pkg.exports['./design-system']).toEqual({
            types: `./lib/${entry}.d.ts`,
            import: `./lib/${entry}.js`,
            require: `./cjs/${entry}.js`,
        });
        expect(pkg.typesVersions['*']['design-system']).toEqual([`./lib/${entry}.d.ts`]);
    });

    test('a sample bundle type-checks and registers its Button', () => {
        const Button = (_props: ButtonSlotRenderProps): null => null;
        const bundle: DesignSystemBundle = {
            contractVersion: designSystem.DESIGN_SYSTEM_CONTRACT_VERSION,
            register: (registerComponentSlot) => registerComponentSlot('Button', Button),
        };
        const registerComponentSlot = jest.fn();
        bundle.register(registerComponentSlot);
        expect(registerComponentSlot).toHaveBeenCalledWith('Button', Button);
    });
});
