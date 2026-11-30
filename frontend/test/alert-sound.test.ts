import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ref } from "vue";
import {
  ALERT_SOUND_KEYS,
  NIGHT_WINDOW,
  SOUND_THROTTLE_MS,
  disarmAlertSound,
  isQuietAt,
  useAlertSound,
  __resetAlertSound,
  __setAudioContextFactory,
} from "@/composables/useAlertSound";

/**
 * Audible criticals. The behaviours worth pinning are the ones that decide whether
 * the feature survives a shift rather than getting muted: that it never sounds for a
 * 预警, that signing in to an existing pile of criticals is quiet, and that being
 * unable to sound is *reported* rather than silent.
 *
 * jsdom has no Web Audio, so the context is faked. That is also what makes the shape
 * of the sound assertable at all — the reason the module generates a tone instead of
 * playing a bundled file.
 */
interface FakeOscillator {
  frequency: { value: number };
  connected: boolean;
  startedAt: number | null;
  stoppedAt: number | null;
}

const oscillators: FakeOscillator[] = [];
const gains: { peak: number }[] = [];
let contextState: AudioContextState = "suspended";
let resumeCalls = 0;
let resumeRejects = false;

const fakeContext = (): AudioContext => {
  const context = {
    get state() {
      return contextState;
    },
    currentTime: 0,
    destination: {},
    resume: () => {
      resumeCalls += 1;
      if (resumeRejects) return Promise.reject(new Error("blocked"));
      contextState = "running";
      return Promise.resolve();
    },
    close: () => {
      contextState = "closed";
      return Promise.resolve();
    },
    createOscillator: () => {
      const oscillator: FakeOscillator = {
        frequency: { value: 0 },
        connected: false,
        startedAt: null,
        stoppedAt: null,
      };
      oscillators.push(oscillator);
      return {
        frequency: oscillator.frequency,
        connect: () => {
          oscillator.connected = true;
        },
        start: (at: number) => {
          oscillator.startedAt = at;
        },
        stop: (at: number) => {
          oscillator.stoppedAt = at;
        },
      };
    },
    createGain: () => {
      const record = { peak: 0 };
      gains.push(record);
      return {
        gain: {
          setValueAtTime: () => undefined,
          linearRampToValueAtTime: (value: number) => {
            record.peak = Math.max(record.peak, value);
          },
        },
        connect: () => undefined,
      };
    },
  };
  return context as unknown as AudioContext;
};

const soundsPlayed = () => oscillators.length / 2;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  oscillators.length = 0;
  gains.length = 0;
  contextState = "suspended";
  resumeCalls = 0;
  resumeRejects = false;
  __resetAlertSound();
  __setAudioContextFactory(fakeContext);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the quiet window", () => {
  it("wraps across midnight, which is the whole reason it is a function", () => {
    // `from <= hour && hour < to` silently disables the window whenever it starts
    // later than it ends — which is every night window there is.
    const at = (hour: number) => new Date(2026, 7, 30, hour, 30);

    expect(isQuietAt("night", at(23))).toBe(true);
    expect(isQuietAt("night", at(2))).toBe(true);
    expect(isQuietAt("night", at(NIGHT_WINDOW.fromHour))).toBe(true);
    expect(isQuietAt("night", at(NIGHT_WINDOW.toHour))).toBe(false);
    expect(isQuietAt("night", at(13))).toBe(false);
  });

  it("is off unless asked for", () => {
    expect(isQuietAt("off", new Date(2026, 7, 30, 3, 0))).toBe(false);
  });
});

describe("unlocking", () => {
  it("needs a gesture, and says so until it gets one", () => {
    // Silently not sounding is the one behaviour that must never happen: it is
    // indistinguishable from "nothing is wrong".
    const sound = useAlertSound();

    expect(sound.unlocked.value).toBe(false);
    expect(sound.silentReason.value).toBe("locked");
  });

  it("resumes the context and plays once, so the person learns it worked", async () => {
    const sound = useAlertSound();
    await sound.unlock();

    expect(resumeCalls).toBe(1);
    expect(sound.unlocked.value).toBe(true);
    expect(soundsPlayed()).toBe(1);
    expect(sound.silentReason.value).toBe("");
  });

  it("stays locked, without throwing, when the browser refuses", async () => {
    resumeRejects = true;
    const sound = useAlertSound();

    await expect(sound.unlock()).resolves.toBe(false);
    expect(sound.unlocked.value).toBe(false);
    expect(soundsPlayed()).toBe(0);
  });

  it("does not survive a reload, because the gesture did not either", () => {
    const sound = useAlertSound();
    __resetAlertSound();
    expect(sound.unlocked.value).toBe(false);
  });
});

