# @mapconductor/vue-for-here

HERE Maps API for JavaScript provider for the MapConductor Vue SDK. The map
logic is `@mapconductor/js-for-here`; this package adds `<HereMapView2D>` and
`useHereViewState()`.

The HERE Maps API for JavaScript is not bundled: load it on the page (the `H`
global) as HERE's quick-start guide does, and pass a platform created with your
own credentials.

```html
<script src="https://js.api.here.com/v3/3.2.13.0/mapsjs-core.js"></script>
<script src="https://js.api.here.com/v3/3.2.13.0/mapsjs-service.js"></script>
<script src="https://js.api.here.com/v3/3.2.13.0/mapsjs-ui.js"></script>
<script src="https://js.api.here.com/v3/3.2.13.0/mapsjs-mapevents.js"></script>
<link rel="stylesheet" href="https://js.api.here.com/v3/3.2.13.0/mapsjs-ui.css" />
```

```vue
<script setup lang="ts">
import { createGeoPoint, createMapCameraPosition } from '@mapconductor/js-sdk-core';
import { Marker } from '@mapconductor/js-sdk-vue';
import { HereMapDesign, HereMapView2D, useHereViewState } from '@mapconductor/vue-for-here';

const tokyo = createGeoPoint({ latitude: 35.681, longitude: 139.767 });
const state = useHereViewState({
  mapDesignType: HereMapDesign.NormalDay,
  cameraPosition: createMapCameraPosition({ position: tokyo, zoom: 12 }),
});
const platform = new H.service.Platform({ apikey: 'YOUR_HERE_API_KEY' });
</script>

<template>
  <HereMapView2D :state="state" :platform="platform" style="height: 400px">
    <Marker :position="tokyo" />
  </HereMapView2D>
</template>
```

Same props as react-for-here's `HereMapView2D`, except: `class` / `style` go on
the outer element (no `className` / `containerStyle`), callbacks can be written
as `@map-click`, `@camera-move-end`, ..., and the children are the default
slot. As in React, a new `min-zoom` / `max-zoom` / `restrict-bounds` recreates
the map. A full example is in `../examples/basic`.
