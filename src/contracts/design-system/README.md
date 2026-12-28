# `@thoughtspot/visual-embed-sdk/design-system` (beta)

Types and values for building a design-system bundle: your own components
that ThoughtSpot renders in place of its own, in the ThoughtSpot app and in
embedded ThoughtSpot.

```ts
import {
    DESIGN_SYSTEM_CONTRACT_VERSION,
    type DesignSystemBundle,
} from '@thoughtspot/visual-embed-sdk/design-system';
```

Set the bundle's `contractVersion` to `DESIGN_SYSTEM_CONTRACT_VERSION`.
`DESIGN_SYSTEM_CONTRACT_VERSION` is the contract version this SDK release was built
with. ThoughtSpot loads a bundle only when its `contractVersion` equals the
version the cluster expects, so after an SDK upgrade check that it still
matches your cluster before you rebuild. Today every SDK release and every
cluster use version 1.

This subpath is in beta and may change between SDK releases.

`index.d.ts`, `index.mjs` and `index.cjs` are built by ThoughtSpot and copied
here. Do not edit them by hand; changes are overwritten on the next update.
