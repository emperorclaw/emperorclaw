"use client";

import { useLayoutEffect, useRef } from "react";
import { usePathname } from "next/navigation";

/**
 * Opens every page at its top. Next.js scrolls the new page's first element
 * into view, which leaves `.emperor-main` a few pixels down (its padding), so
 * the page title sat half cut off. Back/forward keep their own position, and a
 * link to an anchor keeps the anchor.
 */
export function ScrollReset() {
    const pathname = usePathname();
    const last = useRef(pathname);
    const popped = useRef(false);
    useLayoutEffect(() => {
        const onPop = () => { popped.current = true; };
        window.addEventListener("popstate", onPop);
        return () => window.removeEventListener("popstate", onPop);
    }, []);
    useLayoutEffect(() => {
        if (last.current === pathname) return;
        last.current = pathname;
        if (popped.current) { popped.current = false; return; }
        if (window.location.hash) return;
        const scroller = document.querySelector(".emperor-main");
        const toTop = () => { if (scroller) scroller.scrollTop = 0; };
        toTop();
        // Next.js applies its own scroll in the same commit, after this effect.
        const frame = requestAnimationFrame(toTop);
        return () => cancelAnimationFrame(frame);
    }, [pathname]);
    return null;
}
