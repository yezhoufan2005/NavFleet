<script setup lang="ts">
/**
 * 部署 / 编队 edits the whole formations array. The member picker uses the configured devices
 * supplied with the formation config, so it also offers registered devices that have yet to report.
 */
import UiHelpTip from "@/components/ui/UiHelpTip.vue";
import { FIELD_HELP } from "@/lib/fieldHelp";
import { computed, onMounted, ref, nextTick, watch } from "vue";
import { useDirtySnapshot } from "@/composables/useDirtySnapshot";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { fleetApi } from "@/lib/fleet";
import type { FormationConfig, FormationConfigResponse } from "@navfleet/shared";
import PageHeader from "@/components/PageHeader.vue";
import UiLoading from "@/components/ui/UiLoading.vue";
import UiErrorState from "@/components/ui/UiErrorState.vue";
import UiBusyRegion from "@/components/ui/UiBusyRegion.vue";
import AppSectionTabs from "@/components/shell/AppSectionTabs.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiInput from "@/components/ui/UiInput.vue";
import UiFormField from "@/components/ui/UiFormField.vue";
import UiSelect from "@/components/ui/UiSelect.vue";
import UiConfirmDialog from "@/components/ui/UiConfirmDialog.vue";
import UiModal from "@/components/ui/UiModal.vue";
import { tableClasses, textClasses } from "@/lib/uiClasses";
import { vOverflowTitle } from "@/directives/overflowTitle";
import { makeMessageFor } from "@/lib/errorMessages";
import { notify } from "@/composables/useNotifications";
import { useFieldErrors } from "@/composables/useFieldErrors";
import { loadDefaultSceneOptions } from "@/lib/sceneOptions";

const ERROR_MESSAGES: Record<string, string> = {
  invalid_formations: "编队配置不合法，请检查各字段",
  unknown_device_in_formation: "编队引用了未配置的设备",
  unknown_scene_in_formation: "所选场景不存在，请重新选择",
  forbidden: "当前账号没有编辑编队的权限",
};
const messageFor = makeMessageFor(ERROR_MESSAGES);

const status = ref<"loading" | "ready" | "error">("loading");
/** A re-query of data already on screen (see `UiBusyRegion`); the first load is `status`. */
const refreshing = ref(false);
const loadError = ref("");
const devices = ref<FormationConfigResponse["devices"]>([]);
const formations = ref<FormationConfig[]>([]);
const sceneOptions = ref<{ value: string; label: string }[]>([]);
const latestRequest = useLatestRequest();

const load = async (): Promise<void> => {
  loadError.value = "";
  const isCurrent = latestRequest.begin();
  if (status.value === "ready") refreshing.value = true;
  else status.value = "loading";
  try {
    const [config, scenes] = await Promise.all([
      fleetApi.getFormationConfig(),
      loadDefaultSceneOptions(),
    ]);
    if (!isCurrent()) return;
    devices.value = config.devices;
    formations.value = config.formations;
    sceneOptions.value = scenes;
    refreshing.value = false;
    status.value = "ready";
  } catch {
    if (!isCurrent()) return;
    refreshing.value = false;
    if (status.value === "ready") {
      loadError.value = "刷新失败，仍显示上次结果；请重试";
    } else {
      status.value = "error";
      loadError.value = "";
    }
  }
};
onMounted(() => void load());

const deviceOptions = computed(() =>
  devices.value.map(({ deviceId, deviceName }) => ({
    value: deviceId,
    label: deviceName || deviceId,
  })),
);
const countLabel = computed(() =>
  formations.value.length ? `共 ${formations.value.length} 条记录` : "",
);

// ── Create / edit ────────────────────────────────────────────────────────────
type Mode = "create" | "edit" | null;
const mode = ref<Mode>(null);
const saving = ref(false);
const formError = ref("");
const { errors, clearOn, setErrors, report } = useFieldErrors();
const editingId = ref("");
const fId = ref("");
const fName = ref("");
const fDeviceIds = ref<string[]>([]);
const fSceneId = ref("");
const fDescription = ref("");
const fColor = ref("");
// Clear a field's red state as soon as the operator starts fixing it.
clearOn(fId, "formationId");
clearOn(fName, "name");
clearOn(fDeviceIds, "deviceIds");

const openCreate = (): void => {
  mode.value = "create";
  formError.value = "";
  setErrors({});
  editingId.value = "";
  fId.value = "";
  fName.value = "";
  fDeviceIds.value = [];
  fSceneId.value = "";
  fDescription.value = "";
  fColor.value = "";
};
const openEdit = (formation: FormationConfig): void => {
  mode.value = "edit";
  formError.value = "";
  setErrors({});
  editingId.value = formation.formationId;
  fId.value = formation.formationId;
  fName.value = formation.formationName ?? "";
  fDeviceIds.value = [...formation.deviceIds];
  fSceneId.value = formation.sceneId ?? "";
  fDescription.value = formation.description ?? "";
  fColor.value = formation.color ?? "";
};
const close = (): void => {
  mode.value = null;
};
const toggleDevice = (deviceId: string): void => {
  fDeviceIds.value = fDeviceIds.value.includes(deviceId)
    ? fDeviceIds.value.filter((id) => id !== deviceId)
    : [...fDeviceIds.value, deviceId];
};

