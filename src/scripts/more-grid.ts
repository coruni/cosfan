const grid = document.querySelector<HTMLElement>("[data-feed-grid]");
const pager = document.querySelector<HTMLElement>("[data-feed-pages]");
if (grid && pager && "IntersectionObserver" in window) {
  const seen = new Set<string>();
  const observer = new IntersectionObserver(
    async ([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      const link = pager.querySelector<HTMLAnchorElement>("a[rel=next]");
      if (
        !link ||
        link.getAttribute("href") === "#" ||
        seen.has(link.href) ||
        link.origin !== location.origin
      )
        return;
      seen.add(link.href);
      try {
        const res = await fetch(link.href, {
          headers: { "X-Foode-Prefetch": "grid" },
        });
        if (!res.ok || res.redirected) return;
        const doc = new DOMParser().parseFromString(
          await res.text(),
          "text/html",
        );
        const extra = doc.querySelector("[data-feed-grid]");
        const nav = doc.querySelector("[data-feed-pages]");
        if (!extra || !nav) return;
        grid.append(...Array.from(extra.children));
        pager.replaceChildren(...Array.from(nav.children));
        observer.observe(pager);
      } catch {
        /* pagination remains usable */
      }
    },
    { rootMargin: "320px" },
  );
  observer.observe(pager);
}
export {};
