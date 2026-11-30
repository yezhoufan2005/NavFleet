<script setup lang="ts">
/**
 * 用户 — user management (admin). The console face of the admin user API plus its
 * sessions: list / create / edit (role, profile, enable-disable) / reset password / delete,
 * force-logout, and view-and-revoke a user's individual sessions.
 *
 * Every irreversible action (delete, reset, force-logout, revoke a session) goes through
 * `UiConfirmDialog` — the reason `UiButton`'s `danger` variant waited for this page. The
 * backend's lockout guards (last enabled admin, acting on yourself) come back as stable error
 * codes, which `messageFor` turns into a sentence rather than a bare "HTTP 409".
 */
import { computed, onMounted, ref, watch, nextTick } from "vue";
import { useDirtySnapshot } from "@/composables/useDirtySnapshot";
import { fleetApi, formatDateTime, type AdminUser, type SessionRecordView } from "@/lib/fleet";
import type { UserRole } from "@navfleet/shared";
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
import { loadErrorMessage, makeMessageFor } from "@/lib/errorMessages";
import { ROLE_LABELS } from "@/lib/accessLabels";
import { notify } from "@/composables/useNotifications";
import { useAutoRefresh } from "@/composables/useAutoRefresh";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { useFieldErrors } from "@/composables/useFieldErrors";
import { useAuth } from "@/composables/useAuth";
import { vOverflowTitle } from "@/directives/overflowTitle";

const ALL_ROLES = Object.keys(ROLE_LABELS) as UserRole[];

const ERROR_MESSAGES: Record<string, string> = {
  conflict: "用户名已存在（不区分大小写）",
  last_admin: "不能停用、降级或删除最后一个启用的管理员",
  self_forbidden: "不能对自己执行该操作",
  rank_forbidden: "只能管理角色低于你、且权限不超过你的用户",
  not_found: "用户不存在",
};
const messageFor = makeMessageFor(ERROR_MESSAGES, "操作失败，请稍后重试");

// ── List ─────────────────────────────────────────────────────────────────────
const users = ref<AdminUser[]>([]);
const status = ref<"loading" | "ready" | "error">("loading");
/** A re-query of data already on screen (see `UiBusyRegion`); the first load is `status`. */
const refreshing = ref(false);

const usersRequest = useLatestRequest();
const loadError = ref("");
const load = async (): Promise<void> => {
  const isCurrent = usersRequest.begin();
  refreshing.value = status.value === "ready";
  if (!refreshing.value) status.value = "loading";
  loadError.value = "";
  try {
    const result = await fleetApi.getUsers();
    if (!isCurrent()) return;
    users.value = result.users;
    status.value = "ready";
  } catch (error) {
    if (!isCurrent()) return;
    loadError.value = loadErrorMessage(error, "无法加载用户列表");
    if (!refreshing.value) status.value = "error";
  } finally {
    if (isCurrent()) refreshing.value = false;
  }
};

onMounted(() => void load());

const isLocked = (user: AdminUser): boolean =>
  user.lockedUntil !== null && Date.parse(user.lockedUntil) > Date.now();

const { state: authState } = useAuth();

/**
 * The protected bootstrap admin is managed only out of band by *other* users, so its row actions
 * are disabled for everyone else. The bootstrap admin signed in as itself is the one exception —
 * it keeps a debug/superuser entry over its own account, mirroring the backend's
 * `protectedMutationBlocked`. Compared case-insensitively, like usernames are everywhere.
 */
const isProtectedRowLocked = (user: AdminUser): boolean =>
  user.protected === true &&
  user.username.trim().toLowerCase() !== (authState.user?.username ?? "").trim().toLowerCase();

/**
 * The hierarchy rule, as the backend reports it per row (`manageable`): a non-admin holding 用户管理
 * through a group may only act on users ranked below it whose permissions it also holds. Rows it may
 * not touch stay visible but greyed out, with the reason on hover.
 */
const isRankLocked = (user: AdminUser): boolean => user.manageable === false;
const isRowLocked = (user: AdminUser): boolean => isProtectedRowLocked(user) || isRankLocked(user);
const lockReason = (user: AdminUser): string | undefined =>
  isProtectedRowLocked(user)
    ? "内置管理员，仅后台（env/bootstrap）可改"
    : isRankLocked(user)
      ? "该用户的角色或权限不低于你，无法管理"
      : undefined;

