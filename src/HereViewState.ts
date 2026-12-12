import {
  HereViewState,
  type HereViewStateInterface,
  type HereViewStateParams,
} from '@mapconductor/js-for-here';

/**
 * Creates the view state for a `<HereMapView2D>`. The Vue counterpart of
 * react-for-here's `useHereViewState`: call it once in `setup()`.
 *
 * The state is a plain object on purpose. Keep it out of `ref()` /
 * `reactive()` (a deep proxy would wrap the map controller it holds); to
 * follow the camera, use `@camera-move-end` or read `state.cameraPosition`
 * in a handler.
 */
export function useHereViewState(params: HereViewStateParams = {}): HereViewStateInterface {
  return new HereViewState(params);
}
