/**
 * Web `<HereMapView2D>` Vue component for the HERE Maps API for JavaScript.
 *
 * Port of react-for-here's `HereMapView2D`: the map and its controller come
 * from js-for-here; this file only wires them to Vue, with the same steps in
 * the same order as the React view (effects as watchers, the context as
 * provide/inject). Named 2D because HERE Maps API for JavaScript v3 has no
 * globe projection; tilt and rotation are faked with a CSS transform on an
 * oversized map plane, as in the React view.
 */
import {
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  toRaw,
  watch,
  watchPostEffect,
  type CSSProperties,
  type PropType,
} from 'vue';
import {
  InfoBubbleOverlay,
  MapViewScope,
  MarkerAnimationLayer,
  MapAttributionOverlay,
  createMapContextValue,
  mapViewBaseProps,
  provideMapContext,
  provideMapServiceRegistry,
  provideMapViewScope,
  type DefaultSlot,
  type InfoBubbleEntry,
  type MapViewBaseProps,
  type SdkComponent,
} from '@mapconductor/js-sdk-vue';
import {
  useMapViewStyle,
  useCameraRestriction,
  useMapUISettings,
  usePolylineTilingOptions,
  useCircleTilingOptions,
  useMarkerRenderingSupport,
} from '@mapconductor/js-sdk-vue/internal';
import {
  createDefaultIcon,
  type GeoPoint,
  type GeoRectBounds,
  type MapCameraPosition,
  type MarkerAnimationOverlayEntry,
  type MarkerState,
  type MarkerTilingOptions,
  type PolylineTilingOptions,
  type CircleTilingOptions,
  type OverlayCollector,
  mapViewStateInternal,
  RasterTilePreferenceKey,
  markerIconExtentPx,
} from '@mapconductor/js-sdk-core';
import {
  HereProvider,
  type HereConfig,
  type HereMapViewController,
  type HereViewStateInterface,
} from '@mapconductor/js-for-here';

/**
 * Props of `<HereMapView2D>`. Same names and meaning as react-for-here's
 * `HereMapView2DProps`, except that `class` and `style` (attributes) go on the
 * outer element instead of `className` / `containerStyle`, and the children
 * are the default slot.
 */
export interface HereMapView2DProps extends MapViewBaseProps<HereViewStateInterface> {
  minZoom?: number;
  maxZoom?: number;
  /** Restricts panning/zooming so the viewport cannot leave this rectangle. */
  restrictBounds?: GeoRectBounds;
  /** Optional pixel ratio override (default: devicePixelRatio). */
  pixelRatio?: number;
  /** Tiling options for large marker sets (renders them as a raster overlay). */
  markerTilingOptions?: MarkerTilingOptions;
  /**
   * When to draw polylines as raster tiles ({@link PolylineTilingOptions.Default} if omitted).
   * Read when the map is created; a later value applies from the next time the polylines are
   * handed to the map.
   */
  polylineTilingOptions?: PolylineTilingOptions;
  /**
   * When to draw circles as raster tiles ({@link CircleTilingOptions.Default} if omitted).
   * Read when the map is created; a later value applies from the next time the circles are
   * handed to the map.
   */
  circleTilingOptions?: CircleTilingOptions;
  /**
   * The HERE `H.service.Platform` instance configured with your credentials.
   * If omitted, a default unauthenticated platform is constructed. Provide
   * this from your own code so that the host page keeps control of HERE
   * credentials (mirrors AndroidManifest's `HERE_ACCESS_KEY_ID/SECRET`).
   */
  platform?: H.service.Platform;
  onError?: (error: Error) => void;
}

/**
 * While the 2D view fakes tilt with a CSS `rotateX`, native HERE markers would
 * be flattened against the ground, so they're hidden and their upright
 * "billboards" are drawn here instead. This uses a single `<canvas>` (drawn on
 * a rAF so markers stay glued to the map during pans/zooms) rather than one DOM
 * `<img>` per marker — mounting tens of thousands of DOM nodes on tilt froze the
 * main thread. Only *non-tiled* markers are drawn; tiled markers are painted by
 * the raster tile layer, which HERE tilts natively. The canvas is draw-only
 * (`pointer-events: none`); clicks flow through the map's tap handler, which
 * hit-tests markers in tilt-aware screen space.
 */
