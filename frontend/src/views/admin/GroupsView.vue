<script setup lang="ts">
/**
 * 用户 / 用户组 — RBAC user groups (admin, ; split out of the old 角色与用户组 page in ).
 *
 * A **user group** binds a set of users to a set of custom roles (defined on the 角色 tab). A
 * member's effective capabilities are their base-role preset ∪ every capability carried by a role
 * in a group they belong to — so a group is how an admin actually hands out a delegated ability.
 * Kiosk accounts are read-only by construction and never gain capabilities from a group, so the
 * member picker flags them.
 *
 * The gate is enforced server-side; this page is the console face of `/api/v1/rbac/groups`. It
 * reads the role and user lists to populate its picker. Every destructive action confirms; stable
 * backend error codes (重名 / 引用不存在的角色 / 不存在) become sentences via `messageFor`.
 */
import { computed, onMounted, ref, nextTick, watch } from "vue";
import { useDirtySnapshot } from "@/composables/useDirtySnapshot";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { fleetApi, type AdminUser } from "@/lib/fleet";
import { canGrantCapabilities, type RbacGroup, type RbacRole } from "@navfleet/shared";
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
import { notify } from "@/composables/useNotifications";
import { useFieldErrors } from "@/composables/useFieldErrors";
import { useAuth } from "@/composables/useAuth";

const ERROR_MESSAGES: Record<string, string> = {
  conflict: "名称已存在（不区分大小写）",
  unknown_member: "成员中有不存在的用户，请从列表中选择",
  not_found: "目标不存在，或引用了不存在的角色",
  role_in_use: "该角色仍被某个用户组引用，先从组里移除再删除",
  rank_forbidden: "只能把你自己有的权限，分给角色低于你、且权限不超过你的用户",
};
const messageFor = makeMessageFor(ERROR_MESSAGES, "操作失败，请稍后重试");

// ── Data ───────────────────────────────────────────────────────────────────────
const roles = ref<RbacRole[]>([]);
const groups = ref<RbacGroup[]>([]);
const users = ref<AdminUser[]>([]);
const status = ref<"loading" | "ready" | "error">("loading");
/** A re-query of data already on screen (see `UiBusyRegion`); the first load is `status`. */
const refreshing = ref(false);
const refreshError = ref("");
const groupsRequest = useLatestRequest();

