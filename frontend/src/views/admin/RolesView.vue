<script setup lang="ts">
/**
 * 用户 / 角色 — custom RBAC roles (admin, ; split out of the old 角色与用户组 page in ).
 *
 * A **custom role** is a named capability subset. A user's effective capabilities are their
 * base-role preset ∪ every capability carried by a role in a group they belong to (see the
 * 用户组 tab) — so an admin can delegate exactly one ability (say 报码字典 writes) without handing
 * out the full admin role. Users keep their built-in base role (管理员/操作员/只读); this page never
 * changes that — it only defines the roles a group can layer on top.
 *
 * The gate is enforced server-side; this page is the console face of `/api/v1/rbac/roles`. Every
 * destructive action confirms; the backend's stable error codes (重名 / 角色被组占用 / 不存在)
 * become sentences via `messageFor`.
 */
import UiHelpTip from "@/components/ui/UiHelpTip.vue";
import { FIELD_HELP } from "@/lib/fieldHelp";
import { computed, onMounted, ref, nextTick, watch } from "vue";
import { useDirtySnapshot } from "@/composables/useDirtySnapshot";
import { fleetApi } from "@/lib/fleet";
import {
  CAPABILITIES,
  canGrantCapabilities,
  type Capability,
  type RbacGroup,
  type RbacRole,
} from "@navfleet/shared";
import PageHeader from "@/components/PageHeader.vue";
import UiLoading from "@/components/ui/UiLoading.vue";
import UiErrorState from "@/components/ui/UiErrorState.vue";
import UiBusyRegion from "@/components/ui/UiBusyRegion.vue";
import AppSectionTabs from "@/components/shell/AppSectionTabs.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiInput from "@/components/ui/UiInput.vue";
import UiFormField from "@/components/ui/UiFormField.vue";
import UiConfirmDialog from "@/components/ui/UiConfirmDialog.vue";
import UiModal from "@/components/ui/UiModal.vue";
import { tableClasses, textClasses } from "@/lib/uiClasses";
import { vOverflowTitle } from "@/directives/overflowTitle";
import { makeMessageFor } from "@/lib/errorMessages";
import { CAPABILITY_LABELS } from "@/lib/accessLabels";
import { notify } from "@/composables/useNotifications";
import { useFieldErrors } from "@/composables/useFieldErrors";
import { useAuth } from "@/composables/useAuth";

const ERROR_MESSAGES: Record<string, string> = {
  conflict: "名称已存在（不区分大小写）",
  unknown_member: "成员中有不存在的用户，请从列表中选择",
  not_found: "目标不存在，或引用了不存在的角色",
  role_in_use: "该角色仍被某个用户组引用，先从组里移除再删除",
  rank_forbidden: "只能授出你自己有的权限；该角色还可能被高于你的用户使用",
};
const messageFor = makeMessageFor(ERROR_MESSAGES, "操作失败，请稍后重试");

/** A role's capabilities as the 能力 column reads them. */
const capabilityText = (capabilities: readonly Capability[]): string =>
  capabilities.map((capability) => CAPABILITY_LABELS[capability]).join("、") || "—";

/**
 * The hierarchy rule (enforced by the backend): a non-admin may only grant permissions it holds, so
 * the rest are greyed out in the picker and a role carrying any of them cannot be edited or deleted.
 * A role a group hands to someone the caller cannot manage (itself included) is locked too —
 * editing it would raise or strip that person — so the page also reads the groups and users.
 */
const { state: authState } = useAuth();
const actor = computed(() => ({
  role: authState.user?.role ?? ("viewer" as const),
  capabilities: authState.capabilities,
}));
const canGrant = (capability: Capability): boolean =>
  canGrantCapabilities(actor.value, [capability]);
const holdsAll = (role: RbacRole): boolean => canGrantCapabilities(actor.value, role.capabilities);
/** Members of groups that use this role whom the caller may not manage. */
const usedAbove = (role: RbacRole): boolean =>
  groups.value
    .filter((group) => group.roleIds.includes(role.id))
    .flatMap((group) => group.memberUsernames)
    .some((username) => unmanageable.value.has(username));
const isRoleLocked = (role: RbacRole): boolean => !holdsAll(role) || usedAbove(role);
const lockReason = (role: RbacRole): string | undefined =>
  !holdsAll(role)
    ? "含有你没有的权限，无法修改"
    : usedAbove(role)
      ? "该角色经用户组授给了你或高于你的用户，无法修改"
      : undefined;

