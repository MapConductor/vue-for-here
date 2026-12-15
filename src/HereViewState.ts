import { useObservedMapViewState } from '@mapconductor/js-sdk-vue/internal';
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
 * `reactive()` (a deep proxy would wrap the map controller it holds).
 * `state.cameraPosition`, `state.mapDesignType` and `state.uiSettings` are
 * reactive reads all the same: a template that reads one follows the map.
 */
export function useHereViewState(params: HereViewStateParams = {}): HereViewStateInterface {
  return useObservedMapViewState(new HereViewState(params));
}