const persist = async (next: FormationConfig[]): Promise<boolean> => {
  try {
    const result = await fleetApi.putFormationConfig(next);
    formations.value = result.formations;
    return true;
  } catch (error) {
    formError.value = messageFor(error);
    notify(messageFor(error), { type: "error" });
    return false;
  }
};

const submit = async (): Promise<void> => {
  formError.value = "";
  const id = fId.value.trim();
  const fieldErrors: Record<string, string> = {};
  if (!id) {
    fieldErrors.formationId = "请输入编队 ID";
  } else if (mode.value === "create" && formations.value.some((f) => f.formationId === id)) {
    fieldErrors.formationId = "编队 ID 已存在";
  }
  if (!fName.value.trim()) {
    fieldErrors.name = "请输入名称";
  }
  if (fDeviceIds.value.length === 0) {
    fieldErrors.deviceIds = "请至少选择一台设备";
  }
  if (report(fieldErrors)) return;
  saving.value = true;
  const entry: FormationConfig = {
    formationId: id,
    formationName: fName.value.trim() || id,
    deviceIds: [...fDeviceIds.value],
    sceneId: fSceneId.value || undefined,
    description: fDescription.value.trim() || undefined,
    color: fColor.value.trim() || undefined,
  };
  const next =
    mode.value === "edit"
      ? formations.value.map((f) => (f.formationId === editingId.value ? entry : f))
      : [...formations.value, entry];
  const ok = await persist(next);
  saving.value = false;
  if (ok) {
    notify(mode.value === "create" ? "已新增编队" : "已更新编队", {
      type: "success",
    });
    mode.value = null;
  }
};

// ── Delete (confirm) ───────────────────────────────────────────────────────────
const confirmDelete = ref<{ id: string; label: string } | null>(null);
const deleting = ref(false);
const runDelete = async (): Promise<void> => {
  const target = confirmDelete.value;
  if (!target) return;
  deleting.value = true;
  const ok = await persist(formations.value.filter((f) => f.formationId !== target.id));
  deleting.value = false;
  if (ok) {
    notify("已删除", { type: "success" });
    confirmDelete.value = null;
  }
};

const dialogTitle = computed(() => (mode.value === "create" ? "新增编队" : "编辑编队"));

// Unsaved-changes guard for the dialog: snapshot the form once it is filled, so Esc / a backdrop
// click asks before discarding edits (see UiModal `dirty`).
const formSnapshot = useDirtySnapshot(() => [
  fId.value,
  fName.value,
  fDeviceIds.value,
  fSceneId.value,
  fDescription.value,
  fColor.value,
]);
watch(
  () => mode.value !== null,
  (isOpen) => {
    if (isOpen) void nextTick(formSnapshot.mark);
  },
);
const formDirty = formSnapshot.dirty;
</script>