/** Roles the caller may hand out: any for an admin, otherwise only those below its own. */
const ROLE_RANK: Record<UserRole, number> = {
  viewer: 0,
  operator: 1,
  admin: 2,
};
const assignableRoles = computed(() => {
  const own = authState.user?.role ?? "viewer";
  return ALL_ROLES.filter((role) => own === "admin" || ROLE_RANK[role] < ROLE_RANK[own]);
});
const roleOptions = computed(() =>
  ALL_ROLES.filter(
    (role) =>
      assignableRoles.value.includes(role) ||
      // Keep the edited user's current role selectable, so opening the form shows it.
      role === selected.value?.role,
  ).map((value) => ({ value, label: ROLE_LABELS[value] })),
);

// ── Create / edit / reset dialog ───────────────────────────────────────────────
type FormMode = "create" | "edit" | "reset" | null;
const mode = ref<FormMode>(null);
const selected = ref<AdminUser | null>(null);
const saving = ref(false);
const formError = ref("");
const { errors, clearOn, setErrors, report } = useFieldErrors();

// Shared form fields (a subset is used per mode).
const fUsername = ref("");
const fPassword = ref("");
const fRole = ref<UserRole>("viewer");
const fDisplayName = ref("");
const fEmail = ref("");
const fPhone = ref("");
const fEnabled = ref(true);
/**
 * Mint as a long-lived read-only wall-display account. Create-only: kiosk is a
 * property of how the account is born (a months-long refresh horizon), not something toggled
 * later. A kiosk is read-only by construction, so checking it forces the role to viewer — the
 * backend refuses any other role, and `submitForm` pins it again so the two cannot drift.
 */
const fKiosk = ref(false);
watch(fKiosk, (on) => {
  if (on) fRole.value = "viewer";
});
// Clear a field's red state as soon as the operator starts fixing it.
clearOn(fUsername, "username");
clearOn(fPassword, "password");

const dialogTitle = computed(() =>
  mode.value === "create"
    ? "新建用户"
    : mode.value === "edit"
      ? `编辑用户 · ${selected.value?.username ?? ""}`
      : `重置密码 · ${selected.value?.username ?? ""}`,
);

const openCreate = (): void => {
  mode.value = "create";
  selected.value = null;
  formError.value = "";
  setErrors({});
  fUsername.value = "";
  fPassword.value = "";
  fRole.value = "viewer";
  fDisplayName.value = "";
  fEmail.value = "";
  fPhone.value = "";
  fKiosk.value = false;
};

const openEdit = (user: AdminUser): void => {
  mode.value = "edit";
  selected.value = user;
  formError.value = "";
  setErrors({});
  fRole.value = user.role;
  fDisplayName.value = user.displayName;
  fEmail.value = user.email ?? "";
  fPhone.value = user.phone ?? "";
  fEnabled.value = user.enabled;
};

const openReset = (user: AdminUser): void => {
  mode.value = "reset";
  selected.value = user;
  formError.value = "";
  setErrors({});
  fPassword.value = "";
};

const closeDialog = (): void => {
  mode.value = null;
};

const weakPassword = (value: string): boolean =>
  value.length < 8 || !/[A-Za-z]/.test(value) || !/\d/.test(value);

