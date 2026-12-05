import { onBeforeUnmount, ref, watch, type Ref, type ShallowRef } from "vue";

/** Space consumed by a scrollbar; overlay scrollbars consume no space. */
export function useScrollbarGutter(
  bodyRef: Readonly<ShallowRef<HTMLElement | null>>,
  direction: "vertical" | "horizontal" = "vertical",
): Ref<number> {
  const gutter = ref(0);
  let observer: ResizeObserver | null = null;

  watch(
    bodyRef,
    (el) => {
      observer?.disconnect();
      observer = null;
      if (!el || typeof ResizeObserver === "undefined") return;

      const measure = (): void => {
        const style = getComputedStyle(el);
        const border =
          direction === "vertical"
            ? (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0)
            : (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
        const occupied =
          direction === "vertical"
            ? el.offsetWidth - el.clientWidth
            : el.offsetHeight - el.clientHeight;
        gutter.value = Math.max(0, occupied - border);
      };
      observer = new ResizeObserver(measure);
      observer.observe(el);
      measure();
    },
    { flush: "post" },
  );

  onBeforeUnmount(() => observer?.disconnect());
  return gutter;
}