describe("coming back after a reload", () => {
  /**
   * A fresh document in a browser that enabled sound at some earlier point.
   *
   * `browserAllows` is the whole variable here. Chrome will start an `AudioContext`
   * unprompted on a site someone uses regularly, and a document that still has sticky
   * activation will too — so the composable *asks* on mount rather than assuming a click
   * is required. Set it false to model a browser that insists on a gesture, in which case
   * the refusal is followed by allowing the one that a real gesture triggers.
   */
  const reloadedWithSoundOn = async ({ browserAllows = true } = {}) => {
    const first = useAlertSound();
    await first.unlock();
    expect(sessionStorage.getItem(ALERT_SOUND_KEYS.armed)).toBe("1");
    __resetAlertSound();
    contextState = "suspended";
    oscillators.length = 0;
    resumeCalls = 0;
    resumeRejects = !browserAllows;

    const sound = useAlertSound();
    // Let the unprompted attempt settle before anything is asserted about it.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    if (!browserAllows) {
      resumeRejects = false;
      contextState = "suspended";
      resumeCalls = 0;
    }
    return sound;
  };

  it("resumes on its own where the browser allows it, without a sound", async () => {
    // An acceptance report: 待就绪 on every refresh. The cause was not the browser —
    // this code never *attempted* the resume, it only waited for a gesture. Reporting
    // "waiting for a click" without having asked is the same error as reporting a value
    // nobody measured.
    const sound = await reloadedWithSoundOn();

    expect(sound.armed.value).toBe(true);
    expect(resumeCalls).toBe(1);
    expect(sound.unlocked.value).toBe(true);
    expect(sound.silentReason.value).toBe("");
    // Silent: nothing is wrong, and a blip on page load teaches the opposite of what the
    // sound means.
    expect(soundsPlayed()).toBe(0);
  });

  it("still says 告警响应 when the browser refuses, until an alert proves otherwise", async () => {
    /*
     * The third pass over this readout, and the reasoning is the point.
     *
     * A reload always lands here — no document has had a gesture yet — so reporting it
     * made the console say 待就绪 after *every* refresh, which acceptance read as the
     * setting having been forgotten. From the outside those are indistinguishable.
     *
     * So the state is reported as a forecast: any interaction resumes silently, and the
     * forecast is withdrawn the moment it is falsified — see the case below.
     */
    const sound = await reloadedWithSoundOn({ browserAllows: false });

    expect(sound.armed.value).toBe(true);
    expect(sound.unlocked.value).toBe(false);
    expect(sound.silentReason.value).toBe("");
    expect(sound.missedForGesture.value).toBe(false);
  });

  it("withdraws the claim the moment a critical actually goes unheard", async () => {
    // This is what makes the optimistic reading honest rather than a hopeful one: the
    // console stops saying 响应 at the first alert it could not sound, and `App.vue`
    // turns the same transition into a visible notice.
    const sound = await reloadedWithSoundOn({ browserAllows: false });
    // Seed, so the next call is a genuinely new condition rather than the first sighting.
    sound.announce([]);

    expect(sound.announce(["agv-01-error"])).toBe(false);
    expect(sound.missedForGesture.value).toBe(true);
    expect(sound.silentReason.value).toBe("pending");
    expect(soundsPlayed()).toBe(0);
  });

  it("takes the claim back up once a gesture finally lands", async () => {
    const sound = await reloadedWithSoundOn({ browserAllows: false });
    sound.announce([]);
    sound.announce(["agv-01-error"]);
    expect(sound.silentReason.value).toBe("pending");

    window.dispatchEvent(new Event("pointerdown"));
    await Promise.resolve();
    await Promise.resolve();

    expect(sound.unlocked.value).toBe(true);
    expect(sound.missedForGesture.value).toBe(false);
    expect(sound.silentReason.value).toBe("");
  });

  it("takes the next click anywhere as the gesture, and stays quiet about it", async () => {
    const sound = await reloadedWithSoundOn({ browserAllows: false });

    window.dispatchEvent(new Event("pointerdown"));
    await Promise.resolve();
    await Promise.resolve();

    expect(resumeCalls).toBe(1);
    expect(sound.unlocked.value).toBe(true);
    expect(sound.silentReason.value).toBe("");
    // No confirmation blip: this click was aimed at something else, and a beep with
    // nothing wrong teaches the opposite of what the sound means.
    expect(soundsPlayed()).toBe(0);
  });

  it("takes a keypress too, since a keyboard operator may never produce a click", async () => {
    const sound = await reloadedWithSoundOn({ browserAllows: false });

    window.dispatchEvent(new Event("keydown"));
    await Promise.resolve();
    await Promise.resolve();

    expect(sound.unlocked.value).toBe(true);
  });

  it("does not arm a browser that never asked for sound", async () => {
    // Arming on any first click would give everyone audible criticals they never opted
    // into — the failure mode that gets speakers unplugged.
    const sound = useAlertSound();
    expect(sound.armed.value).toBe(false);

    window.dispatchEvent(new Event("pointerdown"));
    await Promise.resolve();

    expect(resumeCalls).toBe(0);
    expect(sound.silentReason.value).toBe("locked");
  });
});

