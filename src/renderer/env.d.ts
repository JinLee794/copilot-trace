/// <reference types="vite/client" />

interface Window {
  /** Preload bridge; absent when the page is opened in a plain browser. */
  trace?: import('@core/api').TraceApi
  /** Test hook with measurements, installed by the renderer itself. */
  __trace?: Record<string, unknown>
}
