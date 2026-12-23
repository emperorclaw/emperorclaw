"use client"

import * as React from "react"

const EXIT_MS = 400

/** A lifeless copy of an overlay element, playing its closing motion. */
function ghostOf(node: HTMLElement, pinned: boolean) {
  const ghost = node.cloneNode(true) as HTMLElement
  const fields = node.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")
  ghost.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea").forEach((field, i) => {
    field.value = fields[i].type === "file" ? "" : fields[i].value
    field.removeAttribute("name")
  })
  for (const el of [ghost, ...ghost.querySelectorAll("[id], [role]")]) {
    el.removeAttribute("id")
    el.removeAttribute("role")
  }
  // An embedded page or player would load and play again.
  ghost.querySelectorAll("iframe, video, audio, object, embed").forEach((el) => el.remove())
  ghost.setAttribute("aria-hidden", "true")
  ghost.inert = true
  ghost.dataset.state = "closed"
  ghost.style.pointerEvents = "none"
  if (pinned) {
    const rect = node.getBoundingClientRect()
    Object.assign(ghost.style, { position: "fixed", left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, margin: "0" })
  }
  const scrollTop = node.scrollTop
  return () => {
    document.body.append(ghost)
    ghost.scrollTop = scrollTop
    setTimeout(() => ghost.remove(), EXIT_MS)
    ghost.addEventListener("animationend", (event) => { if (event.target === ghost) ghost.remove() })
  }
}

/**
 * Put inside an overlay's content. When a parent removes the overlay while it is still open
 * (`{open && <Dialog open>}`, or a select list), its closing motion would be skipped: this
 * leaves a copy behind that plays it. An overlay that closed by itself is already "closed"
 * when it unmounts, so nothing is copied. `pinned` keeps the on-screen position of an
 * element that a wrapper places.
 */
export function ExitGhost({ pinned = false }: { pinned?: boolean }) {
  const ref = React.useRef<HTMLSpanElement>(null)
  React.useLayoutEffect(() => {
    const node = ref.current?.parentElement
    if (!node) return
    return () => {
      if (node.dataset.state !== "open" || !node.isConnected) return
      const show = ghostOf(node, pinned)
      // Only once it is really gone: development re-runs effects on mounted elements.
      queueMicrotask(() => { if (!node.isConnected) show() })
    }
  }, [pinned])
  return <span ref={ref} hidden />
}