describe("arming belongs to the login session", () => {
  /**
   * What acceptance testing asked for: 待就绪 after a login, 响应 after one click, and
   * 待就绪 again after a logout.
   *
   * The flag used to live in `localStorage`, which made "已启用过" a property of the
   * machine — a shared dispatch terminal stayed armed for whoever sat down next, and the
   * readout had no way to ask a new operator for the one click it needs. Session-scoped, it
   * still survives a reload (an earlier acceptance requirement, and the bug that took three
   * passes), and ends when the session does.
   */
  it("keeps the flag out of localStorage, so the machine does not stay armed", async () => {
    const sound = useAlertSound();
    await sound.unlock();

    expect(sessionStorage.getItem(ALERT_SOUND_KEYS.armed)).toBe("1");
    expect(localStorage.getItem(ALERT_SOUND_KEYS.armed)).toBeNull();
  });

  it("goes back to needing a click when the session ends", async () => {
    const sound = useAlertSound();
    await sound.unlock();
    expect(sound.silentReason.value).toBe("");

    disarmAlertSound();

    expect(sound.armed.value).toBe(false);
    expect(sound.unlocked.value).toBe(false);
    expect(sessionStorage.getItem(ALERT_SOUND_KEYS.armed)).toBeNull();
    expect(sound.silentReason.value).toBe("locked");
  });

  it("detaches the gesture listener, so typing a password cannot re-arm it", async () => {
    // The armed-but-not-unlocked state a reload lands in leaves a listener on the window
    // waiting for any gesture at all. A logout that left it attached would re-arm the
    // console from the click someone makes to reach the login form.
    const first = useAlertSound();
    await first.unlock();
    __resetAlertSound();
    contextState = "suspended";
    resumeRejects = true;
    const sound = useAlertSound();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(sound.unlocked.value).toBe(false);

    disarmAlertSound();
    resumeRejects = false;
    contextState = "suspended";
    resumeCalls = 0;

    window.dispatchEvent(new Event("pointerdown"));
    await Promise.resolve();
    await Promise.resolve();

    expect(resumeCalls).toBe(0);
    expect(sound.unlocked.value).toBe(false);
    expect(sound.silentReason.value).toBe("locked");
  });

  it("seeds again on the way back in, so an existing pile of criticals is quiet", async () => {
    // Signing back in is a first sighting like any other: those conditions were on screen
    // before this operator arrived, and sounding for them would be the "four beeps at
    // sign-in" failure that decision 3 exists to prevent.
    const sound = useAlertSound();
    await sound.unlock();
    sound.announce(["agv-01-error"]);

    disarmAlertSound();
    contextState = "suspended";
    await sound.unlock();
    oscillators.length = 0; // the new session's own confirmation blip

    expect(sound.announce(["agv-01-error"])).toBe(false);
    expect(soundsPlayed()).toBe(0);
  });
});

