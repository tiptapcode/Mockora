export function StudioSkeleton(props: { tag: string; message: string }) {
  return (
    <div className="app-shell studio-skeleton surface-grid" aria-busy="true">
      <header className="chrome">
        <div className="topbar">
          <div className="brand">
            <div className="brand-mark">Mockora</div>
            <div className="brand-tag">{props.tag}</div>
          </div>
        </div>
      </header>
      <div className="hero-empty fade-in">
        <div>
          <h1>Mockora</h1>
          <p className="muted">{props.message}</p>
        </div>
      </div>
    </div>
  );
}
