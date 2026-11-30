<script setup lang="ts">
/**
 * 部署 / 场景 — what the deployment has configured, whether it is actually there, and
 * editing it: create / edit / delete scene entries and upload their backdrop files.
 *
 * This was read-only on the stated ground that "editing a scene means editing the map a vehicle
 * localises against". This page reverses that for the same reason the device-onboarding wizard
 * did: the console renders these backdrops, it does not push maps to vehicles, so writing scene
 * config is operator/deployment domain and the read-only red line (no command dispatch) holds.
 * The backend re-validates every write and confines uploads to the scene-maps root.
 *
 * ## Why it checks the resources rather than just listing them
 *
 * The single most confusing failure this console can show is a scene that renders as
 * 暂无可用地图 or with a blank backdrop, because every plausible cause looks identical
 * from the map: the scene has no `imageUrl`, or it has one and the file 404s, or the
 * point cloud is there and the metadata beside it is not. The first release shipped with
 * `scenes.json` naming three SVGs that did not exist, and defect 9.4 is the raster
 * backdrop failing *silently*. So each configured URL is fetched and reported as
 * present or missing.
 *
 * The check is a `GET` with `Range: bytes=0-0`, not a `HEAD`: nginx serves static
 * files under `/scene-maps/` and a HEAD there is fine, but a point cloud can be tens
 * of megabytes and some setups answer HEAD from a different code path than GET. Asking
 * for one byte tests the path the map itself will use, without paying for the file.
 */
import UiHelpTip from "@/components/ui/UiHelpTip.vue";
import { FIELD_HELP } from "@/lib/fieldHelp";
import { computed, onMounted, ref, nextTick, watch } from "vue";
import { useDirtySnapshot } from "@/composables/useDirtySnapshot";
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
import { loadErrorMessage, makeMessageFor } from "@/lib/errorMessages";
import { notify } from "@/composables/useNotifications";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { useAutoRefresh } from "@/composables/useAutoRefresh";
import { useFieldErrors } from "@/composables/useFieldErrors";
import { useFleetStore } from "@/stores/fleet";
import { fleetApi, formatNumber } from "@/lib/fleet";
import type { SceneAssetKind, SceneDefinition } from "@/lib/fleet";
import type { SceneMapDefinition } from "@navfleet/shared";
import { textClasses } from "@/lib/uiClasses";
import { vOverflowTitle } from "@/directives/overflowTitle";

const fleet = useFleetStore();

const status = ref<"loading" | "ready" | "error">("loading");
/** A re-query of data already on screen (see `UiBusyRegion`); the first load is `status`. */
const refreshing = ref(false);
const scenes = ref<SceneDefinition[]>([]);
const loadError = ref("");
const scenesRequest = useLatestRequest();
const resourcesRequest = useLatestRequest();

/** `url → present`. Absent from the map means "not checked yet". */
const resourceState = ref<Record<string, boolean | "checking">>({});

type ResourceKind = {
  field: string;
  label: string;
  /** What the map loses when this one is missing. */
  consequence: string;
};

/**
 * The resource fields a scene can carry, in the order the map consumes them. Written
 * out rather than derived, because each needs its own sentence about what breaks —
 * "this URL 404s" is only useful next to what the operator will therefore not see.
 */
const RESOURCE_KINDS: readonly ResourceKind[] = [
  {
    field: "imageUrl",
    label: "栅格底图",
    consequence: "地图没有底图，只剩边框与设备标记",
  },
  {
    field: "metadataUrl",
    label: "底图元数据",
    consequence: "缺它时用场景自身的 origin / resolution，通常仍可显示",
  },
  {
    field: "pointCloudUrl",
    label: "点云",
    consequence: "点云背景不出现，地图会退回栅格底图或空白",
  },
  {
    field: "pointCloudMetaUrl",
    label: "点云元数据",
    consequence: "点云无法定位到世界坐标，背景会被跳过",
  },
  {
    field: "overlayUrl",
    label: "路网叠加（Lanelet2）",
    consequence: "地图上没有车道线，只有底图与设备",
  },
  {
    field: "osmUrl",
    label: "OSM 源文件",
    consequence: "后端据它生成路网叠加；缺它时叠加也不会有",
  },
];

