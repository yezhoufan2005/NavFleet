import { computed, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import type { ComputedRef } from "vue";

/**
 * Shared pagination keeps page and size URL-backed, clamps after filtering and resets
 * to page one on a size change. A caller supplies already-filtered rows and receives
 * the page slice plus controls for `UiListPagination`. Defaults and allowed sizes are
 * declared below rather than reimplemented in each view.
 *
 * Param names are overridable: history uses independent keys so its pagination does not
 * collide with the live tab's URL state. Defaults remain `page` / `pageSize`.
 */
export interface ListPageSizeOption {
  value: string;
  label: string;
}

export const PAGE_SIZE_OPTIONS: readonly ListPageSizeOption[] = [
  { value: "10", label: "10 条/页" },
  { value: "20", label: "20 条/页" },
  { value: "50", label: "50 条/页" },
];

const ALLOWED_PAGE_SIZES = [10, 20, 50];
const DEFAULT_PAGE_SIZE = 10;

export interface UseListPaginationOptions {
  pageParam?: string;
  pageSizeParam?: string;
}

export function useListPagination<T>(
  items: ComputedRef<readonly T[]>,
  options: UseListPaginationOptions = {},
) {
  const { pageParam = "page", pageSizeParam = "pageSize" } = options;
  const route = useRoute();
  const router = useRouter();

  const pageSize = computed(() => {
    const value = Number(route.query[pageSizeParam]);
    return ALLOWED_PAGE_SIZES.includes(value) ? value : DEFAULT_PAGE_SIZE;
  });

  const page = computed(() => {
    const value = Number(route.query[pageParam]);
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
  });

  const pageCount = computed(() => Math.max(1, Math.ceil(items.value.length / pageSize.value)));

  const pageItems = computed<readonly T[]>(() => {
    const start = (Math.min(page.value, pageCount.value) - 1) * pageSize.value;
    return items.value.slice(start, start + pageSize.value);
  });

  const setPage = (next: number): void => {
    void router.replace({
      query: {
        ...route.query,
        [pageParam]: next > 1 ? String(next) : undefined,
      },
    });
  };

  const setPageSize = (next: string): void => {
    const size = Number(next);
    void router.replace({
      query: {
        ...route.query,
        // The default is omitted from the URL so a plain link stays clean.
        [pageSizeParam]:
          ALLOWED_PAGE_SIZES.includes(size) && size !== DEFAULT_PAGE_SIZE
            ? String(size)
            : undefined,
        // A density change always returns to page 1 — the old offset would fall out of range.
        [pageParam]: undefined,
      },
    });
  };

  // A filter that shrinks the list can leave the page number past the end; clamp it so the
  // pager never highlights nothing over an empty table.
  watch(pageCount, (count) => {
    if (page.value > count) setPage(count);
  });

  return { page, pageSize, pageCount, pageItems, setPage, setPageSize };
}