<template>
  <PageHeader title="部署">
    <template #actions>
      <UiButton size="sm" :disabled="status !== 'ready' || devices.length === 0" @click="openCreate"
        >新增编队</UiButton
      >
    </template>

    <AppSectionTabs />

    <UiErrorState v-if="loadError" role="alert">
      {{ loadError }}
      <UiButton class="ml-2" variant="secondary" size="sm" @click="load">重试</UiButton>
    </UiErrorState>
    <UiLoading v-if="status === 'loading'" label="正在加载编队配置" :columns="5" action />
    <UiErrorState v-else-if="status === 'error'">无法加载编队配置</UiErrorState>

    <UiBusyRegion v-else :busy="refreshing" content-class="flex flex-col gap-4">
      <p class="m-0 text-xs text-ink-subtle">{{ countLabel }}</p>
      <div :class="tableClasses.wrapper">
        <table :class="[tableClasses.table, 'table-fixed', 'min-w-[40rem]']">
          <!-- Shared column-width standard (`tableClasses`): bases are measured content widths,
               slack spread proportionally; long names truncate. -->
          <colgroup>
            <col class="w-40" />
            <col class="w-32" />
            <col class="w-20" />
            <col class="w-36" />
            <col class="w-32" />
          </colgroup>
          <thead :class="tableClasses.thead">
            <tr>
              <th scope="col" class="px-3 py-2">编队 ID</th>
              <th scope="col" class="px-3 py-2">名称</th>
              <th scope="col" class="px-3 py-2">设备数量</th>
              <th scope="col" class="px-3 py-2">场景</th>
              <th scope="col" class="py-2 pr-6 pl-3 text-right">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="formations.length === 0">
              <td colspan="5" class="px-3 py-3 text-sm text-ink-muted">暂无编队配置</td>
            </tr>
            <tr
              v-for="formation in formations"
              :key="formation.formationId"
              :class="tableClasses.row"
            >
              <th
                v-overflow-title
                scope="row"
                class="px-3 py-2 font-mono text-2xs text-ink"
                :class="textClasses.cell"
              >
                {{ formation.formationId }}
              </th>
              <td v-overflow-title class="px-3 py-2 text-ink-muted" :class="textClasses.cell">
                {{ formation.formationName }}
              </td>
              <td class="px-3 py-2 text-ink-muted">{{ formation.deviceIds.length }} 台</td>
              <td v-overflow-title class="px-3 py-2 text-ink-muted" :class="textClasses.cell">
                {{ formation.sceneId || "—" }}
              </td>
              <td class="px-3 py-2">
                <div class="flex justify-end gap-1">
                  <UiButton variant="ghost" size="sm" @click="openEdit(formation)">编辑</UiButton>
                  <UiButton
                    variant="ghost"
                    size="sm"
                    @click="
                      confirmDelete = {
                        id: formation.formationId,
                        label: formation.formationName || formation.formationId,
                      }
                    "
                  >
                    删除
                  </UiButton>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </UiBusyRegion>
  </PageHeader>

  <!-- Formation create/edit -->
  <UiModal
    :pending="saving"
    :open="mode !== null"
    :dirty="formDirty"
    :autofocus="mode === 'create'"
    :title="dialogTitle"
    description="填写编队配置后提交"
    @update:open="
      (o) => {
        if (!o) close();
      }
    "
  >
    <form novalidate class="flex flex-col gap-3" :aria-busy="saving" @submit.prevent="submit">
      <UiFormField id="formation-id" label="编队 ID" required :error="errors.formationId">
        <template #default="{ controlAttrs }">
          <UiInput
            v-model="fId"
            v-bind="controlAttrs"
            type="text"
            :disabled="mode === 'edit' || saving"
            :invalid="!!errors.formationId"
            size="sm"
          />
        </template>
      </UiFormField>
      <UiFormField id="formation-name" label="名称" required :error="errors.name">
        <template #default="{ controlAttrs }">
          <UiInput
            v-model="fName"
            v-bind="controlAttrs"
            type="text"
            :disabled="saving"
            :invalid="!!errors.name"
            size="sm"
          />
        </template>
      </UiFormField>
      <fieldset
        class="flex flex-col gap-1"
        :data-invalid="errors.deviceIds ? 'true' : undefined"
        :aria-describedby="errors.deviceIds ? 'formation-devices-error' : undefined"
        :tabindex="errors.deviceIds ? -1 : undefined"
      >
        <legend class="text-sm font-medium text-ink">
          设备 <span aria-hidden="true" class="text-critical-ink">*</span>
          <span class="sr-only">（必填）</span>
        </legend>
        <div
          class="flex max-h-40 flex-col gap-1 overflow-auto rounded-sm border p-2"
          :class="errors.deviceIds ? 'border-critical' : 'border-border'"
        >
          <label
            v-for="option in deviceOptions"
            :key="option.value"
            class="flex items-center gap-2"
          >
            <input
              type="checkbox"
              :checked="fDeviceIds.includes(option.value)"
              :disabled="saving"
              @change="toggleDevice(option.value)"
            />
            <span class="text-sm text-ink">{{ option.label }}</span>
          </label>
        </div>
        <p
          v-if="errors.deviceIds"
          id="formation-devices-error"
          class="m-0 text-xs text-critical-ink"
          role="alert"
        >
          {{ errors.deviceIds }}
        </p>
      </fieldset>
      <label class="flex flex-col gap-1">
        <span class="flex items-center gap-1"
          ><span class="text-sm font-medium text-ink">默认场景</span
          ><UiHelpTip :text="FIELD_HELP.formation.defaultScene"
        /></span>
        <UiSelect v-model="fSceneId" :options="sceneOptions" aria-label="编队默认场景" />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-sm font-medium text-ink">描述</span>
        <UiInput v-model="fDescription" type="text" :disabled="saving" size="sm" />
      </label>
      <label class="flex flex-col gap-1">
        <span class="flex items-center gap-1"
          ><span class="text-sm font-medium text-ink">颜色</span
          ><UiHelpTip :text="FIELD_HELP.formation.color"
        /></span>
        <UiInput
          v-model="fColor"
          type="text"
          placeholder="如 #46d7c3"
          :disabled="saving"
          size="sm"
        />
      </label>
      <p v-if="formError" class="text-sm text-critical-ink" role="alert">
        {{ formError }}
      </p>
      <div class="mt-1 flex justify-end gap-2">
        <UiButton variant="secondary" size="sm" :disabled="saving" @click="close">取消</UiButton>
        <UiButton type="submit" size="sm" :disabled="saving">
          {{ saving ? "提交中…" : "保存" }}
        </UiButton>
      </div>
    </form>
  </UiModal>

  <UiConfirmDialog
    :open="confirmDelete !== null"
    :title="`删除编队 ${confirmDelete?.label ?? ''}？`"
    description="移除该编队配置，不影响其中设备本身"
    confirm-label="删除"
    :pending="deleting"
    @update:open="
      (o) => {
        if (!o) confirmDelete = null;
      }
    "
    @confirm="runDelete"
  />
</template>
