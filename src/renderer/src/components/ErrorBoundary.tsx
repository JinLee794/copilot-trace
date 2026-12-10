import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  /** Shown instead of the children after one of them throws while rendering. */
  fallback: (error: Error, reset: () => void) => ReactNode
  children: ReactNode
}

interface State {
  error: Error | null
}

/** Keeps a failure in one view (for example the WebGL scene) from blanking the whole window. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('TRACE view failed:', error.message, info.componentStack)
  }

  reset = (): void => this.setState({ error: null })

  override render(): ReactNode {
    return this.state.error ? this.props.fallback(this.state.error, this.reset) : this.props.children
  }
}