const submitForm = async (): Promise<void> => {
  if (!mode.value || saving.value) return;
  formError.value = "";
  const fieldErrors: Record<string, string> = {};
  if (mode.value === "create") {
    const username = fUsername.value.trim();
    if (!username) {
      fieldErrors.username = "请输入用户名";
    } else if (!/^[A-Za-z0-9._-]{1,64}$/.test(username)) {
      fieldErrors.username = "用户名只能包含字母、数字和 . _ -，最多 64 个字符";
    }
    if (weakPassword(fPassword.value)) {
      fieldErrors.password = "密码至少 8 位，且需同时包含字母与数字";
    }
  }
  if (mode.value === "reset" && weakPassword(fPassword.value)) {
    fieldErrors.password = "密码至少 8 位，且需同时包含字母与数字";
  }
  if (report(fieldErrors)) return;
  saving.value = true;
  try {
    if (mode.value === "create") {
      await fleetApi.createUser({
        username: fUsername.value.trim(),
        password: fPassword.value,
        // A kiosk is read-only by construction; pin viewer so a stale role selection
        // (e.g. picked before the box was checked) can never reach the backend.
        role: fKiosk.value ? "viewer" : fRole.value,
        displayName: fDisplayName.value || undefined,
        email: fEmail.value || null,
        phone: fPhone.value || null,
        kiosk: fKiosk.value || undefined,
      });
      notify("已创建用户", { type: "success" });
    } else if (mode.value === "edit" && selected.value) {
      await fleetApi.updateUser(selected.value.username, {
        role: fRole.value,
        displayName: fDisplayName.value || undefined,
        email: fEmail.value || null,
        phone: fPhone.value || null,
        enabled: fEnabled.value,
      });
      notify("已更新用户", { type: "success" });
    } else if (mode.value === "reset" && selected.value) {
      await fleetApi.resetPassword(selected.value.username, fPassword.value);
      notify("已重置密码，该用户所有会话已失效", { type: "success" });
    }
    closeDialog();
    await load();
  } catch (error) {
    formError.value = messageFor(error);
  } finally {
    saving.value = false;
  }
};

// ── Destructive actions (confirm) ──────────────────────────────────────────────
type Confirm =
  | { kind: "delete"; user: AdminUser }
  | { kind: "logout"; user: AdminUser }
  | { kind: "revoke"; user: AdminUser; sessionId: string };
const confirm = ref<Confirm | null>(null);
const acting = ref(false);

const confirmCopy = computed(() => {
  const value = confirm.value;
  if (!value) return { title: "", description: "", label: "确认" };
  if (value.kind === "delete")
    return {
      title: `删除用户 ${value.user.username}？`,
      description: "该账号将被永久删除，无法恢复",
      label: "删除",
    };
  if (value.kind === "logout")
    return {
      title: `强制下线 ${value.user.username}？`,
      description: "该用户所有设备将被登出，已签发的令牌立即失效",
      label: "强制下线",
    };
  return {
    title: "下线该会话？",
    description: `将结束 ${value.user.username} 的这个设备会话`,
    label: "下线",
  };
});

const runConfirm = async (): Promise<void> => {
  const value = confirm.value;
  if (!value || acting.value) return;
  acting.value = true;
  try {
    if (value.kind === "delete") {
      await fleetApi.deleteUser(value.user.username);
      notify("已删除用户", { type: "success" });
      await load();
    } else if (value.kind === "logout") {
      await fleetApi.forceLogout(value.user.username);
      notify("已强制下线", { type: "success" });
      if (sessionsFor.value === value.user.username) await loadSessions(value.user.username);
    } else {
      await fleetApi.revokeUserSession(value.user.username, value.sessionId);
      notify("已下线该会话", { type: "success" });
      if (sessionsFor.value === value.user.username) {
        sessionList.value = sessionList.value.filter((s) => s.sessionId !== value.sessionId);
      }
    }
    confirm.value = null;
  } catch (error) {
    notify(messageFor(error), { type: "error" });
  } finally {
    acting.value = false;
  }
};

// ── Per-user sessions panel ────────────────────────────────────────────────────
const sessionsFor = ref<string | null>(null);
const sessionList = ref<SessionRecordView[]>([]);
const sessionsStatus = ref<"loading" | "ready" | "error">("loading");
const sessionsRefreshing = ref(false);
const sessionsError = ref("");

// Re-fetch the user list when the operator returns to the tab (no manual 刷新 button), but not
// while a dialog, a confirm, or an expanded sessions panel is open — a refresh must not yank them.
useAutoRefresh(() => void load(), {
  enabled: () =>
    mode.value === null &&
    confirm.value === null &&
    sessionsFor.value === null &&
    !saving.value &&
    !acting.value,
});