/**
 * One byte, through the same path the map uses. A rejected fetch and a non-2xx are
 * both "missing" as far as an operator is concerned — the distinction between a 404
 * and a broken proxy is in the browser's network panel, not on this page.
 */
const checkResource = async (url: string, isCurrent: () => boolean): Promise<void> => {
  try {
    const response = await fetch(url, {
      cache: "no-store",
      headers: { Range: "bytes=0-0" },
    });
    if (isCurrent()) resourceState.value[url] = response.ok || response.status === 206;
  } catch {
    if (isCurrent()) resourceState.value[url] = false;
  }
};

const urlsOf = (scene: SceneDefinition): string[] =>
  RESOURCE_KINDS.map((kind) => scene[kind.field] as string | undefined).filter(
    (url): url is string => typeof url === "string" && url.length > 0,
  );

const load = async (): Promise<void> => {
  const isCurrent = scenesRequest.begin();
  refreshing.value = status.value === "ready";
  if (!refreshing.value) status.value = "loading";
  loadError.value = "";
  try {
    const payload = await fleetApi.getScenes();
    if (!isCurrent()) return;
    scenes.value = [...(payload.items ?? [])].sort((left, right) =>
      String(left.sceneId).localeCompare(String(right.sceneId)),
    );
    status.value = "ready";
    // Only a successful list fetch supersedes its resource checks. A failed refresh leaves the
    // displayed list and its checks intact.
    const isLatestProbe = resourcesRequest.begin();
    const urls = [...new Set(scenes.value.flatMap(urlsOf))];
    resourceState.value = Object.fromEntries(urls.map((url) => [url, "checking"]));
    for (const url of urls) void checkResource(url, isLatestProbe);
  } catch (error) {
    if (!isCurrent()) return;
    loadError.value = loadErrorMessage(error, "场景列表加载失败，请稍后重试");
    if (!refreshing.value) status.value = "error";
  } finally {
    if (isCurrent()) refreshing.value = false;
  }
};

onMounted(() => void load());

/** Vehicles configured onto each scene — the reason a broken map matters. */
const devicesByScene = computed<Record<string, string[]>>(() => {
  const map: Record<string, string[]> = {};
  for (const device of fleet.devices) {
    const sceneId = device.sceneId;
    if (!sceneId) continue;
    (map[sceneId] ??= []).push(device.deviceName || device.deviceId);
  }
  return map;
});

interface ResourceRow {
  label: string;
  url: string;
  consequence: string;
  state: boolean | "checking";
}

const rowsOf = (scene: SceneDefinition): ResourceRow[] =>
  RESOURCE_KINDS.flatMap((kind) => {
    const url = scene[kind.field] as string | undefined;
    if (!url) return [];
    return [
      {
        label: kind.label,
        url,
        consequence: kind.consequence,
        state: resourceState.value[url] ?? "checking",
      },
    ];
  });

/** The world extent, stated the way the map derives it. */
const extentOf = (scene: SceneDefinition): string => {
  const bounds = scene.bounds as
    { minX: number; maxX: number; minY: number; maxY: number } | undefined;
  if (bounds) {
    return `x ${formatNumber(bounds.minX, 1)} – ${formatNumber(bounds.maxX, 1)} · y ${formatNumber(bounds.minY, 1)} – ${formatNumber(bounds.maxY, 1)}`;
  }
  const width = Number(scene.width);
  const height = Number(scene.height);
  const resolution = Number(scene.resolution);
  if (![width, height, resolution].every(Number.isFinite)) return "--";
  // Same derivation SceneMap does when a scene states no bounds.
  return `${formatNumber(width * resolution, 1)} × ${formatNumber(height * resolution, 1)} m（由宽高与分辨率推出）`;
};

const missingCount = computed(
  () => scenes.value.filter((scene) => rowsOf(scene).some((row) => row.state === false)).length,
);

// ── Create / edit / delete (admin) ──────────────────────────────────────────
/** Upload kinds offered in the form, with the scene URL field each fills. */
const ASSET_KINDS: { value: SceneAssetKind; label: string; field: string }[] = [
  { value: "image", label: "栅格底图（SVG/PNG/JPG）", field: "imageUrl" },
  { value: "pointcloud", label: "点云（PCD）", field: "pointCloudUrl" },
  { value: "osm", label: "路网源文件（OSM）", field: "osmUrl" },
  {
    value: "pointcloudmeta",
    label: "点云元数据（JSON）",
    field: "pointCloudMetaUrl",
  },
];
const ASSET_KIND_OPTIONS = ASSET_KINDS.map(({ value, label }) => ({
  value,
  label,
}));

