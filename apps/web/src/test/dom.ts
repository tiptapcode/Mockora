/**
 * Minimal DOM harness for component tests: a jsdom window as the global
 * environment, React's act(), and helpers that fire real DOM events (React
 * listens for them at the root, so handlers run exactly as in the browser).
 */
import { JSDOM } from 'jsdom';
import type { ReactNode } from 'react';

type Root = { render(node: ReactNode): void; unmount(): void };

export async function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
  const g = globalThis as Record<string, unknown>;
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent']) {
    Object.defineProperty(g, key, { value: (dom.window as unknown as Record<string, unknown>)[key], configurable: true, writable: true });
  }
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');

  function mount(node: ReactNode) {
    const container = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(container);
    const root = createRoot(container) as Root;
    act(() => root.render(node));
    return {
      container,
      rerender: (next: ReactNode) => act(() => root.render(next)),
      unmount: () => {
        act(() => root.unmount());
        container.remove();
      }
    };
  }

  /** A DataTransfer stand-in (jsdom has none) that keeps types in insertion order. */
  class FakeDataTransfer {
    private data = new Map<string, string>();
    types: string[] = [];
    effectAllowed = 'none';
    dropEffect = 'none';
    setData(type: string, value: string) {
      this.data.set(type, value);
      if (!this.types.includes(type)) this.types.push(type);
    }
    getData(type: string) {
      return this.data.get(type) ?? '';
    }
  }

  function drag(el: Element, type: 'dragstart' | 'dragover' | 'drop' | 'dragend', dataTransfer: FakeDataTransfer) {
    const ev = new dom.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer });
    act(() => {
      el.dispatchEvent(ev);
    });
    return ev;
  }

  function key(el: Element, init: { key: string; altKey?: boolean }) {
    const ev = new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    act(() => {
      el.dispatchEvent(ev);
    });
    return ev;
  }

  function click(el: Element) {
    act(() => {
      (el as HTMLElement).click();
    });
  }

  return { dom, act, mount, drag, key, click, FakeDataTransfer, close: () => dom.window.close() };
}
