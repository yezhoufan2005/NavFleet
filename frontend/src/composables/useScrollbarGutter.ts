import { onBeforeUnmount, ref, watch, type Ref, type ShallowRef } from "vue";

/** Height consumed by a classic horizontal scrollbar. Overlay scrollbars consume no space. */
export function useScrollbarGutter(bodyRef: Readonly<ShallowRef<HTMLElement | null>>): Ref<number> {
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
          (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
        gutter.value = Math.max(0, el.offsetHeight - el.clientHeight - border);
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