const HereTiltMarkerCanvas = defineComponent({
  name: 'HereTiltMarkerCanvas',
  props: {
    controller: { type: Object as PropType<HereMapViewController>, required: true },
    active: { type: Boolean, required: true },
  },
  setup(props) {
    const canvasRef = ref<HTMLCanvasElement | null>(null);

    // After render, as the React effect: the canvas exists only while active.
    watchPostEffect((onCleanup) => {
      if (!props.active) return;
      const controller = props.controller;
      const canvas = canvasRef.value;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) return;

      const images = new Map<string, HTMLImageElement>();
      const imageFor = (url: string): HTMLImageElement | null => {
        let img = images.get(url);
        if (!img) {
          img = new Image();
          img.src = url;
          images.set(url, img);
        }
        return img.complete && img.naturalWidth > 0 ? img : null;
      };

      let raf = 0;
      const draw = () => {
        const parent = canvas.parentElement;
        const width = parent?.clientWidth ?? 0;
        const height = parent?.clientHeight ?? 0;
        const dpr = window.devicePixelRatio || 1;
        if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
          canvas.width = Math.round(width * dpr);
          canvas.height = Math.round(height * dpr);
          canvas.style.width = `${width}px`;
          canvas.style.height = `${height}px`;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);

        const holder = controller.holder;
        const items = controller
          .getNonTiledMarkerStates()
          // Skip markers that are currently animating (Drop/Bounce): the
          // screen-space animation overlay draws those, so drawing them here too
          // would leave a static duplicate sitting behind the animated icon.
          .filter((marker) => marker.getAnimation() == null)
          .map((marker) => {
            const bitmapIcon = (marker.icon ?? createDefaultIcon()).toBitmapIcon();
            const screen = holder.toScreenOffset(marker.position);
            return { bitmapIcon, x: screen.x, y: screen.y, zIndex: marker.zIndex ?? 0 };
          })
          // A larger zIndex paints last (in front), as on the native markers; on a
          // tie, nearer markers (lower on screen) paint last so they overlap those
          // behind them, matching the tilted perspective, and on the same screen
          // row the left one does. This is markerDrawOrder's rule with the bearing
          // applied, read straight off the screen.
          .sort((a, b) => (a.zIndex - b.zIndex) || (a.y - b.y) || (b.x - a.x));

        for (const { bitmapIcon, x, y } of items) {
          const img = imageFor(bitmapIcon.url);
          if (!img) continue;
          const { width: w, height: hh } = bitmapIcon.size;
          ctx.drawImage(img, x - bitmapIcon.anchor.x * w, y - bitmapIcon.anchor.y * hh, w, hh);
        }
        raf = requestAnimationFrame(draw);
      };
      raf = requestAnimationFrame(draw);
      onCleanup(() => cancelAnimationFrame(raf));
    });

    return () =>
      props.active
        ? h('canvas', {
            ref: canvasRef,
            style: { position: 'absolute', inset: 0, zIndex: 600, pointerEvents: 'none' },
          })
        : null;
  },
});

const animationLayer = {
  position: 'absolute',
  inset: 0,
  zIndex: 650,
  pointerEvents: 'none',
} as const;
const bubbleLayer = {
  position: 'absolute',
  inset: 0,
  zIndex: 750,
  pointerEvents: 'none',
  overflow: 'hidden',
} as const;