// Switching rows quickly leaves two requests in flight; only the newest may land, or user A's
// sessions would show under user B.
const sessionsRequest = useLatestRequest();
const loadSessions = async (username: string): Promise<void> => {
  const isCurrent = sessionsRequest.begin();
  sessionsRefreshing.value = sessionsStatus.value === "ready";
  if (!sessionsRefreshing.value) sessionsStatus.value = "loading";
  sessionsError.value = "";
  try {
    const result = await fleetApi.getUserSessions(username);
    if (!isCurrent()) return;
    sessionList.value = result.sessions;
    sessionsStatus.value = "ready";
  } catch (error) {
    if (!isCurrent()) return;
    sessionsError.value = loadErrorMessage(error, "无法加载该用户的会话");
    if (!sessionsRefreshing.value) sessionsStatus.value = "error";
  } finally {
    if (isCurrent()) sessionsRefreshing.value = false;
  }
};

const toggleSessions = (username: string): void => {
  if (sessionsFor.value === username) {
    sessionsFor.value = null;
    sessionsRequest.begin();
    return;
  }
  sessionsStatus.value = "loading";
  sessionList.value = [];
  sessionsFor.value = username;
  void loadSessions(username);
};

const formatTime = (iso: string | null): string => (iso ? formatDateTime(iso) : "--");

