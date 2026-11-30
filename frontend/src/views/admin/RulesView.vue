<script setup lang="ts">
/**
 * 消息规则 — the alert-rule editor (admin, ; a tab of the 消息 section since ), the
 * console face of `rules.json`.
 *
 * The rules config is a fixed shape — a low-battery rule and an offline rule — so this is one
 * whole-config form (read-modify-write the whole object, like the codebook/vehicles writes), not a
 * list with dialogs. Each rule carries: 启用, a 作用范围 (设备 / 编队 / 标签, empty = whole fleet),
 * and its own knob (low-battery: 阈值% + 防抖秒; offline: 离线判定秒). The backend is the authority
 * (`PUT /rules/config` re-validates and merges over the built-in defaults); a refused write comes
 * back as `invalid_rules` and is mapped to a sentence.
 *
 * 只读红线：retuning thresholds / toggling a rule is deployment-domain config, not vehicle command
 * dispatch — this writes a config file, it does not steer a vehicle.
 */
import UiHelpTip from "@/components/ui/UiHelpTip.vue";
import { FIELD_HELP } from "@/lib/fieldHelp";
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { onBeforeRouteLeave } from "vue-router";
import { useAutoRefresh } from "@/composables/useAutoRefresh";
import { useDirtySnapshot } from "@/composables/useDirtySnapshot";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { fleetApi } from "@/lib/fleet";
import { DEFAULT_ALERT_RULES, type AlertRulesConfig, type RuleScope } from "@navfleet/shared";
import PageHeader from "@/components/PageHeader.vue";
import AppSectionTabs from "@/components/shell/AppSectionTabs.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiInput from "@/components/ui/UiInput.vue";
import RuleSection from "@/components/admin/RuleSection.vue";
import UiLoading from "@/components/ui/UiLoading.vue";
import UiErrorState from "@/components/ui/UiErrorState.vue";
import UiBusyRegion from "@/components/ui/UiBusyRegion.vue";
import type { RuleScopeModel } from "@/components/admin/RuleSection.vue";
import { useFleetStore } from "@/stores/fleet";
import { makeMessageFor } from "@/lib/errorMessages";
import { notify as toast } from "@/composables/useNotifications";

const fleet = useFleetStore();

const ERROR_MESSAGES: Record<string, string> = {
  invalid_rules: "规则校验未通过，请检查阈值与时间后重试",
};
const messageFor = makeMessageFor(ERROR_MESSAGES);

const status = ref<"loading" | "ready" | "error">("loading");
/** A re-query of data already on screen (see `UiBusyRegion`); the first load is `status`. */
const refreshing = ref(false);
const refreshError = ref("");
const rulesRequest = useLatestRequest();
const saving = ref(false);
const formError = ref("");
const formDisabled = computed(
  () => status.value !== "ready" || saving.value || refreshing.value || Boolean(refreshError.value),
);

// ── Editable form state (flattened from the config; 设备/编队 scope as id arrays, 标签 as comma text) ──
const lbEnabled = ref(true);
const lbThreshold = ref("20");
const lbDebounce = ref("0");
const offEnabled = ref(true);
const offAfter = ref("");

/**
 * 设备 / 编队 are picked from the live fleet (multi-select) rather than typed, so a scope can only
 * name things that exist; 标签 stays free text because tags are arbitrary and have no roster. The
 * per-section rendering (and keeping a departed id selectable) lives in `RuleSection`.
 */
const lbScope = ref<RuleScopeModel>({
  deviceIds: [],
  formationIds: [],
  tags: "",
});
const offScope = ref<RuleScopeModel>({
  deviceIds: [],
  formationIds: [],
  tags: "",
});

const scopeToModel = (scope?: RuleScope): RuleScopeModel => ({
  deviceIds: [...(scope?.deviceIds ?? [])],
  formationIds: [...(scope?.formationIds ?? [])],
  tags: (scope?.tags ?? []).join(", "),
});
const splitList = (text: string): string[] =>
  text
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
/** Only include a `scope` when some dimension is listed — an empty scope means whole-fleet. */
const modelToScope = (model: RuleScopeModel): RuleScope | undefined => {
  const scope: RuleScope = {};
  const tags = splitList(model.tags);
  if (model.deviceIds.length) scope.deviceIds = [...model.deviceIds];
  if (model.formationIds.length) scope.formationIds = [...model.formationIds];
  if (tags.length) scope.tags = tags;
  return model.deviceIds.length || model.formationIds.length || tags.length ? scope : undefined;
};

/** Options from the live fleet, name-labelled; sorted lists already come from the store. */
const deviceOptions = computed(() =>
  fleet.sortedDevices.map((device) => ({
    value: device.deviceId,
    label: device.deviceName || device.deviceId,
  })),
);
const formationOptions = computed(() =>
  fleet.sortedFormations.map((formation) => ({
    value: formation.formationId,
    label: formation.formationName || formation.formationId,
  })),
);

