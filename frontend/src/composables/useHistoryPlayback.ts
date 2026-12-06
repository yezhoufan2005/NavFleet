import { computed, onBeforeUnmount, readonly, ref, watch } from "vue";

/**
 * Timeline playback for the history tab: the sample cursor, play/pause, the speed
 * multiplier, and the trail that grows behind the cursor.
 *
 * Poses are extracted once when a track is set, not repeatedly from its growing prefix.
 * Re-parsing every sample before each cursor position would make a playthrough quadratic.
 * Advancing by one adds one point; scrubbing rebuilds from the pre-extracted poses, so
 * rebuild work is array copying rather than repeated normalization and allocation.
 *
 * The map still serializes the growing trail into an SVG path each frame. That is O(n)
 * string building inherent to the current rendering shape; the avoidable pose extraction
 * is already outside the timer. Tests assert `poseOf` call counts rather than wall-clock
 * timings that would mostly measure the CI runner.
 */

/** One history sample. The caller knows the payload shape; this module does not. */
export type HistorySample = Record<string, unknown>;

export interface TrailPoint {
  x: number;
  y: number;
}

export interface UseHistoryPlaybackOptions {
  /**
   * Extracts the drawable pose from one sample, or `null` when it has none.
   *
   * Injected rather than hardcoded: the pose can come from the fusion or the lidar
   * fix, and which to prefer is a fleet decision (`pickTrailPose`), not a playback one.
   */
  poseOf: (sample: HistorySample) => TrailPoint | null;
}

/** Interval between cursor steps: 600ms at 1x, never faster than 80ms. */
export const delayFor = (speed: number): number => Math.max(80, 600 / speed);

export const PLAYBACK_SPEEDS: readonly number[] = [0.5, 1, 2, 4];

export const useHistoryPlayback = (options: UseHistoryPlaybackOptions) => {
  const samples = ref<HistorySample[]>([]);
  const cursor = ref(0);
  const playing = ref(false);
  const speed = ref(1);
  const trail = ref<TrailPoint[]>([]);

  /**
   * Poses, index-aligned with `samples`, computed once per track. Deliberately a
   * plain array rather than a ref: nothing reads it directly, and making 5000 entries
   * reactive would be work for no reader.
   */
  let poses: (TrailPoint | null)[] = [];
  let lastCursor = -1;
  let playTimer: ReturnType<typeof setInterval> | null = null;

  const currentSample = computed<HistorySample | null>(() => samples.value[cursor.value] ?? null);

  const progressLabel = computed(() =>
    samples.value.length ? `${cursor.value + 1} / ${samples.value.length}` : "0 / 0",
  );

  const stopPlayback = (): void => {
    playing.value = false;
    if (playTimer !== null) {
      clearInterval(playTimer);
      playTimer = null;
    }
  };

  const rebuildTrail = (upTo: number): void => {
    const next: TrailPoint[] = [];
    for (let index = 0; index <= upTo && index < poses.length; index += 1) {
      const pose = poses[index];
      if (pose) next.push(pose);
    }
    trail.value = next;
  };

  // The only place the trail changes. Playback is the +1 case, which is why it costs
  // nothing; everything else is a scrub and rebuilds.
  watch(cursor, (next) => {
    if (next === lastCursor + 1) {
      const pose = poses[next];
      if (pose) trail.value.push(pose);
    } else {
      rebuildTrail(next);
    }
    lastCursor = next;
  });

  const tick = (): void => {
    if (cursor.value >= samples.value.length - 1) {
      stopPlayback();
      return;
    }
    cursor.value += 1;
    // Stop on arrival so the play control cannot remain active after the track ends.
    if (cursor.value >= samples.value.length - 1) stopPlayback();
  };

  const togglePlay = (): void => {
    if (!samples.value.length) return;
    if (playing.value) {
      stopPlayback();
      return;
    }
    // Parked on the last sample: play means replay, not "do nothing".
    if (cursor.value >= samples.value.length - 1) cursor.value = 0;
    playing.value = true;
    playTimer = setInterval(tick, delayFor(speed.value));
  };

  const restart = (): void => {
    stopPlayback();
    cursor.value = 0;
  };

  /** Replaces the track and rewinds. Extracting the poses happens here, once. */
  const setSamples = (items: HistorySample[]): void => {
    stopPlayback();
    samples.value = items;
    poses = items.map((sample) => options.poseOf(sample));
    lastCursor = -1;
    cursor.value = 0;
    rebuildTrail(0);
    lastCursor = 0;
  };

  const seek = (index: number): void => {
    if (!samples.value.length) return;
    cursor.value = Math.min(Math.max(0, Math.floor(index)), samples.value.length - 1);
  };

  watch(speed, () => {
    // Re-time a running interval rather than waiting for the next tick at the old rate.
    if (!playing.value) return;
    stopPlayback();
    togglePlay();
  });

  onBeforeUnmount(stopPlayback);

  return {
    samples: computed(() => samples.value),
    cursor: cursor,
    playing: computed(() => playing.value),
    speed,
    currentSample,
    progressLabel,
    trail: readonly(trail),
    setSamples,
    seek,
    stopPlayback,
    togglePlay,
    restart,
  };
};