describe("what gets announced", () => {
  const live = async () => {
    const sound = useAlertSound();
    await sound.unlock();
    oscillators.length = 0; // the unlock's own confirmation blip
    return sound;
  };

  it("stays quiet on the first observation, however much is already wrong", async () => {
    // Signing in to a fleet with four criticals must not play four sounds.
    const sound = await live();

    expect(sound.announce(["a", "b", "c", "d"])).toBe(false);
    expect(soundsPlayed()).toBe(0);
  });

  it("sounds for a condition that appears afterwards", async () => {
    const sound = await live();
    sound.announce(["a"]);

    expect(sound.announce(["a", "b"])).toBe(true);
    expect(soundsPlayed()).toBe(1);
  });

  it("says nothing when the set has not changed", async () => {
    const sound = await live();
    sound.announce(["a"]);

    expect(sound.announce(["a"])).toBe(false);
  });

  it("says nothing when a condition merely clears", async () => {
    const sound = await live();
    sound.announce(["a", "b"]);

    expect(sound.announce(["a"])).toBe(false);
  });

  it("sounds again when a cleared condition comes back", async () => {
    const sound = await live();
    // No throttle to wait out: nothing has sounded yet in this test, because the
    // first observation only seeds and the second had nothing fresh.
    sound.announce(["a"]);
    sound.announce([]);

    expect(sound.announce(["a"])).toBe(true);
  });

  it("collapses a burst into one sound", async () => {
    // Twenty conditions arriving together is one event to a person in the room.
    const sound = await live();
    sound.announce([]);

    expect(sound.announce(["a"])).toBe(true);
    expect(sound.announce(["a", "b"])).toBe(false);
    expect(soundsPlayed()).toBe(1);
  });

  it("sounds again once the throttle window has passed", async () => {
    vi.useFakeTimers();
    const sound = await live();
    sound.announce([]);
    sound.announce(["a"]);

    vi.advanceTimersByTime(SOUND_THROTTLE_MS + 1);
    expect(sound.announce(["a", "b"])).toBe(true);
  });

  it("consumes ids while silent, so unmuting does not replay the shift", async () => {
    // Coming back from lunch should not sound for everything that happened while the
    // room was quiet — those conditions are already on screen.
    const sound = await live();
    sound.announce([]);
    sound.setMuted(true);

    expect(sound.announce(["a"])).toBe(false);
    sound.setMuted(false);
    expect(sound.announce(["a"])).toBe(false);
  });
});

describe("the three preferences", () => {
  it("mutes, and says that is why it is silent", async () => {
    const sound = useAlertSound();
    await sound.unlock();
    sound.setMuted(true);

    expect(sound.silentReason.value).toBe("muted");
    expect(localStorage.getItem(ALERT_SOUND_KEYS.muted)).toBe("1");
  });

  it("previews the volume it was just set to", async () => {
    const sound = useAlertSound();
    await sound.unlock();
    oscillators.length = 0;
    gains.length = 0;

    sound.setVolume("high");
    expect(soundsPlayed()).toBe(1);
    const loud = Math.max(...gains.map((gain) => gain.peak));

    gains.length = 0;
    sound.setVolume("low");
    expect(Math.max(...gains.map((gain) => gain.peak))).toBeLessThan(loud);
  });

  it("does not preview a volume change while muted", async () => {
    const sound = useAlertSound();
    await sound.unlock();
    sound.setMuted(true);
    oscillators.length = 0;

    sound.setVolume("high");
    expect(soundsPlayed()).toBe(0);
  });

  it("reports the quiet window as the reason, distinctly from muted", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 30, 23, 30));
    const sound = useAlertSound();
    await sound.unlock();
    sound.setQuietHours("night");

    expect(sound.silentReason.value).toBe("quiet");
  });

  it("updates the status and gates new alerts across the quiet-hours boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 30, 21, 59, 59));
    const statusTime = ref(Date.now());
    const sound = useAlertSound(() => statusTime.value);
    await sound.unlock();
    sound.setQuietHours("night");
    sound.announce([]);
    expect(sound.silentReason.value).toBe("");
    expect(sound.announce(["before"])).toBe(true);

    // Alert delivery checks wall time even if the display ticker has not caught up.
    vi.setSystemTime(new Date(2026, 7, 30, 22, 0, 10));
    expect(sound.announce(["before", "during"])).toBe(false);
    statusTime.value = Date.now();
    expect(sound.silentReason.value).toBe("quiet");

    vi.setSystemTime(new Date(2026, 7, 31, 8, 0));
    statusTime.value = Date.now();
    expect(sound.silentReason.value).toBe("");
    expect(sound.announce(["before", "during"])).toBe(false);
    expect(sound.announce(["before", "during", "after"])).toBe(true);
  });

  it("honors quiet hours for unlock, unmute and volume previews", async () => {
    const sound = useAlertSound();
    sound.setQuietHours("all");
    expect(await sound.unlock()).toBe(true);
    sound.setMuted(true);
    sound.setMuted(false);
    sound.setVolume("high");
    expect(soundsPlayed()).toBe(0);
  });

  it("remembers all three across a reload", () => {
    const sound = useAlertSound();
    sound.setMuted(true);
    sound.setVolume("low");
    sound.setQuietHours("night");
    __resetAlertSound();

    const restored = useAlertSound();
    expect(restored.muted.value).toBe(true);
    expect(restored.volume.value).toBe("low");
    expect(restored.quietHours.value).toBe("night");
  });

  it("ignores a stored value it does not recognise", () => {
    localStorage.setItem(ALERT_SOUND_KEYS.volume, "deafening");
    __resetAlertSound();

    expect(useAlertSound().volume.value).toBe("medium");
  });
});