/** The last config the server confirmed — the thing 撤销 restores to. */
const lastSaved = ref<AlertRulesConfig | null>(null);

const applyConfig = (config: AlertRulesConfig): void => {
  lbEnabled.value = config.lowBattery.enabled;
  lbThreshold.value = String(config.lowBattery.thresholdPct);
  lbDebounce.value = String(config.lowBattery.debounceSeconds ?? 0);
  lbScope.value = scopeToModel(config.lowBattery.scope);
  offEnabled.value = config.offline.enabled;
  offAfter.value =
    config.offline.afterSeconds === undefined ? "" : String(config.offline.afterSeconds);
  offScope.value = scopeToModel(config.offline.scope);
};

const load = async (): Promise<void> => {
  const isCurrent = rulesRequest.begin();
  refreshError.value = "";
  if (status.value === "ready") refreshing.value = true;
  else status.value = "loading";
  try {
    const config = (await fleetApi.getAlertRules()).config;
    if (!isCurrent()) return;
    applyConfig(config);
    lastSaved.value = config;
    rulesSnapshot.mark();
    formError.value = "";
    status.value = "ready";
  } catch {
    if (!isCurrent()) return;
    if (status.value === "ready") refreshError.value = "刷新失败，仍显示上次结果；请重试";
    else status.value = "error";
  } finally {
    if (isCurrent()) refreshing.value = false;
  }
};
onMounted(() => void load());

// ── Build + validate + save ──────────────────────────────────────────────────────
/** A positive number from a text field, or an error string naming the field. */
const parsePositive = (text: string, label: string): { value: number } | { error: string } => {
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) {
    return { error: `${label}需为大于 0 的数字` };
  }
  return { value };
};

const submit = async (): Promise<void> => {
  if (formDisabled.value) return;
  formError.value = "";
  const threshold = parsePositive(lbThreshold.value, "低电量阈值");
  if ("error" in threshold) {
    formError.value = threshold.error;
    return;
  }
  const debounceRaw = Number(lbDebounce.value);
  if (!Number.isFinite(debounceRaw) || debounceRaw < 0) {
    formError.value = "低电量防抖窗口需为不小于 0 的数字";
    return;
  }
  let offlineAfter: number | undefined;
  // `type="number"` inputs can hand back a number rather than the string the ref started as,
  // so coerce before trimming: an empty field means "use the server default" (no afterSeconds).
  const offAfterText = String(offAfter.value).trim();
  if (offAfterText !== "") {
    const after = parsePositive(offAfterText, "离线判定时间");
    if ("error" in after) {
      formError.value = after.error;
      return;
    }
    offlineAfter = after.value;
  }

  const config: AlertRulesConfig = {
    lowBattery: {
      enabled: lbEnabled.value,
      thresholdPct: threshold.value,
      debounceSeconds: debounceRaw,
      ...(modelToScope(lbScope.value) ? { scope: modelToScope(lbScope.value) } : {}),
    },
    offline: {
      enabled: offEnabled.value,
      ...(offlineAfter === undefined ? {} : { afterSeconds: offlineAfter }),
      ...(modelToScope(offScope.value) ? { scope: modelToScope(offScope.value) } : {}),
    },
  };

  saving.value = true;
  try {
    const previous = lastSaved.value;
    const saved = (await fleetApi.putAlertRules(config)).config;
    applyConfig(saved);
    lastSaved.value = saved;
    void nextTick(rulesSnapshot.mark);
    toast("消息规则已保存", {
      type: "success",
      // Undo restores the config the server last held — a config write is easy to misfire and
      // tedious to retype, so it gets the same undo the bulk-ack actions do.
      ...(previous ? { action: { label: "撤销", handler: () => void undoSave(previous) } } : {}),
    });
  } catch (error) {
    formError.value = messageFor(error);
  } finally {
    saving.value = false;
  }
};

/** Re-save a prior config (the 撤销 of a save). Keeps `lastSaved` in step so a second undo is a no-op. */
const undoSave = async (previous: AlertRulesConfig): Promise<void> => {
  saving.value = true;
  try {
    const restored = (await fleetApi.putAlertRules(previous)).config;
    // A refresh begun before the undo completed could return the config it replaced.
    rulesRequest.begin();
    refreshing.value = false;
    refreshError.value = "";
    applyConfig(restored);
    lastSaved.value = restored;
    status.value = "ready";
    void nextTick(rulesSnapshot.mark);
    toast("已撤销，恢复上一版消息规则", { type: "info" });
  } catch (error) {
    formError.value = messageFor(error);
  } finally {
    saving.value = false;
  }
};

const resetToDefaults = (): void => applyConfig(DEFAULT_ALERT_RULES);