const ERROR_MESSAGES: Record<string, string> = {
  invalid_scenes: "场景配置不合法，请检查各字段",
  invalid_asset: "上传的文件内容不合法",
  invalid_asset_kind: "不支持的底图类型",
  asset_too_large: "文件超过大小上限",
  empty_upload: "文件为空",
  forbidden: "当前账号没有编辑场景的权限",
};
const messageFor = makeMessageFor(ERROR_MESSAGES);

type Mode = "create" | "edit" | null;
const mode = ref<Mode>(null);
const saving = ref(false);
const formError = ref("");
const editingId = ref("");
const fSceneId = ref("");
const fSceneName = ref("");
const fDescription = ref("");
const fMapFrame = ref("map");
const fResolution = ref("0.05");
const fWidth = ref("");
const fHeight = ref("");
const fOriginX = ref("0");
const fOriginY = ref("0");
const fOriginYaw = ref("");
const fAssetKind = ref<SceneAssetKind>("image");
const fAssetFile = ref<File | null>(null);
const assetFileInput = ref<HTMLInputElement | null>(null);
const { errors, clearOn, setErrors, report } = useFieldErrors();
clearOn(fSceneId, "sceneId");
clearOn(fSceneName, "sceneName");
clearOn(fResolution, "resolution");
clearOn(fWidth, "width");
clearOn(fHeight, "height");

const dialogTitle = computed(() => (mode.value === "create" ? "新增场景" : "编辑场景"));

const openCreate = (): void => {
  mode.value = "create";
  formError.value = "";
  setErrors({});
  editingId.value = "";
  fSceneId.value = "";
  fSceneName.value = "";
  fDescription.value = "";
  fMapFrame.value = "map";
  fResolution.value = "0.05";
  fWidth.value = "";
  fHeight.value = "";
  fOriginX.value = "0";
  fOriginY.value = "0";
  fOriginYaw.value = "";
  fAssetKind.value = "image";
  fAssetFile.value = null;
};

const openEdit = (scene: SceneDefinition): void => {
  mode.value = "edit";
  formError.value = "";
  setErrors({});
  editingId.value = String(scene.sceneId);
  fSceneId.value = String(scene.sceneId);
  fSceneName.value = String(scene.sceneName ?? "");
  fDescription.value = String(scene.description ?? "");
  fMapFrame.value = String(scene.mapFrame ?? "map");
  fResolution.value = String(scene.resolution ?? "");
  fWidth.value = String(scene.width ?? "");
  fHeight.value = String(scene.height ?? "");
  const origin = scene.origin as { x?: number; y?: number; yaw?: number } | undefined;
  fOriginX.value = String(origin?.x ?? 0);
  fOriginY.value = String(origin?.y ?? 0);
  fOriginYaw.value = String(origin?.yaw ?? 0);
  fAssetKind.value = "image";
  fAssetFile.value = null;
};

const close = (): void => {
  mode.value = null;
};

/**
 * Per-kind upload rules, mirrored from the backend (`MAX_ASSET_BYTES` in routes/scenes.ts and the
 * content sniffing in configRegistry): the picker only offers matching files, and an oversized
 * file is refused before it is uploaded rather than after the whole transfer.
 */
const ASSET_RULES: Record<SceneAssetKind, { accept: string; maxMb: number }> = {
  image: {
    accept: ".svg,.png,.jpg,.jpeg,image/svg+xml,image/png,image/jpeg",
    maxMb: 8,
  },
  pointcloud: { accept: ".pcd", maxMb: 64 },
  osm: { accept: ".osm,.xml", maxMb: 16 },
  pointcloudmeta: { accept: ".json,application/json", maxMb: 8 },
};
const assetAccept = computed(() => ASSET_RULES[fAssetKind.value].accept);

const onFileChosen = (event: Event): void => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  const { maxMb } = ASSET_RULES[fAssetKind.value];
  if (file && file.size > maxMb * 1024 * 1024) {
    fAssetFile.value = null;
    input.value = "";
    formError.value = `文件过大：该类型底图最大 ${maxMb} MB（所选文件 ${(file.size / 1024 / 1024).toFixed(1)} MB）`;
    return;
  }
  fAssetFile.value = file;
};

