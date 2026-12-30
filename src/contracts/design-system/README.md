# Design-system contract (beta)

Types and values for building a design-system bundle: your own components
that ThoughtSpot renders in place of its own, in the ThoughtSpot app and in
embedded ThoughtSpot.

```ts
import {
    DESIGN_SYSTEM_CONTRACT_VERSION,
    type DesignSystemBundle,
} from '@thoughtspot/visual-embed-sdk/contracts/design-system';
```

Set the bundle's `contractVersion` to `DESIGN_SYSTEM_CONTRACT_VERSION`.
`DESIGN_SYSTEM_CONTRACT_VERSION` is the contract version this SDK release was built
with. ThoughtSpot loads a bundle only when its `contractVersion` equals the
version the cluster expects, so after an SDK upgrade check that it still
matches your cluster before you rebuild. [CHANGELOG.md](./CHANGELOG.md) lists
the contract version of each SDK and ThoughtSpot Cloud release.

These exports are in beta and may change between SDK releases.

## Versions

- **Same version:** changes only add to the contract, such as a new slot, a new
  optional field or a new value for a size or variation. Your bundle keeps
  working. Always fall back for a value you don't know.
- **New version:** something a bundle relies on was removed, renamed or made
  required. Once your cluster uses the new version, ThoughtSpot stops loading
  bundles built for the old one and shows its own components. Update your
  components, set the new `contractVersion` and rebuild.

A new contract version does not mean a new major version of the SDK.

`index.d.ts`, `index.mjs` and `index.cjs` are built by ThoughtSpot and copied
here. Do not edit them by hand; changes are overwritten on the next update.