// Unsaved-changes guard for the dialog: snapshot the form once it is filled, so Esc / a backdrop
// click asks before discarding edits (see UiModal `dirty`).
const formSnapshot = useDirtySnapshot(() => [
  fUsername.value,
  fPassword.value,
  fRole.value,
  fDisplayName.value,
  fEmail.value,
  fPhone.value,
  fEnabled.value,
  fKiosk.value,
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
  <PageHeader title="用户">
    <template #actions>
      <UiButton
        size="sm"
        :disabled="!assignableRoles.length"
        :title="assignableRoles.length ? undefined : '没有低于你的角色可分配给新用户'"
        @click="openCreate"
        >新建用户</UiButton
      >
    </template>

    <AppSectionTabs />

    <div v-if="loadError" class="flex flex-wrap items-center gap-2">
      <UiErrorState>{{ loadError }}{{ status === "ready" ? "，下方为上次结果" : "" }}</UiErrorState>
      <UiButton variant="secondary" size="sm" @click="load">重试</UiButton>
    </div>
    <UiLoading v-if="status === 'loading'" label="正在加载用户" :columns="5" action />
    <UiBusyRegion
      v-else-if="status === 'ready'"
      :busy="refreshing"
      content-class="flex flex-col gap-4"
    >
      <p v-if="users.length" class="m-0 text-xs text-ink-subtle">共 {{ users.length }} 条记录</p>
      <div :class="tableClasses.wrapper" tabindex="0" role="region" aria-label="用户列表">
        <table :class="[tableClasses.table, 'table-fixed', 'min-w-[56rem]']">
          <!-- Shared column-width standard (`tableClasses`): each base is the measured width of the
             field's content, so leftover space spreads in proportion to what each column holds and
             the sum is the table's floor. 状态 fits its 系统账号 badge; 操作 its five buttons. -->
          <colgroup>
            <col class="w-56" />
            <col class="w-16" />
            <col class="w-24" />
            <col class="w-40" />
            <col class="w-88" />
          </colgroup>
          <caption class="sr-only">
            账号、角色、状态与管理操作
          </caption>
          <thead :class="tableClasses.thead">
            <tr>
              <th scope="col" class="px-3 py-2">用户名</th>
              <th scope="col" class="px-3 py-2">角色</th>
              <th scope="col" class="px-3 py-2">状态</th>
              <th scope="col" class="px-3 py-2">最近登录</th>
              <th scope="col" class="py-2 pr-6 pl-3 text-right">操作</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="user in users" :key="user.username">
              <tr :class="tableClasses.row">
                <th scope="row" class="px-3 py-2 font-medium text-ink">
                  {{ user.username }}
                  <span v-if="user.displayName !== user.username" class="text-ink-muted">
                    · {{ user.displayName }}
                  </span>
                </th>
                <td class="px-3 py-2 text-ink-muted">
                  {{ ROLE_LABELS[user.role] }}
                </td>
                <td class="px-3 py-2 whitespace-nowrap">
                  <span v-if="!user.enabled" class="text-ink-subtle">已停用</span>
                  <span v-else-if="isLocked(user)" class="text-warning-ink">已锁定</span>
                  <span v-else class="text-ink-muted">正常</span>
                  <span
                    v-if="user.protected"
                    class="ml-2 rounded-xs border border-border bg-surface-sunken px-1.5 py-0.5 text-2xs whitespace-nowrap text-ink-muted"
                    title="内置管理员，仅后台（env/bootstrap）可改"
                    >系统账号</span
                  >
                  <span
                    v-else-if="isRankLocked(user)"
                    class="ml-2 rounded-xs border border-border bg-surface-sunken px-1.5 py-0.5 text-2xs whitespace-nowrap text-ink-muted"
                    :title="lockReason(user)"
                    >无权管理</span
                  >
                </td>
                <td class="px-3 py-2 whitespace-nowrap text-ink-muted">
                  {{ formatTime(user.lastLoginAt) }}
                </td>
                <td class="px-3 py-2">
                  <div class="flex justify-end gap-1" :title="lockReason(user)">
                    <!-- The protected bootstrap admin shows like any row but is managed only out of
                       band (env/bootstrap), so its actions are disabled for *other* users — see
                       the 系统账号 tag. Signed in as itself, the bootstrap admin keeps them. Rows
                       above the caller's rank (无权管理) are disabled the same way. -->
                    <UiButton
                      variant="ghost"
                      size="sm"
                      :disabled="isRowLocked(user)"
                      @click="toggleSessions(user.username)"
                    >
                      会话
                    </UiButton>
                    <UiButton
                      variant="ghost"
                      size="sm"
                      :disabled="isRowLocked(user)"
                      @click="openEdit(user)"
                      >编辑</UiButton
                    >
                    <UiButton
                      variant="ghost"
                      size="sm"
                      :disabled="isRowLocked(user)"
                      @click="openReset(user)"
                      >重置密码</UiButton
                    >
                    <UiButton
                      variant="ghost"
                      size="sm"
                      :disabled="isRowLocked(user)"
                      @click="confirm = { kind: 'logout', user }"
                    >
                      强制下线
                    </UiButton>
                    <UiButton
                      variant="ghost"
                      size="sm"
                      :disabled="isRowLocked(user)"
                      @click="confirm = { kind: 'delete', user }"
                    >
                      删除
                    </UiButton>
                  </div>
                </td>
              </tr>
              <tr
                v-if="sessionsFor === user.username"
                :class="[tableClasses.row, 'bg-surface-sunken']"
              >
                <td colspan="5" class="px-3 py-3">
                  <div v-if="sessionsError" class="flex flex-wrap items-center gap-2">
                    <UiErrorState
                      >{{ sessionsError
                      }}{{ sessionsStatus === "ready" ? "，下方为上次结果" : "" }}</UiErrorState
                    >
                    <UiButton variant="secondary" size="sm" @click="loadSessions(user.username)"
                      >重试会话</UiButton
                    >
                  </div>
                  <UiLoading
                    v-if="sessionsStatus === 'loading'"
                    kind="lines"
                    :rows="2"
                    label="正在加载该用户的会话"
                  />
                  <UiBusyRegion v-else-if="sessionsStatus === 'ready'" :busy="sessionsRefreshing">
                    <p v-if="sessionList.length === 0" class="text-sm text-ink-muted" role="status">
                      该用户当前无活跃会话
                    </p>
                    <ul v-else class="m-0 flex list-none flex-col gap-2 p-0">
                      <li
                        v-for="s in sessionList"
                        :key="s.sessionId"
                        class="flex items-center justify-between gap-3 rounded-sm border border-border bg-surface-raised px-3 py-2"
                      >
                        <span class="flex min-w-0 flex-col">
                          <span
                            v-overflow-title
                            class="text-sm text-ink"
                            :class="textClasses.field"
                            >{{ s.userAgent || "未知设备" }}</span
                          >
                          <span class="text-2xs text-ink-muted">
                            {{ s.ip || "—" }} · 最近活跃
                            {{ formatTime(s.lastSeenAt) }}
                          </span>
                        </span>
                        <UiButton
                          variant="ghost"
                          size="sm"
                          :disabled="sessionsRefreshing"
                          @click="
                            confirm = {
                              kind: 'revoke',
                              user,
                              sessionId: s.sessionId,
                            }
                          "
                        >
                          下线
                        </UiButton>
                      </li>
                    </ul>
                  </UiBusyRegion>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </UiBusyRegion>
    <UiModal
      :pending="saving"
      :open="mode !== null"
      :dirty="formDirty"
      :autofocus="mode !== 'edit'"
      :title="dialogTitle"
      description="填写表单后提交"
      @update:open="
        (open) => {
          if (!open) closeDialog();
        }
      "
    >
      <form novalidate class="flex flex-col gap-3" :aria-busy="saving" @submit.prevent="submitForm">
        <UiFormField
          v-if="mode === 'create'"
          id="user-username"
          label="用户名"
          required
          :error="errors.username"
        >
          <template #default="{ controlAttrs }">
            <UiInput
              v-model="fUsername"
              v-bind="controlAttrs"
              type="text"
              :disabled="saving"
              :invalid="!!errors.username"
              size="sm"
            />
          </template>
        </UiFormField>
        <UiFormField
          v-if="mode === 'create' || mode === 'reset'"
          id="user-password"
          :label="mode === 'reset' ? '新密码' : '密码'"
          required
          :error="errors.password"
        >
          <template #default="{ controlAttrs }">
            <UiInput
              v-model="fPassword"
              v-bind="controlAttrs"
              type="password"
              autocomplete="new-password"
              placeholder="至少 8 位，含字母与数字"
              :disabled="saving"
              :invalid="!!errors.password"
              size="sm"
            />
          </template>
        </UiFormField>
        <label v-if="mode === 'create' || mode === 'edit'" class="flex flex-col gap-1">
          <span class="text-sm font-medium text-ink">角色</span>
          <UiSelect v-model="fRole" :options="roleOptions" :disabled="saving" aria-label="角色" />
        </label>
        <label v-if="mode === 'create' || mode === 'edit'" class="flex flex-col gap-1">
          <span class="text-sm font-medium text-ink">显示名</span>
          <UiInput v-model="fDisplayName" type="text" :disabled="saving" size="sm" />
        </label>
        <label v-if="mode === 'create' || mode === 'edit'" class="flex flex-col gap-1">
          <span class="text-sm font-medium text-ink">邮箱</span>
          <UiInput v-model="fEmail" type="text" :disabled="saving" size="sm" />
        </label>
        <label v-if="mode === 'create' || mode === 'edit'" class="flex flex-col gap-1">
          <span class="text-sm font-medium text-ink">电话</span>
          <UiInput v-model="fPhone" type="text" :disabled="saving" size="sm" />
        </label>
        <label v-if="mode === 'create'" class="flex flex-col gap-1">
          <span class="flex items-center gap-2">
            <input v-model="fKiosk" type="checkbox" :disabled="saving" />
            <span class="text-sm text-ink">大屏 kiosk 账号（长效只读）</span>
          </span>
          <span class="text-2xs text-ink-subtle">
            固定为只读角色，登录后会话数月不掉线，用于无人值守的墙面大屏
          </span>
        </label>
        <label v-if="mode === 'edit'" class="flex items-center gap-2">
          <input v-model="fEnabled" type="checkbox" :disabled="saving" />
          <span class="text-sm text-ink">启用该账号</span>
        </label>
        <p v-if="formError" class="text-sm text-critical-ink" role="alert">
          {{ formError }}
        </p>
        <div class="mt-1 flex justify-end gap-2">
          <UiButton variant="secondary" size="sm" :disabled="saving" @click="closeDialog">
            取消
          </UiButton>
          <UiButton type="submit" size="sm" :disabled="saving">
            {{ saving ? "保存中…" : "保存" }}
          </UiButton>
        </div>
      </form>
    </UiModal>

    <UiConfirmDialog
      :open="confirm !== null"
      :title="confirmCopy.title"
      :description="confirmCopy.description"
      :confirm-label="confirmCopy.label"
      :pending="acting"
      @update:open="
        (open) => {
          if (!open) confirm = null;
        }
      "
      @confirm="runConfirm"
    />
  </PageHeader>
</template>
