import { computed, ref } from "vue";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { fleetApi } from "@/lib/fleet";
import {
  DEFAULT_REPORT_CODES,
  buildCodebookIndex,
  describeDeviceCodesWith,
  type CodeChannel,
  type CodeState,
  type DescribedCode,
  type ReportCodeEntry,
} from "@navfleet/shared";

/**
 * The report-code dictionary the console renders against.
 *
 * Describing codes against the built-in table alone would show the reference meanings even
 * when a deployment has loaded its own 码表. This composable fetches the table **in effect** — the built-in base with the deployment's
 * `codebook.json` layered over it, from `GET /api/v1/codebook` — and describes against that.
 *
 * Module-level singleton: one fetch is shared by every consumer (the device-detail card and
 * the admin 报码字典 page), and `entries` starts at the built-in table so `describeDevice`
 * always resolves — a first paint before the fetch lands shows built-in meanings rather than
 * nothing, then refreshes. Admin import replaces `entries` with the merged table the backend
 * returns, so the page reflects the change without a reload.
 */
type LoadStatus = "idle" | "loading" | "ready" | "error";

const entries = ref<ReportCodeEntry[]>([...DEFAULT_REPORT_CODES]);
const status = ref<LoadStatus>("idle");
const refreshing = ref(false);
const refreshError = ref("");
// The cache outlives any one consumer, so this guard belongs to the shared state.
const codebookRequest = useLatestRequest();
let inflight: Promise<void> | null = null;

const index = computed(() => buildCodebookIndex(entries.value));

const load = async (force = false): Promise<void> => {
  if (!force && (inflight || (status.value === "ready" && !refreshError.value))) {
    await inflight;
    return;
  }
  const isCurrent = codebookRequest.begin();
  refreshError.value = "";
  if (status.value === "ready") refreshing.value = true;
  else status.value = "loading";
  inflight = (async () => {
    try {
      const { items } = await fleetApi.getCodebook();
      if (!isCurrent()) return;
      entries.value = items;
      status.value = "ready";
    } catch {
      if (!isCurrent()) return;
      if (status.value === "ready") refreshError.value = "刷新失败，仍显示上次结果";
      else status.value = "error";
    } finally {
      if (isCurrent()) {
        refreshing.value = false;
        inflight = null;
      }
    }
  })();
  await inflight;
};

/** Replace the deployment codebook (admin) and adopt the merged table the backend returns. */
const importCodebook = async (items: ReportCodeEntry[]): Promise<void> => {
  const result = await fleetApi.importCodebook(items);
  // A GET started before the write completed must not replace its confirmed result.
  codebookRequest.begin();
  inflight = null;
  entries.value = result.items;
  status.value = "ready";
  refreshing.value = false;
  refreshError.value = "";
};

/** Reset module state between tests. */
export const __resetCodebook = (): void => {
  codebookRequest.begin();
  entries.value = [...DEFAULT_REPORT_CODES];
  status.value = "idle";
  refreshing.value = false;
  refreshError.value = "";
  inflight = null;
};

export const useCodebook = () => ({
  entries: computed(() => entries.value),
  status: computed(() => status.value),
  refreshing: computed(() => refreshing.value),
  refreshError: computed(() => refreshError.value),
  index,
  load,
  importCodebook,
  describeDevice: (
    device:
      | Pick<
          { errorCode: CodeState; warningCode: CodeState; infoCode: CodeState },
          "errorCode" | "warningCode" | "infoCode"
        >
      | null
      | undefined,
  ): { channel: CodeChannel; described: DescribedCode }[] =>
    describeDeviceCodesWith(index.value, device),
});