// Unsaved-changes guard: this page is one form, so leaving it (another page, or closing the tab)
// with edits not yet saved asks first rather than dropping them.
const rulesSnapshot = useDirtySnapshot(() => [
  lbEnabled.value,
  lbThreshold.value,
  lbDebounce.value,
  lbScope.value,
  offEnabled.value,
  offAfter.value,
  offScope.value,
]);
useAutoRefresh(() => void load(), {
  enabled: () => status.value === "ready" && !rulesSnapshot.dirty.value && !saving.value,
});
onBeforeRouteLeave(() =>
  rulesSnapshot.dirty.value ? window.confirm("消息规则有未保存的修改，确定离开吗？") : true,
);
const warnBeforeUnload = (event: BeforeUnloadEvent): void => {
  if (!rulesSnapshot.dirty.value) return;
  event.preventDefault();
  event.returnValue = "";
};
window.addEventListener("beforeunload", warnBeforeUnload);
onBeforeUnmount(() => window.removeEventListener("beforeunload", warnBeforeUnload));
</script>

<template>
  <PageHeader title="消息">
    <template #actions>
      <UiButton variant="secondary" size="sm" :disabled="formDisabled" @click="resetToDefaults">
        恢复默认
      </UiButton>
      <UiButton size="sm" :disabled="formDisabled" @click="submit">保存</UiButton>
    </template>

    <AppSectionTabs />

    <div v-if="refreshError" class="flex flex-wrap items-center gap-2">
      <UiErrorState>{{ refreshError }}</UiErrorState>
      <UiButton variant="secondary" size="sm" :disabled="saving" @click="load">重试</UiButton>
    </div>

    <UiLoading
      v-if="status === 'loading'"
      kind="cards"
      :rows="2"
      :columns="1"
      label="正在加载消息规则"
    />
    <UiErrorState v-else-if="status === 'error'">无法加载消息规则</UiErrorState>

    <UiBusyRegion v-else :busy="refreshing">
      <form class="flex flex-col gap-5" :aria-busy="saving" @submit.prevent="submit">
        <RuleSection
          title="低电量预警"
          scope-label="低电量"
          :enabled="lbEnabled"
          :scope="lbScope"
          :device-options="deviceOptions"
          :formation-options="formationOptions"
          :disabled="formDisabled"
          @update:enabled="(value) => (lbEnabled = value)"
          @update:scope="(value) => (lbScope = value)"
        >
          <template #default="{ disabled }">
            <div class="flex flex-wrap gap-3">
              <label class="flex flex-col gap-1">
                <span class="flex items-center gap-1"
                  ><span class="text-sm font-medium text-ink">触发阈值（%）</span
                  ><UiHelpTip :text="FIELD_HELP.rules.thresholdPct"
                /></span>
                <UiInput
                  v-model="lbThreshold"
                  type="number"
                  min="1"
                  max="100"
                  :disabled="disabled"
                  size="sm"
                  class="w-28"
                />
              </label>
              <label class="flex flex-col gap-1">
                <span class="flex items-center gap-1"
                  ><span class="text-sm font-medium text-ink">防抖窗口（秒）</span
                  ><UiHelpTip :text="FIELD_HELP.rules.debounceSeconds"
                /></span>
                <UiInput
                  v-model="lbDebounce"
                  type="number"
                  min="0"
                  :disabled="disabled"
                  size="sm"
                  class="w-28"
                />
              </label>
            </div>
          </template>
        </RuleSection>

        <RuleSection
          title="设备离线"
          scope-label="离线"
          :enabled="offEnabled"
          :scope="offScope"
          :device-options="deviceOptions"
          :formation-options="formationOptions"
          :disabled="formDisabled"
          @update:enabled="(value) => (offEnabled = value)"
          @update:scope="(value) => (offScope = value)"
        >
          <template #default="{ disabled }">
            <label class="flex flex-col gap-1">
              <span class="flex items-center gap-1"
                ><span class="text-sm font-medium text-ink">离线判定（秒）</span
                ><UiHelpTip :text="FIELD_HELP.rules.afterSeconds"
              /></span>
              <UiInput
                v-model="offAfter"
                type="number"
                min="1"
                placeholder="留空用系统默认"
                :disabled="disabled"
                size="sm"
                class="w-28"
              />
            </label>
          </template>
        </RuleSection>

        <p v-if="formError" class="m-0 text-sm text-critical-ink" role="alert">
          {{ formError }}
        </p>
        <!-- 恢复默认 only refills the form; nothing is written until 保存. -->
        <p class="m-0 text-2xs text-ink-subtle">
          「恢复默认」仅重置表单为内置默认值，点「保存」后才写入生效
        </p>
      </form>
    </UiBusyRegion>
  </PageHeader>
</template>
