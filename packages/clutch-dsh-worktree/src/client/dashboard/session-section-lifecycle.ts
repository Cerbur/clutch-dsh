/** Observe public container state, never geometry or plugin visibility preferences. */
export function observeSessionSection(element: HTMLElement, publish: (active: boolean) => void): () => void {
  const ancestors: HTMLElement[] = [];
  for (let node: HTMLElement | null = element; node; node = node.parentElement) ancestors.push(node);
  let last: boolean | undefined;
  const update = () => {
    const next = element.isConnected && !ancestors.some(node => node.hidden ||
      node.hasAttribute('data-section-collapsed') || node.getAttribute('data-session-panel-motion') === 'exit');
    if (next === last) return;
    last = next;
    publish(next);
  };
  const Observer = element.ownerDocument.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  const observer = Observer ? new Observer(update) : undefined;
  if (observer) {
    for (const node of ancestors) observer.observe(node, { attributes: true,
      attributeFilter: ['hidden', 'data-section-collapsed', 'data-session-panel-motion'] });
  }
  update();
  return () => observer?.disconnect();
}