const positive = (value: string): number | null => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const submit = async (): Promise<void> => {
  if (!mode.value || !editable.value) return;
  formError.value = "";
  const fieldErrors: Record<string, string> = {};
  const id = fSceneId.value.trim();
  if (!id) {
    fieldErrors.sceneId = "请输入场景 ID";
  } else if (!/^[A-Za-z0-9._-]+$/.test(id) || /^\.+$/.test(id)) {
    fieldErrors.sceneId = "只能是字母、数字、点、下划线、连字符";
  } else if (mode.value === "create" && scenes.value.some((s) => s.sceneId === id)) {
    fieldErrors.sceneId = "场景 ID 已存在";
  }
  if (!fSceneName.value.trim()) {
    fieldErrors.sceneName = "请输入名称";
  }
  const resolution = positive(fResolution.value);
  const width = positive(fWidth.value);
  const height = positive(fHeight.value);
  if (resolution === null) fieldErrors.resolution = "需为大于 0 的数";
  if (width === null) fieldErrors.width = "需为大于 0 的数";
  if (height === null) fieldErrors.height = "需为大于 0 的数";
  if (report(fieldErrors)) return;
  // Narrowed by the guard above (each null set a field error and returned).
  if (resolution === null || width === null || height === null) return;
  const originX = Number(fOriginX.value);
  const originY = Number(fOriginY.value);
  const originYaw = Number(fOriginYaw.value);
  if (![originX, originY, originYaw].every(Number.isFinite)) {
    formError.value = "原点坐标必须是数字";
    return;
  }

  saving.value = true;
  // Set once an upload has overwritten the file the scene already uses: from then on the new
  // backdrop is live, so a failed scenes.json save must say so instead of reading as "nothing saved".
  let replacedInPlace = false;
  try {
    const existing =
      mode.value === "edit" ? scenes.value.find((s) => s.sceneId === editingId.value) : undefined;
    const entry: Record<string, unknown> = {
      ...(existing ?? {}),
      sceneId: id,
      sceneName: fSceneName.value.trim() || id,
      description: fDescription.value.trim() || undefined,
      mapFrame: fMapFrame.value.trim() || "map",
      resolution,
      width,
      height,
      origin: { x: originX, y: originY, yaw: originYaw },
    };
    // A chosen file uploads first; the returned /scene-maps/ URL goes onto the entry so the
    // written scenes.json points at it (a new file, or a new extension). An in-place replace
    // returns the same URL and is already in effect.
    if (fAssetFile.value) {
      const field = ASSET_KINDS.find((k) => k.value === fAssetKind.value)!.field;
      const { url } = await fleetApi.uploadSceneAsset(id, fAssetKind.value, fAssetFile.value);
      replacedInPlace = url === entry[field];
      entry[field] = url;
    }
    const next = [
      ...scenes.value.filter((s) => s.sceneId !== id),
      entry,
    ] as unknown as SceneMapDefinition[];
    await fleetApi.putScenes(next);
    notify(mode.value === "create" ? "已新增场景" : "已更新场景", {
      type: "success",
    });
    close();
    // The maps on other pages of this tab read the store's copy; refresh it now rather than on
    // the next config-reload broadcast.
    void fleet.loadSceneCatalog();
    await load();
  } catch (error) {
    const message = replacedInPlace
      ? `底图已替换并生效，但场景设置未保存：${messageFor(error)}`
      : messageFor(error);
    formError.value = message;
    notify(message, {
      type: "error",
      dedupeKey: "scene-write-failed",
    });
  } finally {
    saving.value = false;
  }
};

const confirmDelete = ref<{ id: string; label: string } | null>(null);
const deleting = ref(false);
// Writes replace the whole scene list. A stale or still-loading list is for display only.
const editable = computed(
  () =>
    status.value === "ready" &&
    !loadError.value &&
    !refreshing.value &&
    !saving.value &&
    !deleting.value,
);