// ── Data ───────────────────────────────────────────────────────────────────────
const roles = ref<RbacRole[]>([]);
const groups = ref<RbacGroup[]>([]);
const unmanageable = ref<Set<string>>(new Set());
const status = ref<"loading" | "ready" | "error">("loading");
/** A re-query of data already on screen (see `UiBusyRegion`); the first load is `status`. */
const refreshing = ref(false);
const loadError = ref("");

const load = async (): Promise<void> => {
  loadError.value = "";
  if (status.value === "ready") refreshing.value = true;
  else status.value = "loading";
  try {
    const [result, groupResult, userResult] = await Promise.all([
      fleetApi.getRbacRoles(),
      fleetApi.getRbacGroups(),
      fleetApi.getUsers(),
    ]);
    roles.value = result.roles;
    groups.value = groupResult.groups;
    unmanageable.value = new Set(
      userResult.users.filter((user) => user.manageable === false).map((user) => user.username),
    );
    refreshing.value = false;
    status.value = "ready";
  } catch {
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

// ── Role dialog ──────────────────────────────────────────────────────────────────
const roleMode = ref<"create" | "edit" | null>(null);
const roleEditingId = ref<string | null>(null);
const rName = ref("");
const rCaps = ref<Capability[]>([]);
const roleSaving = ref(false);
const roleError = ref("");
const { errors, clearOn, setErrors, report } = useFieldErrors();
clearOn(rName, "name");

const openCreateRole = (): void => {
  roleEditingId.value = null;
  rName.value = "";
  rCaps.value = [];
  roleError.value = "";
  setErrors({});
  roleMode.value = "create";
};
const openEditRole = (role: RbacRole): void => {
  roleEditingId.value = role.id;
  rName.value = role.name;
  rCaps.value = [...role.capabilities];
  roleError.value = "";
  setErrors({});
  roleMode.value = "edit";
};
const closeRoleDialog = (): void => {
  roleMode.value = null;
};
const toggleCap = (capability: Capability): void => {
  rCaps.value = rCaps.value.includes(capability)
    ? rCaps.value.filter((value) => value !== capability)
    : [...rCaps.value, capability];
};

const submitRole = async (): Promise<void> => {
  const name = rName.value.trim();
  if (report(name ? {} : { name: "请输入名称" })) return;
  roleSaving.value = true;
  roleError.value = "";
  const payload = { name, capabilities: rCaps.value };
  try {
    if (roleMode.value === "edit" && roleEditingId.value) {
      await fleetApi.updateRbacRole(roleEditingId.value, payload);
    } else {
      await fleetApi.createRbacRole(payload);
    }
    notify("角色已保存", { type: "success" });
    closeRoleDialog();
    await load();
  } catch (error) {
    roleError.value = messageFor(error);
  } finally {
    roleSaving.value = false;
  }
};

const confirmRoleDelete = ref<RbacRole | null>(null);
/** Guards the delete confirmation against a double click while the request is in flight. */
const deletePending = ref(false);
const deleteRole = async (): Promise<void> => {
  if (deletePending.value) return;
  deletePending.value = true;
  try {
    const role = confirmRoleDelete.value;
    if (!role) return;
    try {
      await fleetApi.deleteRbacRole(role.id);
      notify("角色已删除", { type: "success" });
      await load();
    } catch (error) {
      notify(messageFor(error), { type: "error" });
    } finally {
      confirmRoleDelete.value = null;
    }
  } finally {
    deletePending.value = false;
  }
};

const roleDialogTitle = computed(() => (roleMode.value === "edit" ? "编辑角色" : "新建角色"));

// Unsaved-changes guard for the dialog: snapshot the form once it is filled, so Esc / a backdrop
// click asks before discarding edits (see UiModal `dirty`).
const formSnapshot = useDirtySnapshot(() => [rName.value, rCaps.value]);
watch(
  () => roleMode.value !== null,
  (isOpen) => {
    if (isOpen) void nextTick(formSnapshot.mark);
  },
);
const formDirty = formSnapshot.dirty;
</script>

<template>
  <PageHeader title="用户">
    <template #actions>
      <UiButton size="sm" @click="openCreateRole">新建角色</UiButton>
    </template>

    <AppSectionTabs />

    <UiErrorState v-if="loadError" role="alert">
      {{ loadError }}
      <UiButton class="ml-2" variant="secondary" size="sm" @click="load">重试</UiButton>
    </UiErrorState>
    <UiLoading v-if="status === 'loading'" label="正在加载角色" :columns="3" action />
    <UiErrorState v-else-if="status === 'error'">无法加载角色</UiErrorState>

    <UiBusyRegion v-else :busy="refreshing" content-class="flex flex-col gap-4">
      <p v-if="!roles.length" class="text-sm text-ink-muted" role="status">还没有角色</p>
      <p v-else class="m-0 text-xs text-ink-subtle">共 {{ roles.length }} 条记录</p>
      <div v-if="roles.length" :class="tableClasses.wrapper">
        <table :class="[tableClasses.table, 'table-fixed', 'min-w-[33rem]']">
          <!-- Shared column-width standard (`tableClasses`): bases are measured content widths,
               slack spread proportionally. 能力 (the long capability list) wraps within its column. -->
          <colgroup>
            <col class="w-32" />
            <col class="w-64" />
            <col class="w-36" />
          </colgroup>
          <thead :class="tableClasses.thead">
            <tr>
              <th scope="col" class="px-3 py-2">名称</th>
              <th scope="col" class="px-3 py-2">能力</th>
              <th scope="col" class="py-2 pr-6 pl-3 text-right">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="role in roles" :key="role.id" :class="tableClasses.row">
              <td v-overflow-title class="px-3 py-2 text-ink" :class="textClasses.cell">
                {{ role.name }}
              </td>
              <td class="px-3 py-2 text-ink-muted">
                {{ capabilityText(role.capabilities) }}
              </td>
              <td class="px-3 py-2">
                <span class="flex justify-end gap-2" :title="lockReason(role)">
                  <UiButton
                    variant="ghost"
                    size="sm"
                    :disabled="isRoleLocked(role)"
                    @click="openEditRole(role)"
                    >编辑</UiButton
                  >
                  <UiButton
                    variant="ghost"
                    size="sm"
                    :disabled="isRoleLocked(role)"
                    @click="confirmRoleDelete = role"
                    >删除</UiButton
                  >
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </UiBusyRegion>

    <!-- Role dialog -->
    <UiModal
      :pending="roleSaving"
      :open="roleMode !== null"
      :dirty="formDirty"
      :autofocus="roleMode === 'create'"
      :title="roleDialogTitle"
      description="填写角色名与能力后提交"
      @update:open="
        (open) => {
          if (!open) closeRoleDialog();
        }
      "
    >
      <form
        novalidate
        class="flex flex-col gap-3"
        :aria-busy="roleSaving"
        @submit.prevent="submitRole"
      >
        <UiFormField id="role-name" label="名称" required :error="errors.name">
          <template #default="{ controlAttrs }">
            <UiInput
              v-model="rName"
              v-bind="controlAttrs"
              type="text"
              :disabled="roleSaving"
              :invalid="!!errors.name"
              size="sm"
            />
          </template>
        </UiFormField>
        <fieldset class="flex flex-col gap-1 border-0 p-0">
          <legend class="flex items-center gap-1 mb-1 text-sm font-medium text-ink">
            能力<UiHelpTip :text="FIELD_HELP.role.capabilities" />
          </legend>
          <div class="grid max-h-56 grid-cols-2 gap-1 overflow-auto">
            <label
              v-for="capability in CAPABILITIES"
              :key="capability"
              class="flex items-center gap-2 text-xs text-ink-muted"
              :class="{ 'opacity-50': !canGrant(capability) }"
              :title="canGrant(capability) ? undefined : '你没有这项权限，无法授出'"
            >
              <input
                type="checkbox"
                class="size-4"
                :checked="rCaps.includes(capability)"
                :disabled="roleSaving || !canGrant(capability)"
                @change="toggleCap(capability)"
              />
              {{ CAPABILITY_LABELS[capability] }}
            </label>
          </div>
        </fieldset>
        <p v-if="roleError" class="m-0 text-sm text-critical-ink" role="alert">
          {{ roleError }}
        </p>
        <div class="flex justify-end gap-2">
          <UiButton
            variant="secondary"
            size="sm"
            type="button"
            :disabled="roleSaving"
            @click="closeRoleDialog"
            >取消</UiButton
          >
          <UiButton size="sm" type="submit" :disabled="roleSaving">保存</UiButton>
        </div>
      </form>
    </UiModal>

    <UiConfirmDialog
      :open="confirmRoleDelete !== null"
      :pending="deletePending"
      :title="`删除角色「${confirmRoleDelete?.name ?? ''}」？`"
      description="引用此角色的用户组将失去它带来的能力；被引用时不能删除"
      confirm-label="删除"
      @update:open="
        (open) => {
          if (!open) confirmRoleDelete = null;
        }
      "
      @confirm="deleteRole"
    />
  </PageHeader>
</template>