export const HereMapView2D = defineComponent({
  name: 'HereMapView2D',
  props: {
    ...mapViewBaseProps<HereViewStateInterface>(),
    minZoom: Number,
    maxZoom: Number,
    restrictBounds: Object as PropType<GeoRectBounds>,
    pixelRatio: Number,
    platform: Object as PropType<H.service.Platform>,
    markerTilingOptions: Object as PropType<MarkerTilingOptions>,
    polylineTilingOptions: Object as PropType<PolylineTilingOptions>,
    circleTilingOptions: Object as PropType<CircleTilingOptions>,
    onError: Function as PropType<(error: Error) => void>,
  },
  setup(props, { slots }) {
    // The view owns its state for its lifetime, as the React view does.
    // Unwrapped: the controller and listeners need the object.
    const state = toRaw(props.state);

    const outerContainer = ref<HTMLDivElement | null>(null);
    const container = ref<HTMLDivElement | null>(null);
    const provider = new HereProvider();
    const scope = new MapViewScope();
    const controller = shallowRef<HereMapViewController | null>(null);
    const typedController = shallowRef<HereMapViewController | null>(null);
    const bubbleEntries = shallowRef<InfoBubbleEntry[]>([]);
    const animationEntries = shallowRef<MarkerAnimationOverlayEntry[]>([]);
    const markerStates = shallowRef<MarkerState[]>([]);
    const cameraTick = shallowRef(0);
    const visualTilt = ref(state.cameraPosition.tilt);
    const visualBearing = ref(state.cameraPosition.bearing);
    const bridgeUnsubs: (() => void)[] = [];

    const context = createMapContextValue({ controller: null, isReady: false, isLoaded: false, state });
    provideMapContext(context);
    provideMapViewScope(scope);
    provideMapServiceRegistry(state.serviceRegistry);

    // 地図の見た目。何が起きるかはこのバックエンドが宣言した能力で決まる。
    useMapViewStyle(state, controller, () => props.mapStyle, () => props.onStyleDiagnostics);

    const experimentalTilt = computed(() => Math.min(60, Math.abs(visualTilt.value)));
    // The oversized map plane exists only so the CSS rotateX/rotateZ tilt
    // hack has content to fill the exposed edges. When the map is flat and
    // north-up (the common case) it serves no purpose and actively hurts: it
    // renders the map — and HERE's copyright/logo — into a plane larger than the
    // viewport that gets clipped, hiding the attribution and enlarging the map's
    // internal pixel space (which threw off tap hit-testing). So only expand and
    // transform the plane while actually tilted or rotated; otherwise fill the
    // container exactly 1:1.
    const usesTiltPlane = computed(
      () => experimentalTilt.value > 0.5 || Math.abs(visualBearing.value) > 0.01,
    );
    // Native markers live on the plane, so its transform tilts them flat and
    // turns them with the map. While it applies, hide them and draw upright
    // billboards in screen space instead.
    const usesBillboards = usesTiltPlane;
    // The plane has to cover the viewport whatever the angle. Undoing the tilt
    // stretches the viewport to H / cos(tilt) along the screen's vertical, and
    // undoing the rotation turns that rectangle by the bearing; a square as wide
    // as its diagonal covers it at every bearing. A fixed 200% plane does not:
    // turned 90 or 270 degrees, its height becomes the screen width, which a
    // wide viewport outgrows and shows grey bands at the sides.
    const viewportSize = shallowRef<{ width: number; height: number } | null>(null);
    let viewportObserver: ResizeObserver | null = null;
    onMounted(() => {
      const outer = outerContainer.value;
      if (!outer) return;
      const update = () => {
        const width = outer.clientWidth;
        const height = outer.clientHeight;
        const prev = viewportSize.value;
        if (prev?.width === width && prev?.height === height) return;
        viewportSize.value = { width, height };
      };
      update();
      viewportObserver = new ResizeObserver(update);
      viewportObserver.observe(outer);
    });
    onBeforeUnmount(() => viewportObserver?.disconnect());
    const planeSide = computed(() => {
      const size = viewportSize.value;
      return size
        ? Math.ceil(Math.hypot(
            size.width,
            size.height / Math.cos((experimentalTilt.value * Math.PI) / 180),
          ))
        : null;
    });
    const mapPlaneStyle = computed<CSSProperties>(() => {
      if (!usesTiltPlane.value) {
        return { position: 'absolute', inset: 0, width: '100%', height: '100%' };
      }
      const side = planeSide.value;
      return {
        position: 'absolute',
        left: '50%',
        top: '50%',
        width: side != null ? `${side}px` : '200%',
        height: side != null ? `${side}px` : '200%',
        // Transforms apply right to left: turn the map first, then tilt it
        // about the *screen* x axis. The other order tilts along the map's own
        // axis, which leans the map sideways whenever it is rotated.
        transform: `translate(-50%, -50%) rotateX(${experimentalTilt.value}deg) rotateZ(${visualBearing.value}deg)`,
        transformOrigin: '50% 50%',
        transformStyle: 'flat',
        willChange: 'transform',
        backfaceVisibility: 'hidden',
      };
    });

    watch([experimentalTilt, visualBearing, planeSide], (_value, _old, onCleanup) => {
      const frame = requestAnimationFrame(() => {
        typedController.value?.holder.map.getViewPort().resize();
      });
      onCleanup(() => cancelAnimationFrame(frame));
    }, { flush: 'post' });

    // Swap between native markers (flat, north-up) and upright billboards
    // (tilted or rotated). markerStates is a source so markers added meanwhile
    // are hidden as soon as they appear.
    watch([usesBillboards, markerStates], () => {
      typedController.value?.setNativeMarkersVisible(!usesBillboards.value);
    }, { flush: 'post' });

    // HERE lays a raster tile out in **device** pixels. On a 2x screen a tile
    // declared as 512 covers 256 CSS px, so the map asks for a zoom one level
    // deeper and the style is read there: half-size labels, twice the roads.
    // Google Maps and Leaflet lay theirs out in CSS px and must not be told
    // this -- which is why it is the provider that says it, not the supplier.
    state.serviceRegistry.put(RasterTilePreferenceKey, {
      preferredTileSize: 512,
      layoutInDevicePixels: true,
    });
    onBeforeUnmount(() => state.serviceRegistry.remove(RasterTilePreferenceKey));

    // One map per (minZoom, maxZoom, restrictBounds), as the React effect's
    // deps. Design changes are applied live via the controller (the state's
    // mapDesignType setter -> controller.setMapDesignType), so the map is not
    // torn down and re-initialized when only the design changes.
    let teardown: (() => void) | null = null;
    const initMap = () => {
      if (!container.value) return;
      let cancelled = false;
      context.isReady = false;
      context.isLoaded = false;

      const config: HereConfig = {
        container: container.value,
        initCameraPosition: state.cameraPosition,
        mapDesignType: state.mapDesignType,
        minZoom: props.minZoom,
        maxZoom: props.maxZoom,
        restrictBounds: props.restrictBounds,
        pixelRatio: props.pixelRatio,
        platform: props.platform,
        markerTilingOptions: props.markerTilingOptions,
        polylineTilingOptions: props.polylineTilingOptions,
        circleTilingOptions: props.circleTilingOptions,
      };

      provider
        .initialize(config)
        .then((rawController) => {
          if (cancelled) return;
          const ctrl = rawController as HereMapViewController;
          typedController.value = ctrl;
          // Hide native markers up front when starting tilted so markers rendered
          // by the overlay pipeline (below) are created already hidden, avoiding a
          // flattened-icon flash before the billboard watcher runs.
          ctrl.setNativeMarkersVisible(!usesBillboards.value);
          mapViewStateInternal(state).setController(ctrl);
          // A design change redraws what the camera overlays read from the design
          // (its attribution), as a camera change does.
          mapViewStateInternal(state).setMapDesignTypeChangeListener(() => { cameraTick.value++; });
          mapViewStateInternal(state).setCameraPositionChangeListener((camera) => {
            visualTilt.value = camera.tilt;
            visualBearing.value = camera.bearing;
            cameraTick.value++;
          });
          controller.value = ctrl;
          context.controller = ctrl;

          // HERE renders its logo + copyright (the `.H_imprint` block) inside the
          // map's inner element — which is the CSS-transformed/oversized tilt
          // plane, so while tilted the required attribution gets clipped and
          // skewed. Move it into the untransformed outer container so the HERE
          // logo and copyright stay visible and upright in every orientation.
          const moveImprint = () => {
            const outer = outerContainer.value;
            const imprint = container.value?.querySelector<HTMLElement>('.H_imprint');
            if (!outer || !imprint) return;
            // Drop any stale imprint left in the outer container by a previous
            // map instance before moving the current one, so attribution never
            // stacks up.
            outer.querySelectorAll(':scope > .H_imprint').forEach((el) => {
              if (el !== imprint) el.remove();
            });
            if (imprint.parentElement !== outer) outer.appendChild(imprint);
          };
          moveImprint();
          requestAnimationFrame(moveImprint);

          ctrl.setCameraMoveStartListener((camera: MapCameraPosition) => {
            visualTilt.value = camera.tilt;
            visualBearing.value = camera.bearing;
            mapViewStateInternal(state).updateCameraPosition(camera);
            props.onCameraMoveStart?.(camera);
          });
          ctrl.setCameraMoveListener((camera: MapCameraPosition) => {
            visualTilt.value = camera.tilt;
            visualBearing.value = camera.bearing;
            mapViewStateInternal(state).updateCameraPosition(camera);
            props.onCameraMove?.(camera);
            cameraTick.value++;
          });
          ctrl.setCameraMoveEndListener((camera: MapCameraPosition) => {
            visualTilt.value = camera.tilt;
            visualBearing.value = camera.bearing;
            mapViewStateInternal(state).updateCameraPosition(camera);
            props.onCameraMoveEnd?.(camera);
            cameraTick.value++;
          });
          ctrl.setMapClickListener((point: GeoPoint) => props.onMapClick?.(point));
          ctrl.setMapLongClickListener((point: GeoPoint) => props.onMapLongClick?.(point));
          ctrl.setMapInitializedListener(() => {
            // 地図が出来た時点の実カメラ（visibleRegion 込み）を state へ流し込む。
            const initial = typedController.value?.getCameraPosition() ?? null;
            if (initial) mapViewStateInternal(state).updateCameraPosition(initial);
            context.isLoaded = true;
            props.onMapLoaded?.(state);
          });

          const registry = scope.buildRegistry();
          for (const overlay of registry.getAll()) {
            bridgeUnsubs.push(
              overlay.subscribe((data) => {
                overlay.render(data, ctrl).catch((err) => console.error('[HereMapView2D] overlay render failed', err));
              }),
            );
          }

          bridgeUnsubs.push(
            scope.bubbleCollector.subscribe((entries) => {
              bubbleEntries.value = Array.from(entries.values());
            }),
          );

          // Track marker states so the billboard overlay can draw upright icons
          // at each marker's projected screen position while the view is tilted.
          bridgeUnsubs.push(
            scope.markerCollector.subscribe((states) => {
              markerStates.value = Array.from(states.values());
            }),
          );

          ctrl.setMarkerAnimationOverlayHost(scope.markerAnimationStore.start as never);
          bridgeUnsubs.push(() => ctrl.setMarkerAnimationOverlayHost(null as never));
          bridgeUnsubs.push(scope.markerAnimationStore.subscribe((entries) => {
            animationEntries.value = entries;
          }));

          const capable = ctrl as unknown as Record<string, (next: never) => unknown>;
          const setupUpdateHandler = <S extends { id: string }>(
            collector: OverlayCollector<S>,
            hasMethod: string,
            updateMethod: string,
            onUpdated?: () => void,
          ) => {
            collector.setUpdateHandler((nextState) => {
              if ((capable[hasMethod] as ((value: S) => boolean) | undefined)?.(nextState)) {
                void (capable[updateMethod] as (value: S) => Promise<void> | undefined)?.(nextState);
                onUpdated?.();
              }
            });
            bridgeUnsubs.push(() => collector.setUpdateHandler(null));
          };

          setupUpdateHandler(scope.markerCollector, 'hasMarker', 'updateMarker', () => {
            cameraTick.value++;
          });
          setupUpdateHandler(scope.circleCollector, 'hasCircle', 'updateCircle');
          setupUpdateHandler(scope.polylineCollector, 'hasPolyline', 'updatePolyline');
          setupUpdateHandler(scope.polygonCollector, 'hasPolygon', 'updatePolygon');
          setupUpdateHandler(scope.groundImageCollector, 'hasGroundImage', 'updateGroundImage');
          setupUpdateHandler(scope.rasterLayerCollector, 'hasRasterLayer', 'updateRasterLayer');

          // Apply the current design (in case the controller was created with
          // the default and the user passed a different one).
          ctrl.setMapDesignType(state.mapDesignType);

          context.isReady = true;
        })
        .catch((reason: unknown) => {
          if (cancelled) return;
          const error = reason instanceof Error ? reason : new Error(String(reason));
          console.error('[HereMapView2D] Failed to initialize HERE map:', error);
          props.onError?.(error);
        });

      teardown = () => {
        cancelled = true;
        mapViewStateInternal(state).setMapDesignTypeChangeListener(null);
        mapViewStateInternal(state).setCameraPositionChangeListener(null);
        mapViewStateInternal(state).setController(null);
        typedController.value = null;
        bridgeUnsubs.forEach((unsubscribe) => unsubscribe());
        bridgeUnsubs.length = 0;
        provider.destroy();
      };
    };
    const destroyMap = () => {
      teardown?.();
      teardown = null;
    };

    onMounted(() => {
      initMap();
      watch(
        [() => props.minZoom, () => props.maxZoom, () => props.restrictBounds],
        () => {
          destroyMap();
          initMap();
        },
      );
    });
    onBeforeUnmount(destroyMap);

    useMapUISettings(state, controller);
    usePolylineTilingOptions(controller, () => props.polylineTilingOptions);
    useCircleTilingOptions(controller, () => props.circleTilingOptions);
    // マップ生成時 config だけでなく、prop の変化にも追随させる（android-sdk 相当）。
    useCameraRestriction(controller, () => ({
      cameraRestriction: props.cameraRestriction,
      restrictBounds: props.restrictBounds,
      minZoom: props.minZoom,
      maxZoom: props.maxZoom,
    }));

    // マーカー描画 capability をこのマップのサービスレジストリへ登録する。
    useMarkerRenderingSupport(state, scope, controller);

    // The map plane in a component of its own: its style follows tilt and
    // bearing, and re-rendering it must not re-render the app's slot.
    const MapPlane = defineComponent({
      name: 'HereMapPlane',
      setup() {
        return () => h('div', { ref: container, style: mapPlaneStyle.value });
      },
    });

    // Everything that moves with the camera, in a component of its own: the
    // React view re-renders as a whole on every camera tick, children
    // included. Here only this part does, and the app's slot is left alone.
    const CameraOverlays = defineComponent({
      name: 'HereCameraOverlays',
      setup() {
        return () => {
          void cameraTick.value;
          const ctrl = controller.value;
          const typed = typedController.value;
          return [
            h(MapAttributionOverlay, {
              scope,
              camera: state.cameraPosition,
              designAttributionRules: state.mapDesignType.attributionRules,
            }),
            ctrl ? h(HereTiltMarkerCanvas, { controller: ctrl, active: usesBillboards.value }) : null,
            animationEntries.value.length > 0 && typed
              ? h('div', { style: animationLayer }, [
                  h(MarkerAnimationLayer, {
                    entries: animationEntries.value,
                    resolveScreenOffset: (entry) => typed.holder.toScreenOffset(entry.state.position),
                  }),
                ])
              : null,
            bubbleEntries.value.length > 0 && typed
              ? h('div', { style: bubbleLayer }, bubbleEntries.value.map((entry) => {
                  const icon = entry.icon;
                  return h(
                    InfoBubbleOverlay,
                    {
                      key: entry.id,
                      positionOffset: typed.holder.toScreenOffset(entry.positionProvider()),
                      iconSize: markerIconExtentPx(icon),
                      iconOffset: icon ? icon.anchor : { x: 0.5, y: 0.5 },
                      infoAnchorOffset: icon ? icon.infoAnchor : { x: 0.5, y: 0.5 },
                      tailOffset: entry.tailOffset,
                      bubbleStyle: { pointerEvents: 'auto' },
                    },
                    { default: () => [entry.content()] },
                  );
                }))
              : null,
          ];
        };
      },
    });

    return () =>
      h(
        'div',
        {
          ref: outerContainer,
          style: { position: 'relative', width: '100%', height: '100%', overflow: 'hidden' },
        },
        [h(MapPlane), h(CameraOverlays), slots.default?.()],
      );
  },
}) as unknown as SdkComponent<HereMapView2DProps, DefaultSlot>;