const load = async (): Promise<void> => {
  const isCurrent = groupsRequest.begin();
  refreshError.value = "";
  if (status.value === "ready") refreshing.value = true;
  else status.value = "loading";
  try {
    const [roleResult, groupResult, userResult] = await Promise.all([
      fleetApi.getRbacRoles(),
      fleetApi.getRbacGroups(),
      fleetApi.getUsers(),
    ]);
    if (!isCurrent()) return;
    roles.value = roleResult.roles;
    groups.value = groupResult.groups;
    users.value = userResult.users;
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

const roleName = (id: string): string => roles.value.find((role) => role.id === id)?.name ?? id;

/**
 * The hierarchy rule (enforced by the backend): a non-admin may only hand out roles whose
 * permissions it holds, to members it can manage (`manageable` on each user). Anything else is
 * greyed out here, and a group touching any of it cannot be edited or deleted.
 */
const { state: authState } = useAuth();
const actor = computed(() => ({
  role: authState.user?.role ?? ("viewer" as const),
  capabilities: authState.capabilities,
}));
const canUseRole = (id: string): boolean => {
  const role = roles.value.find((candidate) => candidate.id === id);
  return !role || canGrantCapabilities(actor.value, role.capabilities);
};
const manageableUsernames = computed(
  () =>
    new Set(users.value.filter((user) => user.manageable !== false).map((user) => user.username)),
);
const canUseMember = (username: string): boolean => manageableUsernames.value.has(username);
const isGroupLocked = (group: RbacGroup): boolean =>
  !group.roleIds.every(canUseRole) ||
  !group.memberUsernames.every(
    // A name with no account is the backend's unknown-member case, not a rank one.
    (username) => canUseMember(username) || !users.value.some((user) => user.username === username),
  );
const LOCK_REASON = "组内有高于你的权限或成员，无法修改";

// ── Group dialog ──────────────────────────────────────────────────────────────────
const groupMode = ref<"create" | "edit" | null>(null);
const groupEditingId = ref<string | null>(null);
const gName = ref("");
const gDesc = ref("");
const gRoleIds = ref<string[]>([]);
const gMembers = ref<string[]>([]);
const groupSaving = ref(false);
const groupError = ref("");
const { errors, clearOn, setErrors, report } = useFieldErrors();
clearOn(gName, "name");

const openCreateGroup = (): void => {
  groupEditingId.value = null;
  gName.value = "";
  gDesc.value = "";
  gRoleIds.value = [];
  gMembers.value = [];
  groupError.value = "";
  setErrors({});
  groupMode.value = "create";
};
const openEditGroup = (group: RbacGroup): void => {
  groupEditingId.value = group.id;
  gName.value = group.name;
  gDesc.value = group.description;
  gRoleIds.value = [...group.roleIds];
  gMembers.value = [...group.memberUsernames];
  groupError.value = "";
  setErrors({});
  groupMode.value = "edit";
};
const closeGroupDialog = (): void => {
  groupMode.value = null;
};
const toggleGroupRole = (id: string): void => {
  gRoleIds.value = gRoleIds.value.includes(id)
    ? gRoleIds.value.filter((value) => value !== id)
    : [...gRoleIds.value, id];
};
const toggleGroupMember = (username: string): void => {
  gMembers.value = gMembers.value.includes(username)
    ? gMembers.value.filter((value) => value !== username)
    : [...gMembers.value, username];
};

const submitGroup = async (): Promise<void> => {
  const name = gName.value.trim();
  if (report(name ? {} : { name: "请输入名称" })) return;
  groupSaving.value = true;
  groupError.value = "";
  const payload = {
    name,
    description: gDesc.value.trim(),
    roleIds: gRoleIds.value,
    memberUsernames: gMembers.value,
  };
  try {
    if (groupMode.value === "edit" && groupEditingId.value) {
      await fleetApi.updateRbacGroup(groupEditingId.value, payload);
    } else {
      await fleetApi.createRbacGroup(payload);
    }
    notify("用户组已保存", { type: "success" });
    closeGroupDialog();
    await load();
  } catch (error) {
    groupError.value = messageFor(error);
  } finally {
    groupSaving.value = false;
  }
};

const confirmGroupDelete = ref<RbacGroup | null>(null);
/** Guards the delete confirmation against a double click while the request is in flight. */
const deletePending = ref(false);
const deleteGroup = async (): Promise<void> => {
  if (deletePending.value) return;
  deletePending.value = true;
  try {
    const group = confirmGroupDelete.value;
    if (!group) return;
    try {
      await fleetApi.deleteRbacGroup(group.id);
      notify("用户组已删除", { type: "success" });
      await load();
    } catch (error) {
      notify(messageFor(error), { type: "error" });
    } finally {
      confirmGroupDelete.value = null;
    }
  } finally {
    deletePending.value = false;
  }
};

const groupDialogTitle = computed(() => (groupMode.value === "edit" ? "编辑用户组" : "新建用户组"));
/** Kiosk accounts never gain capabilities from groups — flag them in the member picker. */
const kioskUsernames = computed(
  () => new Set(users.value.filter((user) => user.kiosk).map((user) => user.username)),
);

// Unsaved-changes guard for the dialog: snapshot the form once it is filled, so Esc / a backdrop
// click asks before discarding edits (see UiModal `dirty`).
const formSnapshot = useDirtySnapshot(() => [
  gName.value,
  gDesc.value,
  gRoleIds.value,
  gMembers.value,
]);
watch(
  () => groupMode.value !== null,
  (isOpen) => {
    if (isOpen) void nextTick(formSnapshot.mark);
  },
);
const formDirty = formSnapshot.dirty;
</script>

<template>
  <PageHeader title="用户">
    <template #actions>
      <UiButton size="sm" @click="openCreateGroup">新建用户组</UiButton>
    </template>

    <AppSectionTabs />

    <div v-if="refreshError" class="flex flex-wrap items-center gap-2">
      <UiErrorState>{{ refreshError }}</UiErrorState>
      <UiButton variant="secondary" size="sm" @click="load">重试</UiButton>
    </div>

    <UiLoading v-if="status === 'loading'" label="正在加载用户组" :columns="4" action />
    <UiErrorState v-else-if="status === 'error'">无法加载用户组</UiErrorState>

    <UiBusyRegion v-else :busy="refreshing" content-class="flex flex-col gap-4">
      <p v-if="!groups.length" class="text-sm text-ink-muted" role="status">还没有用户组</p>
      <p v-else class="m-0 text-xs text-ink-subtle">共 {{ groups.length }} 条记录</p>
      <div v-if="groups.length" :class="tableClasses.wrapper">
        <table :class="[tableClasses.table, 'table-fixed', 'min-w-[30rem]']">
          <!-- Shared column-width standard (`tableClasses`): bases are measured content widths,
               slack spread proportionally. 角色 is the longest field and truncates. -->
          <colgroup>
            <col class="w-32" />
            <col class="w-36" />
            <col class="w-16" />
            <col class="w-36" />
          </colgroup>
          <thead :class="tableClasses.thead">
            <tr>
              <th scope="col" class="px-3 py-2">名称</th>
              <th scope="col" class="px-3 py-2">角色</th>
              <th scope="col" class="px-3 py-2">成员</th>
              <th scope="col" class="py-2 pr-6 pl-3 text-right">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="group in groups" :key="group.id" :class="tableClasses.row">
              <td v-overflow-title class="px-3 py-2 text-ink" :class="textClasses.cell">
                {{ group.name }}
              </td>
              <td v-overflow-title class="px-3 py-2 text-ink-muted" :class="textClasses.cell">
                {{ group.roleIds.map(roleName).join("、") || "—" }}
              </td>
              <td class="px-3 py-2 text-ink-muted tabular-nums">
                {{ group.memberUsernames.length }} 人
              </td>
              <td class="px-3 py-2">
                <span
                  class="flex justify-end gap-2"
                  :title="isGroupLocked(group) ? LOCK_REASON : undefined"
                >
                  <UiButton
                    variant="ghost"
                    size="sm"
                    :disabled="isGroupLocked(group)"
                    @click="openEditGroup(group)"
                    >编辑</UiButton
                  >
                  <UiButton
                    variant="ghost"
                    size="sm"
                    :disabled="isGroupLocked(group)"
                    @click="confirmGroupDelete = group"
                    >删除</UiButton
                  >
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </UiBusyRegion>

    <!-- Group dialog -->
    <UiModal
      :pending="groupSaving"
      :open="groupMode !== null"
      :dirty="formDirty"
      :autofocus="groupMode === 'create'"
      :title="groupDialogTitle"
      description="填写组名、选择角色与成员后提交"
      max-width="lg"
      @update:open="
        (open) => {
          if (!open) closeGroupDialog();
        }
      "
    >
      <form
        novalidate
        class="flex flex-col gap-3"
        :aria-busy="groupSaving"
        @submit.prevent="submitGroup"
      >
        <UiFormField id="group-name" label="名称" required :error="errors.name">
          <template #default="{ controlAttrs }">
            <UiInput
              v-model="gName"
              v-bind="controlAttrs"
              type="text"
              :disabled="groupSaving"
              :invalid="!!errors.name"
              size="sm"
            />
          </template>
        </UiFormField>
        <UiFormField id="group-description" label="描述">
          <template #default="{ controlAttrs }">
            <UiInput
              v-model="gDesc"
              v-bind="controlAttrs"
              type="text"
              :disabled="groupSaving"
              size="sm"
            />
          </template>
        </UiFormField>
        <fieldset class="flex flex-col gap-1 border-0 p-0">
          <legend class="mb-1 text-sm font-medium text-ink">角色</legend>
          <p v-if="!roles.length" class="m-0 text-xs text-ink-subtle">
            还没定义角色，请先到「角色」标签新建一个角色再来
          </p>
          <div
            v-else
            class="flex max-h-32 flex-col gap-1 overflow-auto rounded-sm border border-border p-2"
          >
            <label
              v-for="role in roles"
              :key="role.id"
              class="flex items-center gap-2 text-xs text-ink-muted"
              :class="{ 'opacity-50': !canUseRole(role.id) }"
              :title="canUseRole(role.id) ? undefined : '含有你没有的权限，无法分配'"
            >
              <input
                type="checkbox"
                class="size-4"
                :checked="gRoleIds.includes(role.id)"
                :disabled="groupSaving || !canUseRole(role.id)"
                @change="toggleGroupRole(role.id)"
              />
              {{ role.name }}
            </label>
          </div>
        </fieldset>
        <fieldset class="flex flex-col gap-1 border-0 p-0">
          <legend class="mb-1 text-sm font-medium text-ink">成员</legend>
          <div
            class="flex max-h-40 flex-col gap-1 overflow-auto rounded-sm border border-border p-2"
          >
            <label
              v-for="user in users"
              :key="user.username"
              class="flex items-center gap-2 text-xs text-ink-muted"
              :class="{ 'opacity-50': !canUseMember(user.username) }"
              :title="
                canUseMember(user.username)
                  ? undefined
                  : '该用户的角色或权限不低于你，无法加入或移出'
              "
            >
              <input
                type="checkbox"
                class="size-4"
                :checked="gMembers.includes(user.username)"
                :disabled="groupSaving || !canUseMember(user.username)"
                @change="toggleGroupMember(user.username)"
              />
              {{ user.displayName || user.username }}
              <span v-if="kioskUsernames.has(user.username)" class="text-2xs text-ink-subtle"
                >（kiosk 只读，不受组提权）</span
              >
            </label>
          </div>
        </fieldset>
        <p v-if="groupError" class="m-0 text-sm text-critical-ink" role="alert">
          {{ groupError }}
        </p>
        <div class="flex justify-end gap-2">
          <UiButton
            variant="secondary"
            size="sm"
            type="button"
            :disabled="groupSaving"
            @click="closeGroupDialog"
            >取消</UiButton
          >
          <UiButton size="sm" type="submit" :disabled="groupSaving">保存</UiButton>
        </div>
      </form>
    </UiModal>

    <UiConfirmDialog
      :open="confirmGroupDelete !== null"
      :pending="deletePending"
      :title="`删除用户组「${confirmGroupDelete?.name ?? ''}」？`"
      description="组内成员将失去该组带来的附加能力"
      confirm-label="删除"
      @update:open="
        (open) => {
          if (!open) confirmGroupDelete = null;
        }
      "
      @confirm="deleteGroup"
    />
  </PageHeader>
</template>
