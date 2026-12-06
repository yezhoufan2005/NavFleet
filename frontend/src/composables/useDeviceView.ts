import { computed, readonly, ref, toValue } from "vue";
import type { MaybeRefOrGetter } from "vue";

/**
 * How the devices page is being looked at: list or map, and which map.
 *
 * Layout and map surface are independent persisted preferences: `auto|list|map` chooses
 * the page layout, while `gps|scene` chooses the map surface. Changing one must not reset
 * the other.
 *
 * ## Layout: three stored states, two rendered ones
 *
 * | preference | what it means                              |
 * | ---------- | ------------------------------------------ |
 * | `auto`     | decide by fleet size (the default)         |
 * | `list`     | the list, whatever the fleet size          |
 * | `map`      | the map, whatever the fleet size           |
 *
 * `auto` depends on marker readability, not list-render performance: a small fleet is
 * legible on a map, while overlapping markers make larger fleets easier to find in a list.
 * `MAP_READABLE_LIMIT` is the agreed product threshold for automatic layout selection.
 *
 * An explicit choice outranks the threshold permanently, so `auto` is only ever
 * consulted until someone disagrees with it once. That is the whole reason the
 * preference has three states rather than being a boolean: with two, the act of
 * looking at the list for one crowded site would silently opt you out of ever
 * getting the map back automatically.
 *
 * Stable storage keys preserve choices across console updates on the same origin.
 * Both preferences are implemented here; localStorage remains specific to that browser
 * and origin rather than shared between devices.
 */
export type DeviceLayoutPreference = "auto" | "list" | "map";
export type DeviceLayout = "list" | "map";
export type MapSurface = "gps" | "scene";

const LAYOUT_STORAGE_KEY = "navfleet:device-layout";
const SURFACE_STORAGE_KEY = "navfleet:map-mode";

/** Automatic layout is a marker-readability choice, not a list performance cutoff. */
export const MAP_READABLE_LIMIT = 10;

const LAYOUT_VALUES: readonly DeviceLayoutPreference[] = ["auto", "list", "map"];
const SURFACE_VALUES: readonly MapSurface[] = ["gps", "scene"];

const readStored = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
  try {
    const stored = localStorage.getItem(key);
    return (allowed as readonly string[]).includes(stored ?? "") ? (stored as T) : fallback;
  } catch {
    // Private mode can throw on access alone.
    return fallback;
  }
};

const write = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage blocked; the choice still holds for this tab.
  }
};

/** Module singletons: one devices page per tab, and its state must not fork. */
const layoutPreference = ref<DeviceLayoutPreference>(
  readStored(LAYOUT_STORAGE_KEY, LAYOUT_VALUES, "auto"),
);
const surface = ref<MapSurface>(readStored(SURFACE_STORAGE_KEY, SURFACE_VALUES, "gps"));

export const useDeviceView = (deviceCount: MaybeRefOrGetter<number>) => {
  // `toValue` so a caller can pass the store's computed directly, or a getter over
  // it. A getter has to read reactive state to stay live — one over a plain local
  // variable is read exactly once, which is a Vue rule rather than a choice here.
  const count = computed(() => toValue(deviceCount));

  const layout = computed<DeviceLayout>(() => {
    if (layoutPreference.value !== "auto") return layoutPreference.value;
    return count.value > MAP_READABLE_LIMIT ? "list" : "map";
  });

  /** True while nobody has overridden the threshold — for labelling the control. */
  const layoutIsAutomatic = computed(() => layoutPreference.value === "auto");

  const setLayout = (next: DeviceLayoutPreference): void => {
    layoutPreference.value = next;
    write(LAYOUT_STORAGE_KEY, next);
  };

  const setSurface = (next: MapSurface): void => {
    surface.value = next;
    write(SURFACE_STORAGE_KEY, next);
  };

  return {
    layout,
    layoutIsAutomatic,
    layoutPreference: readonly(layoutPreference),
    setLayout,
    surface: readonly(surface),
    setSurface,
  };
};

export const DEVICE_LAYOUT_STORAGE_KEY = LAYOUT_STORAGE_KEY;
export const MAP_SURFACE_STORAGE_KEY = SURFACE_STORAGE_KEY;

/** Test-only: module state would otherwise leak between files. */
export const __resetDeviceView = (): void => {
  layoutPreference.value = readStored(LAYOUT_STORAGE_KEY, LAYOUT_VALUES, "auto");
  surface.value = readStored(SURFACE_STORAGE_KEY, SURFACE_VALUES, "gps");
};