// Re-read the scene list (and re-probe its resources) when the operator returns to the tab,
// instead of a manual 重新检查 button — but never while a create/edit dialog or the delete
// confirm is open, so a refresh cannot pull the form out from under an in-progress edit.
useAutoRefresh(() => void load(), {
  enabled: () =>
    mode.value === null && confirmDelete.value === null && !saving.value && !deleting.value,
});

const runDelete = async (): Promise<void> => {
  const target = confirmDelete.value;
  if (!target || !editable.value) return;
  deleting.value = true;
  try {
    const next = scenes.value.filter(
      (s) => s.sceneId !== target.id,
    ) as unknown as SceneMapDefinition[];
    await fleetApi.putScenes(next);
    notify("已删除场景", { type: "success" });
    confirmDelete.value = null;
    void fleet.loadSceneCatalog();
    await load();
  } catch (error) {
    notify(messageFor(error), {
      type: "error",
      dedupeKey: "scene-delete-failed",
    });
  } finally {
    deleting.value = false;
  }
};

// Unsaved-changes guard for the dialog: snapshot the form once it is filled, so Esc / a backdrop
// click asks before discarding edits (see UiModal `dirty`).
const formSnapshot = useDirtySnapshot(() => [
  fSceneId.value,
  fSceneName.value,
  fDescription.value,
  fMapFrame.value,
  fResolution.value,
  fWidth.value,
  fHeight.value,
  fOriginX.value,
  fOriginY.value,
  fOriginYaw.value,
  fAssetKind.value,
  fAssetFile.value && [fAssetFile.value.name, fAssetFile.value.size, fAssetFile.value.lastModified],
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
      <UiButton size="sm" :disabled="!editable" @click="openCreate"> 新增场景 </UiButton>
    </template>

    <AppSectionTabs />

    <div v-if="loadError" class="flex flex-wrap items-center gap-2">
      <UiErrorState>{{ loadError }}{{ status === "ready" ? "，下方为上次结果" : "" }}</UiErrorState>
      <UiButton variant="secondary" size="sm" @click="load">重试</UiButton>
    </div>

    <UiLoading
      v-if="status === 'loading'"
      kind="cards"
      :rows="2"
      :columns="1"
      label="正在加载场景配置"
    />

    <UiBusyRegion
      v-else-if="status === 'ready'"
      :busy="refreshing"
      content-class="flex flex-col gap-4"
    >
      <p v-if="!scenes.length" class="text-sm text-ink-muted">
        车队没有配置任何场景；设备仍会以 GPS 显示，但场景地图不可用
      </p>

      <template v-else>
        <!-- Stated up front because it is the answer someone came here for. -->
        <p
          v-if="missingCount"
          class="m-0 rounded-sm border border-warning bg-warning-wash px-3 py-2 text-sm text-warning-ink"
          role="status"
        >
          {{ missingCount }}
          个场景有取不到的资源，下面逐条标出；这类缺失在地图上看起来只是"没有底图"
        </p>

        <section
          v-for="scene in scenes"
          :key="scene.sceneId"
          class="flex flex-col gap-3 rounded-md border border-border bg-surface-raised p-4"
        >
          <header class="flex flex-wrap items-baseline gap-2">
            <h3 class="text-md font-semibold text-ink">
              {{ scene.sceneName || scene.sceneId }}
            </h3>
            <span class="font-mono text-2xs text-ink-subtle">{{ scene.sceneId }}</span>
            <div class="ml-auto flex gap-1">
              <UiButton variant="ghost" size="sm" :disabled="!editable" @click="openEdit(scene)"
                >编辑</UiButton
              >
              <UiButton
                variant="ghost"
                size="sm"
                :disabled="!editable"
                @click="
                  confirmDelete = {
                    id: String(scene.sceneId),
                    label: String(scene.sceneName || scene.sceneId),
                  }
                "
                >删除</UiButton
              >
            </div>
          </header>

          <dl class="m-0 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
            <div class="flex flex-col gap-0.5">
              <dt class="text-xs text-ink-muted">世界范围</dt>
              <dd class="m-0 font-mono text-sm text-ink">
                {{ extentOf(scene) }}
              </dd>
            </div>
            <div class="flex flex-col gap-0.5">
              <dt class="text-xs text-ink-muted">分辨率</dt>
              <dd class="m-0 font-mono text-sm text-ink">
                {{ formatNumber(scene.resolution, 3, " m/px") }}
              </dd>
            </div>
            <div class="flex flex-col gap-0.5">
              <dt class="text-xs text-ink-muted">地图坐标系</dt>
              <dd class="m-0 font-mono text-sm text-ink">
                {{ scene.mapFrame || "--" }}
              </dd>
            </div>
            <div class="flex flex-col gap-0.5">
              <dt class="text-xs text-ink-muted">在此场景的设备</dt>
              <dd v-overflow-title class="m-0 text-sm text-ink" :class="textClasses.field">
                {{ (devicesByScene[scene.sceneId] ?? []).join("、") || "无" }}
              </dd>
            </div>
          </dl>

          <div v-if="rowsOf(scene).length" class="flex flex-col gap-2">
            <h4 class="font-mono text-2xs tracking-wider text-ink-subtle uppercase">地图资源</h4>
            <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
              <li
                v-for="row in rowsOf(scene)"
                :key="row.label"
                class="flex flex-col gap-0.5 rounded-sm border border-border bg-surface p-2.5"
              >
                <div class="flex flex-wrap items-baseline gap-2">
                  <span class="text-sm text-ink">{{ row.label }}</span>
                  <!-- In words, not only a colour: this is the state the page exists
                     to report. -->
                  <span
                    class="rounded-xs px-1.5 py-0.5 font-mono text-2xs"
                    :class="
                      row.state === 'checking'
                        ? 'bg-surface-sunken text-ink-muted'
                        : row.state
                          ? 'bg-brand-wash text-brand-ink'
                          : 'bg-critical-wash text-critical-ink'
                    "
                  >
                    {{ row.state === "checking" ? "检查中" : row.state ? "可取得" : "取不到" }}
                  </span>
                  <code class="ml-auto min-w-0 font-mono text-2xs break-all text-ink-subtle">{{
                    row.url
                  }}</code>
                </div>
                <p v-if="row.state === false" class="m-0 text-xs text-critical-ink">
                  {{ row.consequence }}
                </p>
              </li>
            </ul>
          </div>

          <p v-else class="m-0 text-sm text-ink-muted">
            这个场景没有配置任何地图资源，所以它只提供坐标范围，地图区会显示"暂无可用地图"
          </p>
        </section>
      </template>
    </UiBusyRegion>
  </PageHeader>

  <!-- Create / edit scene -->
  <UiModal
    :pending="saving"
    :open="mode !== null"
    :dirty="formDirty"
    :autofocus="mode === 'create'"
    :title="dialogTitle"
    description="填写场景几何参数并可上传底图后提交"
    @update:open="
      (o) => {
        if (!o) close();
      }
    "
  >
    <form class="flex flex-col gap-3" :aria-busy="saving" @submit.prevent="submit">
      <UiFormField id="scene-id" label="场景 ID" required :error="errors.sceneId">
        <template #default="{ controlAttrs }">
          <UiInput
            v-model="fSceneId"
            v-bind="controlAttrs"
            type="text"
            :disabled="mode === 'edit' || saving"
            :invalid="!!errors.sceneId"
            size="sm"
          />
        </template>
      </UiFormField>
      <UiFormField id="scene-name" label="名称" required :error="errors.sceneName">
        <template #default="{ controlAttrs }">
          <UiInput
            v-model="fSceneName"
            v-bind="controlAttrs"
            type="text"
            :disabled="saving"
            :invalid="!!errors.sceneName"
            size="sm"
          />
        </template>
      </UiFormField>
      <label class="flex flex-col gap-1">
        <span class="text-sm font-medium text-ink">说明</span>
        <UiInput v-model="fDescription" type="text" :disabled="saving" size="sm" />
      </label>
      <label class="flex flex-col gap-1">
        <span class="flex items-center gap-1"
          ><span class="text-sm font-medium text-ink">地图坐标系</span
          ><UiHelpTip :text="FIELD_HELP.scene.mapFrame"
        /></span>
        <UiInput v-model="fMapFrame" type="text" :disabled="saving" size="sm" />
      </label>
      <div class="grid grid-cols-3 gap-2">
        <UiFormField id="scene-resolution" label="分辨率 m/px" required :error="errors.resolution">
          <template #label>
            <span>分辨率 m/px</span>
            <UiHelpTip :text="FIELD_HELP.scene.resolution" />
          </template>
          <template #default="{ controlAttrs }">
            <UiInput
              v-model="fResolution"
              v-bind="controlAttrs"
              type="text"
              :disabled="saving"
              :invalid="!!errors.resolution"
              size="sm"
            />
          </template>
        </UiFormField>
        <UiFormField id="scene-width" label="宽 px" required :error="errors.width">
          <template #label>
            <span>宽 px</span>
            <UiHelpTip :text="FIELD_HELP.scene.width" />
          </template>
          <template #default="{ controlAttrs }">
            <UiInput
              v-model="fWidth"
              v-bind="controlAttrs"
              type="text"
              :disabled="saving"
              :invalid="!!errors.width"
              size="sm"
            />
          </template>
        </UiFormField>
        <UiFormField id="scene-height" label="高 px" required :error="errors.height">
          <template #label>
            <span>高 px</span>
            <UiHelpTip :text="FIELD_HELP.scene.height" />
          </template>
          <template #default="{ controlAttrs }">
            <UiInput
              v-model="fHeight"
              v-bind="controlAttrs"
              type="text"
              :disabled="saving"
              :invalid="!!errors.height"
              size="sm"
            />
          </template>
        </UiFormField>
      </div>
      <div class="grid grid-cols-3 gap-2">
        <label class="flex flex-col gap-1">
          <span class="flex items-center gap-1"
            ><span class="text-sm font-medium text-ink">原点 x</span
            ><UiHelpTip :text="FIELD_HELP.scene.originX"
          /></span>
          <UiInput v-model="fOriginX" type="text" :disabled="saving" size="sm" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="flex items-center gap-1"
            ><span class="text-sm font-medium text-ink">原点 y</span
            ><UiHelpTip :text="FIELD_HELP.scene.originY"
          /></span>
          <UiInput v-model="fOriginY" type="text" :disabled="saving" size="sm" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="flex items-center gap-1"
            ><span class="text-sm font-medium text-ink">原点 yaw</span
            ><UiHelpTip :text="FIELD_HELP.scene.originYaw"
          /></span>
          <UiInput
            v-model="fOriginYaw"
            type="text"
            placeholder="弧度，逆时针"
            :disabled="saving"
            size="sm"
          />
        </label>
      </div>
      <fieldset class="flex flex-col gap-2 rounded-sm border border-border p-2">
        <legend class="flex items-center gap-1 px-1 text-sm font-medium text-ink">
          底图<UiHelpTip :text="FIELD_HELP.scene.assetKind" />
        </legend>
        <p class="m-0 text-xs text-ink-muted">
          选类型并上传文件；已引用同类底图时就地替换，否则落到 scene-maps 下
        </p>
        <UiSelect
          v-model="fAssetKind"
          :options="ASSET_KIND_OPTIONS"
          :disabled="saving"
          aria-label="底图类型"
        />
        <!-- The native file input renders as unstyled, barely-tappable text; present a real
             button that drives a hidden input, with the chosen filename beside it. -->
        <div class="flex items-center gap-2">
          <input
            ref="assetFileInput"
            type="file"
            class="hidden"
            :accept="assetAccept"
            :disabled="saving"
            @change="onFileChosen"
          />
          <UiButton size="sm" type="button" :disabled="saving" @click="assetFileInput?.click()">
            选择文件
          </UiButton>
          <span v-overflow-title class="flex-1 text-xs text-ink-muted" :class="textClasses.field">
            {{ fAssetFile ? fAssetFile.name : "未选择文件" }}
          </span>
        </div>
      </fieldset>
      <p v-if="formError" class="m-0 text-sm text-critical-ink" role="alert">
        {{ formError }}
      </p>
      <div class="mt-1 flex justify-end gap-2">
        <UiButton variant="secondary" size="sm" :disabled="saving" @click="close">取消</UiButton>
        <UiButton type="submit" size="sm" :disabled="saving">
          {{ saving ? "保存中…" : "保存" }}
        </UiButton>
      </div>
    </form>
  </UiModal>

  <UiConfirmDialog
    :open="confirmDelete !== null"
    :title="`删除场景 ${confirmDelete?.label ?? ''}？`"
    description="仅从 scenes.json 移除该场景条目；已上传的底图文件不受影响；该场景上的设备会退回 GPS 或空白地图"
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
