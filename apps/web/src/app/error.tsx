'use client';

export default function Error({
  error,
  reset
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="app-shell surface-grid">
      <div className="hero-empty fade-in">
        <div>
          <h1>Something went wrong</h1>
          <p className="muted">{error.message || 'Studio failed to render.'}</p>
          <button className="btn cta" onClick={reset}>
            Try again
          </button>
        </div>
      </div>
    </div>
  );
}
